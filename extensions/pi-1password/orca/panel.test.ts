import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cssVariables } from "./panel/tokens.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const html = readFileSync(join(root, "panel/index.html"), "utf8");
const hexColour = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/i;

test("no hex colour under orca/ outside tokens.mjs", () => {
	const files = readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((d) => d.isFile() && d.name !== "tokens.mjs" && !d.name.endsWith(".test.ts"))
		.map((d) => join(d.parentPath, d.name));
	assert.ok(files.some((f) => f.endsWith("index.html")));
	const hits = files.filter((f) => hexColour.test(readFileSync(f, "utf8"))).map((f) => relative(root, f));
	assert.deepEqual(hits, []);
	assert.doesNotMatch(html, /\b(?:rgba?|hsla?)\(/);
});

test("every CSS variable the panel uses is a token", () => {
	const defined = new Set(cssVariables().split(";").map((d) => d.slice(0, d.indexOf(":"))));
	const used = new Set([...html.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
	assert.ok(used.size > 0);
	assert.deepEqual([...used].filter((v) => !defined.has(v)), []);
});

test("every token pair meets its contrast minimum", () => {
	const run = spawnSync(process.execPath, [join(root, "panel/contrast.mjs")], { encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
});
