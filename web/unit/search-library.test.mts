import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { LibraryText } from "../src/library-text.mts";

const script = fileURLToPath(
	new URL("../src/search-library.mts", import.meta.url),
);

test("lists exact spellings before other spellings in the requested book order", () => {
	const library = new LibraryText();
	library.add("a", ["サーバの設定", "", "サーバーの設定"]);
	library.add("b", ["サーバーの監視"]);
	library.add("blank", ["", " \n"]);
	const all = library.search({
		query: "サーバー",
		books: ["b", "blank", "absent", "a"],
		offset: 0,
		limit: 30,
	});
	assert.equal(all.searched, 2);
	assert.equal(all.total, 3);
	assert.deepEqual(
		all.hits.map(({ book, page, match }) => [book, page, match]),
		[
			["b", 1, "サーバー"],
			["a", 3, "サーバー"],
			["a", 1, "サーバ"],
		],
	);
	const second = library.search({
		query: "サーバー",
		books: ["a"],
		offset: 1,
		limit: 1,
	});
	assert.equal(second.total, 2);
	assert.deepEqual(
		second.hits.map(({ page }) => page),
		[1],
	);
});

test("follows books that the server prepares, replaces, and removes", async () => {
	const root = mkdtempSync(join(tmpdir(), "pageium-library-"));
	const path = join(root, "book-text.sqlite3");
	const db = new DatabaseSync(path);
	db.exec(
		"CREATE TABLE book_pages(book TEXT PRIMARY KEY, extractor TEXT NOT NULL, body BLOB)",
	);
	const store = (book: string, extractor: string, pages: string[] | null) =>
		db
			.prepare("INSERT OR REPLACE INTO book_pages VALUES(?,?,?)")
			.run(book, extractor, pages && gzipSync(JSON.stringify({ pages })));
	store("kept", "current", ["公開鍵の配布"]);
	store("stale", "previous", ["公開鍵の失効"]);
	store("locked", "current", null);
	db.exec("INSERT INTO book_pages VALUES('damaged', 'current', x'1f8b')");
	const child = spawn(
		process.execPath,
		[script, path, "current", join(root, "pages"), join(root, "model")],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	const ask = async (request: unknown) => {
		child.stdin.write(`${JSON.stringify(request)}\n`);
		return JSON.parse((await lines.next()).value ?? "");
	};
	const books = ["kept", "stale", "locked", "damaged", "added"];
	const query = { query: "公開鍵", books, offset: 0, limit: 30 };
	try {
		assert.deepEqual(await ask(query), {
			searched: 1,
			total: 1,
			related: false,
			hits: [
				{ book: "kept", page: 1, before: "", match: "公開鍵", after: "の配布" },
			],
		});
		store("added", "current", ["表紙", "公開鍵の検証"]);
		const added = await ask(query);
		assert.equal(added.searched, 2);
		assert.deepEqual(
			added.hits.map((hit: { book: string; page: number }) => [
				hit.book,
				hit.page,
			]),
			[
				["kept", 1],
				["added", 2],
			],
		);
		assert.deepEqual(await ask({ ...query, query: "鍵をどう配るか" }), {
			searched: 2,
			total: 0,
			related: false,
			hits: [],
		});
		assert.equal(await ask({ query: "公開鍵" }), null);
		db.exec("DELETE FROM book_pages WHERE book='kept'");
		assert.equal((await ask(query)).total, 1);
	} finally {
		child.kill();
		db.close();
		rmSync(root, { recursive: true, force: true });
	}
});
