import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { passageRule, plainText } from "./related-pages.mts";

const source = `multilingual-e5-small@761b726; ${passageRule}`;

export function pageKey(text: string): string {
	return createHash("sha256").update(plainText(text)).digest("hex");
}

export class EmbeddedPages {
	readonly #db: DatabaseSync;
	readonly #vectors: StatementSync;

	constructor(path: string, readOnly: boolean) {
		this.#db = new DatabaseSync(path, { readOnly, timeout: 3000 });
		if (!readOnly)
			this.#db.exec(
				`PRAGMA auto_vacuum=FULL;
				 CREATE TABLE IF NOT EXISTS embedded_pages(page TEXT PRIMARY KEY, source TEXT NOT NULL, vectors BLOB NOT NULL)`,
			);
		this.#vectors = this.#db.prepare(
			"SELECT vectors FROM embedded_pages WHERE page=? AND source=?",
		);
	}

	get(page: string): Float32Array | null {
		const vectors = this.#vectors.get(page, source)?.vectors;
		return vectors instanceof Uint8Array
			? new Float32Array(Uint8Array.from(vectors).buffer)
			: null;
	}

	add(page: string, vectors: Float32Array): void {
		this.#db
			.prepare(
				"INSERT OR REPLACE INTO embedded_pages(page,source,vectors) VALUES(?,?,?)",
			)
			.run(
				page,
				source,
				new Uint8Array(vectors.buffer, vectors.byteOffset, vectors.byteLength),
			);
	}

	keys(): Set<string> {
		const keys = new Set<string>();
		for (const { page } of this.#db
			.prepare("SELECT page FROM embedded_pages WHERE source=?")
			.all(source))
			if (typeof page === "string") keys.add(page);
		return keys;
	}

	retain(pages: ReadonlySet<string>): void {
		this.#db.exec("BEGIN IMMEDIATE");
		this.#db.prepare("DELETE FROM embedded_pages WHERE source<>?").run(source);
		const remove = this.#db.prepare("DELETE FROM embedded_pages WHERE page=?");
		for (const page of this.keys()) if (!pages.has(page)) remove.run(page);
		this.#db.exec("COMMIT");
	}
}
