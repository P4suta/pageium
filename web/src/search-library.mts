import { createInterface } from "node:readline";
import { EmbeddedPages } from "./embedded-pages.mts";
import type { Embed } from "./embedding.mts";
import {
	type LibraryMatches,
	type LibraryQuery,
	LibraryText,
} from "./library-text.mts";
import { readTerms } from "./page-text.mts";
import { isRecord, isStrings, PreparedText } from "./prepared-text.mts";

const [textPath, extractor, pagesPath, model] = process.argv.slice(2);
if (!textPath || !extractor || !pagesPath || !model)
	throw new Error("Missing text database, revision, page database, or model");
const prepared = new PreparedText(textPath, extractor);
const library = new LibraryText();
let loaded: unknown;
let store: EmbeddedPages | undefined;
let embed: Embed | undefined;

function refresh(): void {
	const version = prepared.version();
	if (version === loaded) return;
	const books = prepared.books();
	library.retain(books);
	for (const book of books)
		if (!library.has(book)) library.add(book, prepared.pages(book));
	loaded = version;
}

async function relate(
	query: LibraryQuery,
	pagesPath: string,
	model: string,
): Promise<LibraryMatches["hits"]> {
	try {
		store ??= new EmbeddedPages(pagesPath, true);
		if (!library.embed(store)) return [];
		const { embedQuestion, loadModel } = await import("./embedding.mts");
		embed ??= await loadModel(model, 2);
		return library.relate(query, await embedQuestion(embed, query.query));
	} catch (error) {
		console.error(error instanceof Error ? error.message : "Ranking failed");
		return [];
	}
}

async function search(
	query: LibraryQuery,
	pagesPath: string,
	model: string,
): Promise<LibraryMatches> {
	refresh();
	const matches = library.search(query);
	if (matches.total || !readTerms(query.query)?.spellings) return matches;
	const hits = await relate(query, pagesPath, model);
	return { ...matches, total: hits.length, related: hits.length > 0, hits };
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
	let reply: LibraryMatches | null = null;
	try {
		reply = await search(readQuery(line), pagesPath, model);
	} catch (error) {
		console.error(error instanceof Error ? error.message : "Search failed");
	}
	process.stdout.write(`${JSON.stringify(reply)}\n`);
}
