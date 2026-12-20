import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import { firstBookId, fixturePdf, withLibrary } from "./fixtures";

async function prepared(page: Page, url: string, books: number) {
	await expect
		.poll(async () => {
			const response = await page.request.get(
				`${url}/api/library/passages?q=text`,
			);
			return response.ok() ? (await response.json()).searched : 0;
		})
		.toBe(books);
}

test("opens a passage without moving the saved reading position", async ({
	page,
}) => {
	await withLibrary(
		["Atlas", "Notes"],
		async (url) => {
			const id = await firstBookId(page.request, url);
			const book = `${url}/api/books/${id}`;
			const saved = { page: 5, total: 40 };
			await page.request.put(`${book}/progress`, { data: saved });
			const progress = async () =>
				(await (await page.request.get(book)).json()).book.progress;
			await prepared(page, url, 2);

			await page.goto(url);
			const search = page.getByRole("searchbox", { name: "Search books" });
			await search.fill("reading sample 12");
			const passages = page.getByRole("region", { name: "In the books" });
			await expect(passages.getByRole("status")).toHaveText(
				"2 pages · 2 of 2 books searchable",
			);
			await expect(
				page.getByRole("heading", { name: "No matching titles" }),
			).toBeVisible();
			const atlas = passages.getByRole("link", { name: /^Atlas/ });
			await expect(atlas).toContainText("Page 12");
			await expect(atlas.locator("mark")).toHaveText("Reading sample 12");

			const position = page.locator(".page-position");
			const highlight = page.locator(".page-text mark");
			await atlas.press("Enter");
			await expect(position).toHaveText("Page 12 of 40");
			await expect(highlight).toHaveText("Reading sample 12");
			await page.goBack();
			await expect(search).toHaveValue("reading sample 12");
			await expect(atlas).toBeFocused();
			expect(await progress()).toEqual(saved);

			await atlas.click();
			await expect(highlight).toBeVisible();
			await page
				.getByRole("button", { name: "Reader controls" })
				.press("Enter");
			await page.getByRole("button", { name: "Return to page 5" }).click();
			await expect(position).toHaveText("Page 5 of 40");
			await page.goBack();

			await atlas.click();
			await expect(highlight).toBeVisible();
			await page.getByRole("main", { name: "PDF pages" }).press("PageDown");
			await expect(position).toHaveText("Page 13 of 40");
			await expect.poll(progress).toEqual({ page: 13, total: 40 });
		},
		fixturePdf({ pages: 40, pagePadding: 0 }),
	);
});

test("stays on the cited page when its text has no match", async ({ page }) => {
	await withLibrary(
		["Atlas"],
		async (url) => {
			const id = await firstBookId(page.request, url);
			const params = new URLSearchParams({
				book: id,
				folder: "",
				page: "3",
				find: "Reading sample 7",
			});
			await page.goto(`${url}/#${params}`);
			const position = page.locator(".page-position");
			await expect(page.getByText("1 of 1 match")).toBeVisible();
			await expect(position).toHaveText("Page 3 of 9");
			await page.getByRole("button", { name: "Next match" }).click();
			await expect(position).toHaveText("Page 7 of 9");
			await expect(page.locator(".page-text mark")).toHaveText(
				"Reading sample 7",
			);
		},
		fixturePdf({ pages: 9, pagePadding: 0 }),
	);
});

