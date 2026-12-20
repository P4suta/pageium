import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { EmbeddedPages, pageKey } from "../src/embedded-pages.mts";
import { loadModel } from "../src/embedding.mts";
import { LibraryText } from "../src/library-text.mts";
import { dimensions, isRelated, splitPassages } from "../src/related-pages.mts";

const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), "pageium-related-"));
after(() => rmSync(root, { recursive: true, force: true }));

// The similarity to the first axis equals the requested value.
function vectorAt(...similarities: number[]): Float32Array {
	const vectors = new Float32Array(similarities.length * dimensions);
	for (const [index, similarity] of similarities.entries()) {
		vectors[index * dimensions] = similarity;
		vectors[index * dimensions + 1] = Math.sqrt(1 - similarity ** 2);
	}
	return vectors;
}

test("splits a page into overlapping passages that keep every character", () => {
	assert.deepEqual(splitPassages(" \n\u200b"), []);
	assert.deepEqual(splitPassages("ＡＢＣ\n 鍵"), ["ABC 鍵"]);
	const text = Array.from({ length: 800 }, (_, index) =>
		String.fromCodePoint(0x20000 + index),
	).join("");
	const passages = splitPassages(text);
	assert.deepEqual(
		passages.map((passage) => Array.from(passage).length),
		[400, 400, 128],
	);
	assert.equal(
		passages
			.map((passage, index) =>
				Array.from(passage)
					.slice(index ? 64 : 0)
					.join(""),
			)
			.join(""),
		text,
	);
	assert.equal(splitPassages("a".repeat(400)).length, 1);
});

test("needs a close meaning, or a fairly close one with shared words", () => {
	for (const [question, close] of [
		["鍵をどう配るか", 0.865],
		["how do I share a key", 0.82],
		["netw ", 0.865],
	] as const) {
		const related = (meaning: number, mentioned: number) =>
			isRelated(question, { meaning, mentioned });
		assert.ok(related(close + 0.005, 0));
		assert.ok(related(close - 0.01, 0.6));
		assert.ok(!related(close - 0.01, 0.4));
		assert.ok(!related(close - 0.02, 1));
	}
});

test("ranks related pages of the selected books by meaning and shared words", () => {
	const pages = {
		a: ["証明書の失効", "攻撃の手口", "", "未処理"],
		b: [`${"序文".repeat(200)}鍵の失効を確かめる`],
		other: ["証明書の失効リスト"],
	};
	const vectors = new Map([
		[pageKey(pages.a[0] ?? ""), vectorAt(0.87)],
		[pageKey(pages.a[1] ?? ""), vectorAt(0.8)],
		[pageKey(pages.b[0] ?? ""), vectorAt(0.7, 0.9)],
		[pageKey(pages.other[0] ?? ""), vectorAt(0.99)],
	]);
	const library = new LibraryText();
	for (const [book, text] of Object.entries(pages)) library.add(book, text);
	const query = {
		query: "証明書は失効するか",
		books: ["b", "a", "absent"],
		offset: 0,
		limit: 30,
	};
	assert.equal(library.embed({ get: () => null }), false);
	assert.deepEqual(library.relate(query, vectorAt(1)), []);
	assert.equal(library.embed({ get: (key) => vectors.get(key) ?? null }), true);
	const hits = library.relate(query, vectorAt(1));
	assert.deepEqual(
		hits.map(({ book, page, match }) => [book, page, match]),
		[
			["a", 1, ""],
			["b", 1, ""],
		],
	);
	assert.equal(hits[0]?.before, "証明書の失効");
	assert.match(hits[1]?.before ?? "", /^….*鍵の失効を確かめる$/u);
});

test("keeps the embeddings of unchanged text and removes the rest", () => {
	const path = join(root, "embedded.sqlite3");
	const store = new EmbeddedPages(path, false);
	const kept = pageKey("公開鍵\nの 配布");
	const stored = vectorAt(0.25, 0.5);
	store.add(kept, stored);
	store.add(pageKey("古い本文"), vectorAt(1));
	const db = new DatabaseSync(path);
	db.exec(
		"INSERT INTO embedded_pages VALUES('other-model', 'previous', x'00')",
	);
	store.retain(new Set([pageKey("公開鍵 の　配布"), pageKey("新しい本文")]));
	const left = db.prepare("SELECT page FROM embedded_pages").all();
	assert.deepEqual(
		left.map(({ page }) => page),
		[kept],
	);
	db.close();
	assert.deepEqual(new EmbeddedPages(path, true).get(kept), stored);
});

test("embeds nothing without a model and keeps stored pages with a damaged one", async () => {
	const text = join(root, "book-text.sqlite3");
	const db = new DatabaseSync(text);
	db.exec(
		"CREATE TABLE book_pages(book TEXT PRIMARY KEY, extractor TEXT NOT NULL, body BLOB)",
	);
	db.prepare("INSERT INTO book_pages VALUES('a', 'current', ?)").run(
		gzipSync(JSON.stringify({ pages: ["既存", "追加"] })),
	);
	db.close();
	const model = join(root, "semantic");
	const pages = join(root, "pages.sqlite3");
	const script = new URL("../src/embed-library.mts", import.meta.url);
	const embed = () =>
		run(process.execPath, [
			fileURLToPath(script),
			text,
			"current",
			pages,
			model,
			"complete",
		]);
	await embed();
	assert.equal(existsSync(pages), false);

	const key = pageKey("既存");
	new EmbeddedPages(pages, false).add(key, vectorAt(1));
	mkdirSync(model);
	for (const name of ["model.onnx", "tokenizer.json", "tokenizer_config.json"])
		writeFileSync(join(model, name), "{}");
	await assert.rejects(embed());
	await assert.rejects(loadModel(model, 1), /Unexpected contents/);
	assert.deepEqual(new EmbeddedPages(pages, true).keys(), new Set([key]));
});

test("starts the runtime without its telemetry", async () => {
	const home = join(root, "home");
	mkdirSync(home);
	const module = new URL("../src/embedding.mts", import.meta.url).href;
	const { stdout, stderr } = await run(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`const { openRuntime } = await import(${JSON.stringify(module)});
			 await openRuntime(new Uint8Array([0]), 1).catch(() => console.log("refused"));`,
		],
		{ env: { PATH: process.env.PATH, HOME: home } },
	);
	assert.equal(stdout, "refused\n");
	assert.doesNotMatch(stderr, /telemetry/i);
	assert.deepEqual(readdirSync(home), []);
});
