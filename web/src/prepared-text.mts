import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStrings(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

export class PreparedText {
	readonly #extractor: string;
	readonly #version;
	readonly #books;
	readonly #body;

	constructor(path: string, extractor: string) {
		this.#extractor = extractor;
		const db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
		this.#version = db.prepare("PRAGMA data_version");
		this.#books = db.prepare(
			"SELECT book FROM book_pages WHERE extractor=? AND body IS NOT NULL",
		);
		this.#body = db.prepare(
			"SELECT body FROM book_pages WHERE book=? AND extractor=?",
		);
	}

	version(): unknown {
		return this.#version.get()?.data_version;
	}

	books(): Set<string> {
		const books = new Set<string>();
		for (const { book } of this.#books.all(this.#extractor))
			if (typeof book === "string") books.add(book);
		return books;
	}

	pages(book: string): string[] {
		const bytes = this.#body.get(book, this.#extractor)?.body;
		if (!(bytes instanceof Uint8Array)) return [];
		try {
			const payload: unknown = JSON.parse(gunzipSync(bytes).toString());
			if (isRecord(payload) && isStrings(payload.pages)) return payload.pages;
		} catch {
			// Leave one damaged book out of the search and keep the others.
		}
		return [];
	}
}
