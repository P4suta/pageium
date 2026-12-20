import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import { dimensions, plainText, similarity } from "./related-pages.mts";

export type Embed = (text: string) => Promise<Float32Array>;

const tokenLimit = 512;

export async function openRuntime(model: Uint8Array, threads: number) {
	// The runtime sends usage data to Microsoft unless this variable is set before it loads.
	process.env.ORT_DISABLE_TELEMETRY = "1";
	const { InferenceSession, Tensor } = await import("onnxruntime-node");
	const session = await InferenceSession.create(model, {
		intraOpNumThreads: threads,
		interOpNumThreads: 1,
	});
	return { session, Tensor };
}

function readPinned(directory: string, digest: string, name: string): Buffer {
	const bytes = readFileSync(join(directory, name));
	if (createHash("sha256").update(bytes).digest("hex") !== digest)
		throw new Error(`Unexpected contents in ${name}`);
	return bytes;
}

function readObject(directory: string, digest: string, name: string): object {
	const value: unknown = JSON.parse(
		readPinned(directory, digest, name).toString(),
	);
	if (typeof value !== "object" || value === null)
		throw new Error(`Unexpected contents in ${name}`);
	return value;
}

// Xenova/multilingual-e5-small at revision 761b726dd34fb83930e26aab4e9ac3899aa1fa78.
export async function loadModel(
	directory: string,
	threads: number,
): Promise<Embed> {
	const tokenizer = new Tokenizer(
		readObject(
			directory,
			"0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
			"tokenizer.json",
		),
		readObject(
			directory,
			"a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b",
			"tokenizer_config.json",
		),
	);
	const { session, Tensor } = await openRuntime(
		readPinned(
			directory,
			"f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
			"model.onnx",
		),
		threads,
	);
	return async (text) => {
		const ids = tokenizer.encode(text).ids.slice(0, tokenLimit);
		const tensor = (values: number[]) =>
			new Tensor("int64", BigInt64Array.from(values, BigInt), [1, ids.length]);
		const states = (
			await session.run({
				input_ids: tensor(ids),
				attention_mask: tensor(ids.map(() => 1)),
				...(session.inputNames.includes("token_type_ids") && {
					token_type_ids: tensor(ids.map(() => 0)),
				}),
			})
		).last_hidden_state?.data;
		if (
			!(states instanceof Float32Array) ||
			states.length !== ids.length * dimensions
		)
			throw new Error("Unexpected model output");
		const pooled = new Float32Array(dimensions);
		for (const [index, value] of states.entries())
			pooled[index % dimensions] = (pooled[index % dimensions] ?? 0) + value;
		const norm = Math.sqrt(similarity(pooled, pooled));
		if (!(norm > 0 && Number.isFinite(norm)))
			throw new Error("Unexpected model output");
		return pooled.map((value) => value / norm);
	};
}

export const embedQuestion = (embed: Embed, question: string) =>
	embed(`query: ${plainText(question)}`);

export const embedPassage = (embed: Embed, passage: string) =>
	embed(`passage: ${passage}`);
