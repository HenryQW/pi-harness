import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  inlineRelativeSvgImages,
  linkRelativeImagesToGitHub,
  linkRelativeMarkdownToGitHub,
} from "./repository-markdown.ts";

test("inlines a README-local SVG using its target, not its alt text", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-harness-svg-"));
  try {
    const docs = join(root, "extensions", "example", "docs");
    await mkdir(docs, { recursive: true });
    await writeFile(join(docs, "architecture.svg"), "<svg/>");

    assert.equal(
      await inlineRelativeSvgImages(
        "![Package architecture](./docs/architecture.svg)",
        "extensions/example/README.md",
        root
      ),
      "![Package architecture](data:image/svg+xml;base64,PHN2Zy8+)"
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("links relative images to raw GitHub files at the built commit, or main", () => {
  const built = process.env.CF_PAGES_COMMIT_SHA;
  const link = () =>
    linkRelativeImagesToGitHub("![Architecture](./docs/architecture.svg)", "extensions/example/README.md");
  try {
    process.env.CF_PAGES_COMMIT_SHA = "abc123";
    assert.equal(
      link(),
      "![Architecture](https://raw.githubusercontent.com/HenryQW/pi-harness/abc123/extensions/example/docs/architecture.svg)"
    );
    delete process.env.CF_PAGES_COMMIT_SHA;
    assert.equal(
      link(),
      "![Architecture](https://raw.githubusercontent.com/HenryQW/pi-harness/main/extensions/example/docs/architecture.svg)"
    );
  } finally {
    if (built === undefined) delete process.env.CF_PAGES_COMMIT_SHA;
    else process.env.CF_PAGES_COMMIT_SHA = built;
  }
});

test("document links follow the preview commit and preserve Markdown source examples", (t) => {
  const original = process.env.CF_PAGES_COMMIT_SHA;
  t.after(() => {
    if (original === undefined) delete process.env.CF_PAGES_COMMIT_SHA;
    else process.env.CF_PAGES_COMMIT_SHA = original;
  });
  const target = "../guide.md#setup";
  const link = `[guide](${target})`;
  const examples = [
    "`" + link + "`", "    " + link, "> ~~~\n> " + link + "\n> ~~~",
    "```md\n" + link + "\n```", "[outside](https://example.org/guide.md)",
  ].join("\n\n");
  const markdown = `${examples}\n\n${link} and [also **here**](<${target}> 'title: ${link}')`;
  for (const ref of ["preview123", "main"]) {
    if (ref === "main") delete process.env.CF_PAGES_COMMIT_SHA;
    else process.env.CF_PAGES_COMMIT_SHA = ref;
    const url = `https://github.com/HenryQW/pi-harness/blob/${ref}/extensions/guide.md#setup`;
    assert.equal(linkRelativeMarkdownToGitHub(markdown, "extensions/pi-pr/README.md"),
      `${examples}\n\n[guide](${url}) and [also **here**](<${url}> 'title: ${link}')`);
  }
});
