import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { type LibraryQuery, LibraryText } from "./library-text.mts";

const [path, extractor] = process.argv.slice(2);
if (!path || !extractor) throw new Error("Missing text database or revision");
const db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
const version = db.prepare("PRAGMA data_version");
const prepared = db.prepare(
	"SELECT book FROM book_pages WHERE extractor=? AND body IS NOT NULL",
);
const body = db.prepare(
	"SELECT body FROM book_pages WHERE book=? AND extractor=?",
);
const library = new LibraryText();
let loaded: unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

function readPages(book: string, revision: string): string[] {
	const bytes = body.get(book, revision)?.body;
	if (!(bytes instanceof Uint8Array)) return [];
	try {
		const payload: unknown = JSON.parse(gunzipSync(bytes).toString());
		if (isRecord(payload) && isStrings(payload.pages)) return payload.pages;
	} catch {
		// Leave one damaged book out of the search and keep the others.
	}
	return [];
}

function refresh(revision: string): void {
	const current = version.get()?.data_version;
	if (current === loaded) return;
	const books = new Set<string>();
	for (const { book } of prepared.all(revision))
		if (typeof book === "string") books.add(book);
	library.retain(books);
	for (const book of books)
		if (!library.has(book)) library.add(book, readPages(book, revision));
	loaded = current;
}

function readQuery(line: string): LibraryQuery {
	const value: unknown = JSON.parse(line);
	if (
		!isRecord(value) ||
		typeof value.query !== "string" ||
		!isStrings(value.books) ||
		!Number.isSafeInteger(value.offset) ||
		!Number.isSafeInteger(value.limit)
	)
		throw new Error("Invalid library query");
	return {
		query: value.query,
		books: value.books,
		offset: Number(value.offset),
		limit: Number(value.limit),
	};
}

for await (const line of createInterface({ input: process.stdin })) {
	let reply: unknown = null;
	try {
		const query = readQuery(line);
		refresh(extractor);
		reply = library.search(query);
	} catch (error) {
		console.error(error instanceof Error ? error.message : "Search failed");
	}
	process.stdout.write(`${JSON.stringify(reply)}\n`);
}
