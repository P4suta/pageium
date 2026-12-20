import { element, icon } from "./dom";

export interface ShelfLocation {
	folder: string;
	query: string;
}

export interface Visit {
	page: number;
	find: string;
}

export function shelfHref(
	{ folder, query }: ShelfLocation,
	book?: string,
	visit?: Visit,
): string {
	const params = new URLSearchParams();
	if (book) params.set("book", book);
	params.set("folder", folder);
	if (query) params.set("q", query);
	if (visit) {
		params.set("page", String(visit.page));
		if (visit.find) params.set("find", visit.find);
	}
	return `#${params}`;
}

export function readVisit(params: URLSearchParams): Visit | undefined {
	const page = params.get("page") ?? "";
	return /^[1-9]\d{0,5}$/.test(page)
		? { page: Number(page), find: params.get("find") ?? "" }
		: undefined;
}

export function backToShelf(location: ShelfLocation): HTMLAnchorElement {
	const link = element("a", "library-link");
	link.href = shelfHref(location);
	link.append(
		icon("arrow-left"),
		element("span", undefined, location.folder ? "Folder" : "Library"),
	);
	return link;
}
