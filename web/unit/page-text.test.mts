import assert from "node:assert/strict";
import { test } from "node:test";
import {
	findTerm,
	fold,
	passageAt,
	readTerms,
	type Terms,
} from "../src/page-text.mts";

function terms(query: string): Terms {
	const result = readTerms(query);
	assert.ok(result);
	return result;
}

function matched(text: string, query: string): string | null {
	const found = findTerm(fold(text), terms(query));
	return found && fold(text).slice(found.start, found.end);
}

test("folds width, case, compatibility characters, and line breaks", () => {
	assert.equal(fold("Ｗｅｂ　ｻｰﾊﾞ\nの\u200b⽅"), "webサーバの方");
	assert.equal(matched("情報セキュ\nリティ", "セキュリティ"), "セキュリティ");
	assert.equal(matched("OAuth 2.0", "oauth2.0"), "oauth2.0");
});

test("finds both spellings of a final long vowel anywhere in the query", () => {
	assert.equal(matched("サーバ証明書", "サーバー証明書"), "サーバ証明書");
	assert.equal(matched("サーバー証明書", "サーバ証明書"), "サーバー証明書");
	assert.equal(
		matched("ユーザ認証とサーバー", "ユーザー認証とサーバ"),
		"ユーザ認証とサーバー",
	);
	assert.equal(
		findTerm("サーバとサーバー", terms("サーバー"))?.exact,
		true,
		"the spelling in the query takes precedence",
	);
});

test("keeps short words and quoted phrases to one spelling", () => {
	assert.equal(matched("エラ呼吸", "エラー"), null);
	assert.equal(matched("サーバ証明書", '"サーバー証明書"'), null);
	assert.equal(matched("サーバ証明書", "「サーバー証明書」"), null);
	assert.equal(
		matched("サーバー証明書", "「サーバー証明書」"),
		"サーバー証明書",
	);
});

test("treats punctuation in a query as text", () => {
	assert.equal(matched("foo.bar(baz)", "foo.bar("), "foo.bar(");
	assert.equal(matched("fooxbar(baz)", "foo.bar("), null);
	assert.equal(matched("a[0]|b", "[0]|"), "[0]|");
	assert.equal(readTerms(" \u3000\n"), null);
	assert.equal(matched('say "', '"'), '"');
});

test("returns the original spelling of a match split across lines", () => {
	const text = "前の行\nサーバとの間で EAP パ ケットをやり取り\nします。";
	assert.deepEqual(passageAt(text, terms("パケット")), {
		before: "前の行サーバとの間で EAP ",
		match: "パ ケット",
		after: "をやり取りします。",
	});
	assert.deepEqual(passageAt("日本\n語 text\nnext", terms("日本語 TEXT")), {
		before: "",
		match: "日本語 text",
		after: " next",
	});
});

test("limits the passage around a match without splitting characters", () => {
	const family = "👨\u200d👩\u200d👧";
	const { before, match, after } = passageAt(
		`${family.repeat(50)}鍵${family.repeat(90)}`,
		terms("鍵"),
	);
	assert.equal(before, `…${family.repeat(32)}`);
	assert.equal(match, "鍵");
	assert.equal(after, `${family.repeat(68)}…`);
});
