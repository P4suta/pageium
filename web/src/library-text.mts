import { type EmbeddedPages, pageKey } from "./embedded-pages.mts";
import {
	findTerm,
	fold,
	type Passage,
	passageAt,
	readTerms,
} from "./page-text.mts";
import {
	dimensions,
	type EmbeddedPage,
	isRelated,
	rankPages,
	splitPassages,
} from "./related-pages.mts";

export interface LibraryQuery {
	query: string;
	books: string[];
	offset: number;
	limit: number;
}

export interface LibraryHit extends Passage {
	book: string;
	page: number;
}

export interface LibraryMatches {
	searched: number;
	total: number;
	related: boolean;
	hits: LibraryHit[];
}

interface Page {
	text: string;
	folded: string;
	key?: string;
	embedded?: EmbeddedPage | null;
}

const relatedLimit = 12;

function readEmbedded(
	page: Page,
	store: Pick<EmbeddedPages, "get">,
): EmbeddedPage | null {
	page.key ??= pageKey(page.text);
	const vectors = store.get(page.key);
	if (!vectors) return null;
	const passages = splitPassages(page.text).map((text) => ({
		text,
		folded: fold(text),
	}));
	return vectors.length === passages.length * dimensions
		? { folded: page.folded, passages, vectors }
		: null;
}

export class LibraryText {
	readonly #books = new Map<string, Page[]>();

	has(book: string): boolean {
		return this.#books.has(book);
	}

	add(book: string, pages: readonly string[]): void {
		this.#books.set(
			book,
			pages.map((text) => ({ text, folded: fold(text) })),
		);
	}

	retain(books: ReadonlySet<string>): void {
		for (const book of this.#books.keys())
			if (!books.has(book)) this.#books.delete(book);
	}

	embed(store: Pick<EmbeddedPages, "get">): boolean {
		let embedded = false;
		for (const pages of this.#books.values())
			for (const page of pages) {
				if (page.folded) page.embedded ??= readEmbedded(page, store);
				if (page.embedded) embedded = true;
			}
		return embedded;
	}

	search({ query, books, offset, limit }: LibraryQuery): LibraryMatches {
		const terms = readTerms(query);
		const exact: { book: string; page: number; text: string }[] = [];
		const respelled: typeof exact = [];
		let searched = 0;
		for (const book of books) {
			const pages = this.#books.get(book) ?? [];
			if (pages.some(({ folded }) => folded)) searched++;
			if (!terms) continue;
			for (const [index, { text, folded }] of pages.entries()) {
				const found = findTerm(folded, terms);
				if (found)
					(found.exact ? exact : respelled).push({
						book,
						page: index + 1,
						text,
					});
			}
		}
		const found = [...exact, ...respelled];
		return {
			searched,
			total: found.length,
			related: false,
			hits: found.slice(offset, offset + limit).map(({ book, page, text }) => ({
				book,
				page,
				...passageAt(text, terms),
			})),
		};
	}

	relate({ query, books }: LibraryQuery, vector: Float32Array): LibraryHit[] {
		const places: { book: string; page: number }[] = [];
		const pages: EmbeddedPage[] = [];
		for (const book of books)
			for (const [index, { embedded }] of (
				this.#books.get(book) ?? []
			).entries()) {
				if (!embedded) continue;
				places.push({ book, page: index + 1 });
				pages.push(embedded);
			}
		return rankPages(query, vector, pages)
			.filter((page) => isRelated(query, page))
			.slice(0, relatedLimit)
			.flatMap(({ index, passage, term }) => {
				const place = places[index];
				if (!place) return [];
				const { before, match, after } = passageAt(passage, term);
				return {
					...place,
					before: before + match + after,
					match: "",
					after: "",
				};
			});
	}
}
