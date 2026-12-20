import { getPassages, type PassageHit, type Passages } from "./api";
import { element, icon } from "./dom";
import { type ShelfLocation, shelfHref } from "./location";

function pageCount(total: number, kind = ""): string {
	return `${total.toLocaleString()} ${kind}${total === 1 ? "page" : "pages"}`;
}

export class LibraryPassages {
	readonly view = element("section", "passages");
	readonly jump = element("button", "shelf-more passages-jump");
	readonly #heading = element("h2", "passages-heading");
	readonly #status = element("p", "passages-status");
	readonly #list = element("ol", "passages-list");
	readonly #more = element("button", "shelf-more");
	readonly #moreLabel = element("span");
	#loaded: Passages | null = null;
	#request: AbortController | null = null;
	#opened: HTMLAnchorElement | null = null;

	constructor(readonly location: () => ShelfLocation) {
		this.#heading.id = "passages-heading";
		this.#heading.tabIndex = -1;
		this.view.setAttribute("aria-labelledby", this.#heading.id);
		this.#status.setAttribute("role", "status");
		this.jump.type = this.#more.type = "button";
		this.jump.addEventListener("click", () => {
			this.#heading.scrollIntoView({ block: "start" });
			this.#heading.focus({ preventScroll: true });
		});
		this.#more.append(icon("arrow-left"), this.#moreLabel);
		this.#more.addEventListener("click", () => {
			void this.#load((this.#loaded?.page ?? 0) + 1);
		});
		this.view.append(this.#heading, this.#status, this.#list, this.#more);
		this.reset();
	}

	show(): void {
		this.view.hidden = !this.location().query.trim();
		if (!this.view.hidden && !this.#loaded) void this.#load(1);
	}

	pause(): void {
		this.#request?.abort();
		this.#request = null;
	}

	reset(): void {
		this.pause();
		this.#loaded = null;
		this.#opened = null;
		this.#list.replaceChildren();
		this.#heading.textContent = "In the books";
		this.view.hidden = this.#more.hidden = this.jump.hidden = true;
	}

	focusOpened(book: string): boolean {
		const link = this.#opened;
		this.#opened = null;
		if (!link?.isConnected || link.dataset.book !== book) return false;
		link.focus({ preventScroll: true });
		link.scrollIntoView({ block: "nearest" });
		return true;
	}

	async #load(page: number): Promise<void> {
		if (this.#request) return;
		const request = new AbortController();
		this.#request = request;
		if (page === 1) this.#status.textContent = "Searching the books…";
		try {
			const passages = await getPassages(page, this.location(), request.signal);
			if (!request.signal.aborted) this.#accept(passages);
		} catch {
			if (request.signal.aborted) return;
			this.#status.textContent = "The books could not be searched.";
			this.#moreLabel.textContent = "Retry search";
			this.#more.hidden = false;
		}
		if (this.#request === request) this.#request = null;
	}

	#accept(passages: Passages): void {
		const { hits, page, pages, total, related, searched, books } = passages;
		this.#loaded = passages;
		const items = hits.map((hit) => this.#item(hit));
		this.#list.append(...items);
		if (related) this.#heading.textContent = "Related pages";
		const found = related
			? `No page has these words. ${pageCount(total, "related ")}`
			: total
				? pageCount(total)
				: "No matching pages";
		this.#status.textContent = `${found} · ${searched.toLocaleString()} of ${books.toLocaleString()} books searchable`;
		this.jump.textContent = related
			? pageCount(total, "related ")
			: `${pageCount(total)} in the books`;
		this.jump.hidden = !total;
		this.#moreLabel.textContent = "Show more pages";
		this.#more.hidden = page >= pages;
		if (page > 1) items[0]?.querySelector("a")?.focus({ preventScroll: true });
	}

	#item(hit: PassageHit): HTMLLIElement {
		const item = element("li");
		const link = element("a", "passage");
		link.href = shelfHref(this.location(), hit.book, {
			page: hit.page,
			find: hit.match,
		});
		link.dataset.book = hit.book;
		link.addEventListener("click", () => {
			this.#opened = link;
		});
		const text = element("p", "passage-text");
		text.append(hit.before);
		if (hit.match)
			text.append(element("mark", undefined, hit.match), hit.after);
		link.append(
			element("strong", "book-title", hit.title),
			element(
				"span",
				"book-meta",
				hit.folder ? `Page ${hit.page} · ${hit.folder}` : `Page ${hit.page}`,
			),
			text,
		);
		item.append(link);
		return item;
	}
}
