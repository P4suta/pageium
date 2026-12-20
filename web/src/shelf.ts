import {
	type Book,
	type FolderLink,
	getLibrary,
	type Library,
	type Position,
	positionLabel,
	rescanLibrary,
} from "./api";
import { element, icon, message } from "./dom";
import { LibraryPassages } from "./library-passages";
import { type ShelfLocation, shelfHref } from "./location";
import { ShelfGrid } from "./shelf-grid";

interface Browse {
	revision: string;
	pin: string;
	page: number;
	pages: number;
	hasFolders: boolean;
}

export class Shelf {
	readonly view = element("main", "library");
	#heading = element("h1", undefined, "Library");
	#trail = element("nav", "folder-path");
	#resumeLink = element("a", "resume-link");
	#rescan = element("button", "shelf-rescan");
	#scanStatus = element("p", "shelf-scan-status");
	#scanning = false;
	#tools = element("div", "shelf-tools");
	#input = element("input");
	#location: ShelfLocation = { folder: "", query: "" };
	#focusHeading = false;
	#total = element("p", "shelf-total");
	#status = element("div");
	#grid = new ShelfGrid(() => this.#location);
	#tail = element("div", "shelf-tail");
	#more = element("button", "shelf-more");
	#moreLabel = element("span");
	#passages = new LibraryPassages(() => this.#location);
	#browse: Browse | null = null;
	#request: AbortController | null = null;
	#timer = 0;
	#active = false;
	#failed = false;
	#returnBook: string | undefined;
	#recent: Book | undefined;
	#observer = new IntersectionObserver(
		(entries) => {
			if (
				entries.some((entry) => entry.isIntersecting) &&
				document.activeElement !== this.#more
			) {
				void this.#next();
			}
		},
		{ rootMargin: "500px 0px" },
	);

	constructor() {
		this.#heading.tabIndex = -1;
		const header = element("header", "library-heading");
		const brand = element("p", "brand");
		brand.append(icon("book"), element("span", undefined, "Pageium"));
		this.#rescan.type = "button";
		this.#rescan.append(icon("scan"), "Rescan library");
		this.#rescan.addEventListener("click", () => {
			void this.#refresh();
		});
		this.#scanStatus.setAttribute("role", "status");
		const title = element("div", "shelf-heading-row");
		title.append(this.#heading, this.#rescan, this.#scanStatus);
		this.#trail.setAttribute("aria-label", "Folder path");
		this.#trail.hidden = true;
		header.append(brand, this.#trail, title);

		const field = element("label", "shelf-search");
		this.#input.type = "search";
		this.#input.placeholder = "Search titles and text";
		this.#input.setAttribute("aria-label", "Search books");
		this.#input.addEventListener("input", (event) => {
			if (!(event instanceof InputEvent) || !event.isComposing) this.#search();
		});
		this.#input.addEventListener("compositionend", () => this.#search());
		field.append(icon("search"), this.#input);
		this.#total.setAttribute("role", "status");
		this.#tools.hidden = true;
		// Books that load above the passages would move them away from the reader.
		this.#passages.jump.addEventListener("click", () =>
			this.#observer.disconnect(),
		);
		this.#tools.append(field, this.#passages.jump, this.#total);

		this.#more.type = "button";
		this.#more.append(icon("arrow-left"), this.#moreLabel);
		this.#more.addEventListener("click", () => {
			void this.#next(true);
		});
		this.#tail.hidden = true;
		this.#resumeLink.hidden = true;
		this.#tail.append(this.#more);
		this.view.append(
			header,
			this.#tools,
			this.#resumeLink,
			this.#status,
			this.#grid.view,
			this.#tail,
			this.#passages.view,
		);
	}

	async resume(
		location: ShelfLocation,
		book?: string,
		scroll = 0,
	): Promise<void> {
		this.#active = true;
		this.#cancel();
		const moved = location.folder !== this.#location.folder;
		if (moved || location.query !== this.#location.query) {
			this.#discard();
			this.#location = location;
			this.#input.value = location.query;
			this.#input.placeholder = location.folder
				? "Search this folder and subfolders"
				: "Search titles and text";
			this.#tools.hidden = true;
			this.#status.replaceChildren();
			this.#scanStatus.textContent = "";
			this.#showPath([]);
			this.#focusHeading = moved && !book;
			window.scrollTo(0, 0);
		}
		document.title = `${this.#heading.textContent} · Pageium`;
		this.#grid.connect();
		if (this.#browse) {
			if (book) {
				window.scrollTo(0, scroll);
				this.#focusBook(book);
			}
		} else {
			this.#returnBook = book;
		}
		await this.#load(1);
		if (book && document.activeElement?.id === book) {
			requestAnimationFrame(() => {
				if (document.activeElement?.id === book) {
					document.activeElement.scrollIntoView({ block: "nearest" });
				}
			});
		}
	}

	pause(): void {
		this.#active = false;
		this.#passages.pause();
		this.#cancel();
		this.#observer.disconnect();
		this.#grid.disconnect();
	}

	remember(book: Book, position: Position, saved: Promise<void>): void {
		const recent = { ...book, progress: position };
		this.#recent = recent;
		this.#grid.setRecent(book.id, position);
		if (!this.#location.folder && !this.#location.query.trim())
			this.#showResume(recent.folder_id ? recent : null);
		void saved.then(() => {
			if (this.#recent === recent) this.#recent = undefined;
		});
	}

	#cancel(): void {
		this.#request?.abort();
		this.#request = null;
		this.#grid.view.removeAttribute("aria-busy");
		window.clearTimeout(this.#timer);
	}

	#search(): void {
		if (!this.#active || this.#location.query === this.#input.value) return;
		this.#location = { ...this.#location, query: this.#input.value };
		history.replaceState(history.state, "", shelfHref(this.#location));
		this.#cancel();
		this.#discard();
		this.#status.replaceChildren();
		window.scrollTo(0, 0);
		this.#schedule(170);
	}

	async #refresh(): Promise<void> {
		if (this.#scanning) return;
		this.#scanning = true;
		this.#rescan.setAttribute("aria-disabled", "true");
		this.#scanStatus.textContent = "Scanning for PDFs…";
		try {
			await rescanLibrary();
			let status: Library["status"] | undefined;
			if (this.#active) {
				this.#cancel();
				this.#passages.reset();
				status = await this.#load(1);
			}
			this.#scanStatus.textContent =
				status === "unavailable"
					? "Scan complete. Could not reload the library."
					: "Scan complete.";
		} catch {
			this.#scanStatus.textContent = "Could not rescan the books folder.";
		} finally {
			this.#scanning = false;
			this.#rescan.removeAttribute("aria-disabled");
		}
	}

	#discard(): void {
		this.#observer.disconnect();
		this.#browse = null;
		this.#failed = false;
		this.#tail.hidden = true;
		this.#resumeLink.hidden = true;
		this.#passages.reset();
		this.#grid.reset();
	}

	#schedule(delay: number): void {
		this.#timer = window.setTimeout(() => void this.#load(1), delay);
	}

	async #next(manual = false): Promise<void> {
		const browse = this.#browse;
		if (!browse || browse.page >= browse.pages || (this.#failed && !manual))
			return;
		await this.#load(browse.page + 1, manual);
	}

	async #load(
		page: number,
		manual = false,
	): Promise<Library["status"] | undefined> {
		if (!this.#active || this.#request) return undefined;
		window.clearTimeout(this.#timer);
		const request = new AbortController();
		this.#request = request;
		this.#grid.view.setAttribute("aria-busy", "true");
		const pin = this.#browse?.pin;
		const recent = this.#recent;
		let result: Library;
		try {
			result = await getLibrary(page, this.#location, request.signal, pin);
		} catch {
			result = { status: "unavailable" };
		}
		if (request.signal.aborted) return undefined;
		this.#request = null;
		this.#grid.view.removeAttribute("aria-busy");

		if (result.status === "missing") {
			this.#discard();
			this.#tools.hidden = true;
			this.#status.replaceChildren(
				message(
					"Folder unavailable",
					"Open a parent folder to continue browsing.",
					"folder",
				),
			);
		} else if (result.status !== "ready") {
			if (page > 1) this.#failed = true;
			if (!this.#browse) this.#showWaiting(result.status);
		} else if (page > 1 && result.revision !== this.#browse?.revision) {
			this.#discard();
			window.scrollTo(0, 0);
			return this.#load(1);
		} else {
			if (page > 1) this.#failed = false;
			this.#accept(result, pin, manual, recent);
		}

		this.#observeMore();
		if (result.status === "scanning") this.#schedule(550);
		return result.status;
	}

	#accept(
		library: Extract<Library, { status: "ready" }>,
		pin: string | undefined,
		manual: boolean,
		recent: Book | undefined,
	): void {
		const fresh = library.revision !== this.#browse?.revision;
		const append = fresh || library.page > (this.#browse?.page ?? 0);
		if (fresh) {
			if (this.#browse) window.scrollTo(0, 0);
			this.#discard();
		}
		this.#browse = {
			revision: library.revision,
			pin: pin ?? library.recent ?? "",
			page: Math.max(library.page, this.#browse?.page ?? 0),
			pages: library.pages,
			hasFolders: library.directory.total_folders > 0,
		};
		const books =
			library.total === 1
				? "1 book"
				: `${library.total.toLocaleString()} books`;
		const folders = library.directory.total_folders;
		const total = folders
			? `${folders.toLocaleString()} ${folders === 1 ? "folder" : "folders"} · ${books}`
			: books;
		if (this.#total.textContent !== total) this.#total.textContent = total;
		const query = this.#location.query.trim();
		this.#tools.hidden = !library.total && !folders && !query;
		if (library.page === 1) {
			if (fresh) this.#showPath(library.directory.path);
			if (recent && !this.#location.folder && !query)
				this.#showResume(recent.folder_id ? recent : null);
			else this.#showResume(library.directory.resume);
			this.#passages.show();
		}
		if (fresh || append) {
			this.#status.replaceChildren();
			if (!library.total && !folders) {
				this.#status.append(
					query
						? message(
								"No matching titles",
								"Pages that contain your search appear below.",
								"search",
							)
						: this.#location.folder
							? message(
									"Folder is empty",
									"Add a PDF or a folder here, then select Rescan library.",
									"folder",
								)
							: message(
									"No books yet",
									"Save a PDF to your books folder, then select Rescan library.",
								),
				);
			}
		}
		const id = recent?.id ?? library.recent;
		const position =
			recent?.progress ??
			library.books.find((book) => book.id === id)?.progress;
		this.#grid.setRecent(id, position);
		const first = append
			? this.#grid.append([...library.directory.folders, ...library.books])
			: undefined;
		if (recent) this.#grid.setRecent(recent.id, recent.progress);
		const target = this.#returnBook ?? (manual ? first?.id : undefined);
		this.#returnBook = undefined;
		if (target) this.#focusBook(target);
		else if (this.#focusHeading) this.#heading.focus({ preventScroll: true });
		this.#focusHeading = false;
	}

	#showPath(path: FolderLink[]): void {
		const folder = this.#location.folder;
		const title = path.at(-1)?.name ?? (folder ? "Folder" : "Library");
		this.#heading.textContent = title;
		document.title = `${title} · Pageium`;
		this.#trail.hidden = !folder;
		if (!folder) return;
		const list = element("ol");
		for (const part of [{ id: "", name: "Library" }, ...path]) {
			const item = element("li");
			if (part.id === folder) {
				item.setAttribute("aria-current", "page");
				item.textContent = part.name;
			} else {
				const link = element("a");
				link.href = shelfHref({ folder: part.id, query: "" });
				link.append(
					icon(part.id ? "folder" : "book"),
					element("span", undefined, part.name),
				);
				item.append(link);
			}
			list.append(item);
		}
		this.#trail.replaceChildren(list);
	}

	#showResume(book: Book | null): void {
		this.#resumeLink.hidden = !book?.progress;
		if (!book?.progress) return;
		this.#resumeLink.href = shelfHref(this.#location, book.id);
		this.#resumeLink.dataset.book = book.id;
		this.#resumeLink.replaceChildren(
			icon("book"),
			element("span", undefined, "Continue reading"),
			element("strong", undefined, book.title),
			element("span", "book-meta", positionLabel(book.progress)),
		);
	}

	#focusBook(id: string): void {
		if (this.#passages.focusOpened(id) || this.#grid.focusEntry(id)) return;
		if (!this.#resumeLink.hidden && this.#resumeLink.dataset.book === id) {
			this.#resumeLink.focus();
			return;
		}
		const fallback = this.#tools.hidden ? this.#heading : this.#input;
		fallback.focus();
	}

	#showWaiting(status: "scanning" | "unavailable"): void {
		const waiting = status === "scanning";
		this.#status.replaceChildren(
			waiting
				? message(
						"Scanning for PDFs",
						"The library will appear when the scan finishes.",
						"scan",
					)
				: message(
						"Library unavailable",
						"The books folder could not be reached.",
						"alert",
					),
		);
	}

	#observeMore(): void {
		this.#observer.disconnect();
		const browse = this.#browse;
		this.#tail.hidden = !browse || browse.page >= browse.pages;
		const items = browse?.hasFolders ? "items" : "books";
		this.#moreLabel.textContent = this.#failed
			? `Retry loading ${items}`
			: `Load more ${items}`;
		if (!this.#tail.hidden && !this.#failed) this.#observer.observe(this.#tail);
	}
}
