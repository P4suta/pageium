import { findTerm, fold, readTerms, type Terms } from "./page-text.mts";

export const dimensions = 384;
const passageLength = 400;
const shared = 64;
export const passageRule = `${passageLength} characters, ${shared} shared`;

export interface EmbeddedPage {
	folded: string;
	passages: readonly { text: string; folded: string }[];
	vectors: Float32Array;
}

export interface RelatedPage {
	index: number;
	passage: string;
	term: Terms | null;
	meaning: number;
	mentioned: number;
	score: number;
}

interface WeightedTerm {
	terms: Terms;
	weight: number;
}

const words = new Intl.Segmenter("ja", { granularity: "word" });
const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const contentWord = /^[\p{Script=Han}\p{Script=Katakana}ーa-z0-9]{2,}$/u;

export function plainText(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/[\u200b\ufeff]/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
}

export function splitPassages(text: string): string[] {
	const characters = Array.from(plainText(text));
	const passages: string[] = [];
	for (let start = 0; start < characters.length; ) {
		const end = start + passageLength;
		passages.push(characters.slice(start, end).join(""));
		if (end >= characters.length) break;
		start = end - shared;
	}
	return passages;
}

function termsOf(
	question: string,
	pages: readonly EmbeddedPage[],
): WeightedTerm[] {
	const found = new Map<string, Terms>();
	for (const { segment } of words.segment(question.normalize("NFKC"))) {
		const word = fold(segment);
		const terms = contentWord.test(word) ? readTerms(word) : null;
		if (terms) found.set(word, terms);
	}
	return Array.from(found.values(), (terms) => {
		const mentions = pages.filter(({ folded }) =>
			findTerm(folded, terms),
		).length;
		return { terms, weight: Math.log1p(pages.length / (mentions + 1)) };
	}).sort((a, b) => b.weight - a.weight);
}

export function similarity(
	left: Float32Array,
	right: Float32Array,
	offset = 0,
): number {
	let sum = 0;
	for (let i = 0; i < dimensions; i++)
		sum += (left[i] ?? 0) * (right[offset + i] ?? 0);
	return sum;
}

export function rankPages(
	question: string,
	vector: Float32Array,
	pages: readonly EmbeddedPage[],
): RelatedPage[] {
	const terms = termsOf(question, pages);
	const total = terms.reduce((sum, { weight }) => sum + weight, 0);
	const coverage = (folded: string) =>
		total
			? terms.reduce(
					(sum, term) => sum + (findTerm(folded, term.terms) ? term.weight : 0),
					0,
				) / total
			: 0;
	const ranked: RelatedPage[] = [];
	for (const [index, page] of pages.entries()) {
		const mentioned = coverage(page.folded);
		let best: RelatedPage | undefined;
		for (const [at, { text, folded }] of page.passages.entries()) {
			const meaning = similarity(vector, page.vectors, at * dimensions);
			const score = meaning + 0.2 * coverage(folded) + 0.12 * mentioned;
			if (best && best.score >= score) continue;
			const term = terms.find(({ terms }) => findTerm(folded, terms));
			best = {
				index,
				passage: text,
				term: term?.terms ?? null,
				meaning,
				mentioned,
				score,
			};
		}
		if (best) ranked.push(best);
	}
	return ranked.sort((a, b) => b.score - a.score || a.index - b.index);
}

// The model scores unrelated text up to about 0.86 for Japanese or a single word and 0.81 for an English question.
export function isRelated(
	question: string,
	{ meaning, mentioned }: Pick<RelatedPage, "meaning" | "mentioned">,
): boolean {
	const english = !japanese.test(question) && /\S\s+\S/u.test(question);
	const close = english ? 0.82 : 0.865;
	return meaning >= (mentioned >= 0.5 ? close - 0.015 : close);
}
