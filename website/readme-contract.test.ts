import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";

import { prose, splitSentences } from "./ste.ts";

// The catalog resolves its paths from the website working directory.
process.chdir(import.meta.dirname);
const { catalog, extensions, repoRoot } = await import("./extension-catalog.ts");

function headings(path: string): string[] {
  return fromMarkdown(readFileSync(path, "utf8")).children
    .filter((node) => node.type === "heading" && node.depth === 2)
    .map((node) => toString(node));
}

function introductionSentenceCount(markdown: string): number {
  let inIntroduction = false;
  let count = 0;
  for (const node of fromMarkdown(markdown).children) {
    if (node.type === "heading" && node.depth === 1) inIntroduction = true;
    if (inIntroduction && node.type === "heading" && node.depth === 2) break;
    if (!inIntroduction || node.type !== "paragraph") continue;
    const text = prose(node).text.trim();
    const sentences = splitSentences(text).filter((sentence) => /[\p{L}\p{N}\uFFFC]/u.test(sentence));
    // Attribution may follow the outcome; only its own sentence is exempt.
    count += sentences.length - (text.startsWith("Inspired by") ? 1 : 0);
  }
  return count;
}

test("README introduction counts prose sentences across paragraphs", () => {
  assert.equal(introductionSentenceCount([
    "Before the title.", "# Package", "First. Second!", "Third?", "Fourth.",
    "![Image.](./image.svg)", "Inspired by [another project](https://example.com). Read it.",
    "## Use", "Not part of the introduction.",
  ].join("\n\n")), 5);
  assert.equal(introductionSentenceCount('# Package\n\n"Read." Use `a.b. c.`.\n\n![Image](./image.svg)'), 2);
});

const canonical = headings(join(repoRoot, "extensions", "README-template.md"));

for (const { directory } of extensions) {
  test(`${directory} README introduction has at most three sentences`, () => {
    const count = introductionSentenceCount(readFileSync(join(repoRoot, "extensions", directory, "README.md"), "utf8"));
    assert.ok(count <= 3, `Introduction has ${count} sentences; maximum 3. Keep attribution in an "Inspired by" paragraph.`);
  });
  test(`${directory} README uses only canonical H2 headings in order`, () => {
    const actual = headings(join(repoRoot, "extensions", directory, "README.md"));
    assert.deepEqual(actual, canonical.filter((heading) => actual.includes(heading)),
      "Follow extensions/README-template.md; place package-specific topics under a canonical H2 using H3.");
  });
}

test("README images use resolvable paths and diagrams declare their intrinsic size", () => {
  const readmes = ["README.md", ...catalog.map(({ directory, ...entry }) =>
    `${Object.hasOwn(entry, "pi") ? "extensions" : "packages"}/${directory}/README.md`)];
  for (const readme of readmes) {
    const tree = fromMarkdown(readFileSync(join(repoRoot, readme), "utf8"));
    type Node = typeof tree | (typeof tree.children)[number];
    const images: Array<Extract<Node, { type: "image" | "imageReference" }>> = [];
    const definitions = new Map<string, string>();
    function collect(node: Node): void {
      if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      if (node.type === "image" || node.type === "imageReference") images.push(node);
      if ("children" in node) node.children.forEach(collect);
    }
    collect(tree);
    for (const node of images) {
      const url = node.type === "image" ? node.url : definitions.get(node.identifier);
      if (url && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) {
        const where = `${readme}:${node.position?.start.line} ${url}`;
        assert.match(url, /^\.\.?\//, where);
        const file = resolve(repoRoot, dirname(readme), decodeURIComponent(url.split(/[?#]/, 1)[0]));
        assert.ok(statSync(file).isFile(), where);
        if (file.endsWith(".svg")) {
          const tag = readFileSync(file, "utf8").match(/<svg\b[^>]*>/)?.[0];
          assert.ok(tag, where);
          const attrs = Object.fromEntries([...tag.matchAll(/\s([\w:-]+)\s*=\s*(["'])(.*?)\2/gs)].map(([, key, , value]) => [key, value]));
          const box = attrs.viewBox?.trim().split(/[\s,]+/).map(Number);
          assert.equal(box?.length, 4, where);
          assert.ok(box[2] > 0 && box[3] > 0, where);
          assert.deepEqual([Number(attrs.width), Number(attrs.height)], box.slice(2), where);
        }
      }
    }
  }
});
