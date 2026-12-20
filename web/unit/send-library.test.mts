import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "pageium-send-"));
after(() => rmSync(root, { recursive: true, force: true }));

function sendLibrary(failing: string) {
	const log = join(root, "log");
	writeFileSync(log, "");
	for (const name of ["npm", "cargo", "rsync", "ssh"])
		writeFileSync(
			join(root, name),
			`#!/bin/sh\nprintf '%s;' ${name} "$@" >> '${log}'\necho >> '${log}'\n[ ${name} != '${failing}' ]\n`,
			{ mode: 0o755 },
		);
	const { status } = spawnSync(
		"just",
		["send-library", "/mnt/My books", "apps@pi"],
		{
			cwd: fileURLToPath(new URL("../..", import.meta.url)),
			env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
		},
	);
	const commands = readFileSync(log, "utf8").trimEnd().split("\n");
	return { status, commands };
}

test("sends the prepared library without the reading positions", () => {
	const { status, commands } = sendLibrary("");
	assert.equal(status, 0);
	const [prepare, copy, restart] = commands.slice(-3);
	assert.match(prepare ?? "", /--books;\/mnt\/My books;.*--prepare;only;/);
	assert.deepEqual(
		copy?.split(";").filter((argument) => /^[^-].*\//.test(argument)),
		[
			".local/prepared/page-images.sqlite3",
			".local/prepared/book-text.sqlite3",
			".local/prepared/embedded-pages.sqlite3",
			".local/prepared/semantic",
			"apps@pi:.local/share/pageium/state/",
		],
	);
	assert.match(restart ?? "", /^ssh;apps@pi;.*restart;pageium\.service;/);
});

test("sends nothing after a failed preparation", () => {
	const { status, commands } = sendLibrary("cargo");
	assert.notEqual(status, 0);
	assert.ok(commands.every((command) => !/^(rsync|ssh);/.test(command)));
});