test("finds Japanese text in a copy-restricted book on a narrow screen", async ({
	page,
}) => {
	const pdf = await readFile(new URL("./copy-restricted.pdf", import.meta.url));
	await withLibrary(
		["Restricted"],
		async (url) => {
			await firstBookId(page.request, url);
			await prepared(page, url, 1);
			await page.setViewportSize({ width: 320, height: 700 });
			const queries: string[] = [];
			page.on("request", (request) => {
				const { pathname, searchParams } = new URL(request.url());
				if (pathname === "/api/library/passages")
					queries.push(searchParams.get("q") ?? "");
			});
			await page.goto(url);
			const search = page.getByRole("searchbox", { name: "Search books" });
			await search.evaluate((input: HTMLInputElement) => {
				const type = (value: string) => {
					input.value = value;
					input.dispatchEvent(new InputEvent("input", { isComposing: true }));
				};
				input.dispatchEvent(new CompositionEvent("compositionstart"));
				type("にほん");
				type("日本語");
				input.dispatchEvent(new CompositionEvent("compositionend"));
			});
			const passages = page.getByRole("region", { name: "In the books" });
			await expect(passages.locator("mark")).toHaveText(["日本語", "日本語"]);
			expect(queries).toEqual(["日本語"]);
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBe(320);
			await page.getByRole("button", { name: "2 pages in the books" }).click();
			await expect(
				passages.getByRole("heading", { name: "In the books" }),
			).toBeFocused();
			await passages.getByRole("link").first().click();
			await expect(page.locator(".page-position")).toHaveText("Page 1 of 3");
			await expect(page.locator(".page-text mark").first()).toBeVisible();
		},
		pdf,
	);
});

test("labels related pages and opens one without a text search", async ({
	page,
}) => {
	await withLibrary(
		["Atlas"],
		async (url) => {
			const book = await firstBookId(page.request, url);
			await page.route("**/api/library/passages?*", (route) =>
				route.fulfill({
					json: {
						hits: [7, 3].map((number) => ({
							book,
							title: "Atlas",
							folder: "",
							page: number,
							before: `Closest text on page ${number}`,
							match: "",
							after: "",
						})),
						related: true,
						searched: 1,
						books: 1,
						page: 1,
						pages: 1,
						total: 2,
					},
				}),
			);
			await page.goto(`${url}/#folder=&q=how+do+I+leave`);
			const related = page.getByRole("region", { name: "Related pages" });
			await expect(related.getByRole("status")).toHaveText(
				"No page has these words. 2 related pages · 1 of 1 books searchable",
			);
			await expect(related.getByRole("link")).toHaveText([
				/Page 7.*Closest text on page 7/,
				/Page 3.*Closest text on page 3/,
			]);
			await expect(related.locator("mark")).toHaveCount(0);
			await page.getByRole("button", { name: "2 related pages" }).click();
			await expect(
				related.getByRole("heading", { name: "Related pages" }),
			).toBeFocused();
			await related.getByRole("link").first().click();
			await expect(page.locator(".page-position")).toHaveText("Page 7 of 12");
			await expect(
				page.getByRole("searchbox", { name: "Find in book" }),
			).toBeHidden();

			await page.goBack();
			await page.unroute("**/api/library/passages?*");
			await page.route("**/api/library/passages?*", (route) => route.abort());
			await page.getByRole("searchbox", { name: "Search books" }).fill("text");
			await expect(
				page.getByRole("region", { name: "In the books" }).getByRole("status"),
			).toHaveText("The books could not be searched.");
		},
		fixturePdf({ pages: 12, pagePadding: 0 }),
	);
});

test("retries a failed search and lists further pages", async ({ page }) => {
	await withLibrary(
		["Atlas"],
		async (url) => {
			await firstBookId(page.request, url);
			await prepared(page, url, 1);
			await page.route("**/api/library/passages?*", (route) => route.abort(), {
				times: 1,
			});
			await page.goto(`${url}/#folder=&q=sample`);
			const passages = page.getByRole("region", { name: "In the books" });
			await expect(passages.getByRole("status")).toHaveText(
				"The books could not be searched.",
			);
			await passages.getByRole("button", { name: "Retry search" }).click();
			await expect(passages.getByRole("status")).toHaveText(
				"32 pages · 1 of 1 books searchable",
			);
			await expect(passages.getByRole("link")).toHaveCount(30);
			const more = passages.getByRole("button", { name: "Show more pages" });
			await more.click();
			await expect(passages.getByRole("link")).toHaveCount(32);
			await expect(passages.getByRole("link").nth(30)).toBeFocused();
			await expect(more).toBeHidden();
		},
		fixturePdf({ pages: 32, pagePadding: 0 }),
	);
});
