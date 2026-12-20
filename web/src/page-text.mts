export interface Passage {
	before: string;
	match: string;
	after: string;
}

export interface Terms {
	exact: string;
	spellings: RegExp | null;
}

interface Match {
	start: number;
	end: number;
	exact: boolean;
}

const ignored = /[\s\u200b\ufeff]+/gu;
// Japanese technical terms of three or more characters often omit the final long vowel mark.
const katakanaWord = /([\u30a1-\u30fa][\u30a1-\u30fc]+[\u30a1-\u30fa])ー?/gu;
const clusters = new Intl.Segmenter("ja", { granularity: "grapheme" });
const contextBefore = 32;
const contextAfter = 68;

export function fold(text: string): string {
	return text.normalize("NFKC").toLowerCase().replace(ignored, "");
}

function quoted(query: string): string | undefined {
	const text = query.trim();
	const [open, close] = [text.at(0), text.at(-1)];
	return text.length > 2 &&
		((open === '"' && close === '"') || (open === "「" && close === "」"))
		? text.slice(1, -1)
		: undefined;
}

export function readTerms(query: string): Terms | null {
	const phrase = quoted(query);
	const exact = fold(phrase ?? query);
	if (!exact) return null;
	if (phrase !== undefined) return { exact, spellings: null };
	const pattern = exact
		.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")
		.replace(katakanaWord, "$1ー?");
	return { exact, spellings: new RegExp(pattern) };
}

export function findTerm(
	folded: string,
	{ exact, spellings }: Terms,
): Match | null {
	const start = folded.indexOf(exact);
	if (start >= 0) return { start, end: start + exact.length, exact: true };
	const match = spellings?.exec(folded);
	return match
		? {
				start: match.index,
				end: match.index + match[0].length,
				exact: false,
			}
		: null;
}

// The PDF.js find controller removes a line break after a Japanese character and reads others as a space.
function joinLines(text: string): string {
	return text
		.replace(/(?<=[\p{Ideographic}\u3040-\u30ff])\n/gu, "")
		.replace(/\s+/gu, " ");
}

export function passageAt(text: string, terms: Terms | null): Passage {
	let folded = "";
	const visible: { index: number; offset: number }[] = [];
	for (const { segment, index } of clusters.segment(text)) {
		const part = fold(segment);
		if (!part) continue;
		visible.push({ index, offset: folded.length });
		folded += part;
	}
	const indexOf = (cluster: number) => visible[cluster]?.index ?? text.length;
	const found = (terms && findTerm(folded, terms)) ?? { start: 0, end: 0 };
	const first = Math.max(
		0,
		visible.findLastIndex(({ offset }) => offset <= found.start),
	);
	const next = visible.findIndex(({ offset }) => offset >= found.end);
	const last = next < 0 ? visible.length : next;
	const opening = Math.max(0, first - contextBefore);
	const closing = Math.min(visible.length, last + contextAfter);
	const match = text.slice(indexOf(first), indexOf(last)).trimEnd();
	return {
		before:
			(opening > 0 ? "…" : "") +
			joinLines(text.slice(indexOf(opening), indexOf(first))),
		match: joinLines(match),
		after:
			joinLines(
				text.slice(indexOf(first) + match.length, indexOf(closing)),
			).trimEnd() + (closing < visible.length ? "…" : ""),
	};
}
