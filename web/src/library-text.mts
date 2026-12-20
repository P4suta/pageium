import {
	findTerm,
	fold,
	type Passage,
	passageAt,
	readTerms,
} from "./page-text.mts";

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
	hits: LibraryHit[];
}

interface Page {
	text: string;
	folded: string;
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
		const listed = terms ? found.slice(offset, offset + limit) : [];
		return {
			searched,
			total: found.length,
			hits: terms
				? listed.map(({ book, page, text }) => ({
						book,
						page,
						...passageAt(text, terms),
					}))
				: [],
		};
	}
}
