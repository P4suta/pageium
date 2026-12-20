import { existsSync } from "node:fs";
import { setPriority } from "node:os";
import { join } from "node:path";
import { EmbeddedPages, pageKey } from "./embedded-pages.mts";
import { PreparedText } from "./prepared-text.mts";
import { dimensions, splitPassages } from "./related-pages.mts";

// Threads inherit the priority of the thread that starts them.
setPriority(0, 19);

const [textPath, extractor, pagesPath, model, scope] = process.argv.slice(2);
if (!textPath || !extractor || !pagesPath || !model)
	throw new Error("Missing text database, revision, page database, or model");

async function embedPages(
	store: EmbeddedPages,
	model: string,
	pages: ReadonlyMap<string, string[]>,
): Promise<void> {
	const { embedPassage, loadModel } = await import("./embedding.mts");
	const embed = await loadModel(model, 2);
	for (const [key, passages] of pages) {
		const vectors = new Float32Array(passages.length * dimensions);
		for (const [index, passage] of passages.entries())
			vectors.set(await embedPassage(embed, passage), index * dimensions);
		store.add(key, vectors);
	}
}

if (existsSync(join(model, "model.onnx"))) {
	const text = new PreparedText(textPath, extractor);
	const store = new EmbeddedPages(pagesPath, false);
	const stored = store.keys();
	const current = new Set<string>();
	const missing = new Map<string, string[]>();
	for (const book of text.books())
		for (const page of text.pages(book)) {
			const key = pageKey(page);
			if (current.has(key)) continue;
			const passages = splitPassages(page);
			if (!passages.length) continue;
			current.add(key);
			if (!stored.has(key)) missing.set(key, passages);
		}
	if (scope === "complete") store.retain(current);
	if (missing.size) await embedPages(store, model, missing);
}
