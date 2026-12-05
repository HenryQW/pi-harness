import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { fromMarkdown } from "mdast-util-from-markdown";

export const inlineRelativeSvgImages = async (
  markdown: string,
  editPath: string,
  repoRoot: string
) => {
  const imagePattern = /!\[([^\]]*)\]\((\.{1,2}\/[^)\s]+\.svg)\)/g;
  const targets = [...new Set([...markdown.matchAll(imagePattern)].map(([, , target]) => target))];
  if (!targets.length) return markdown;

  const base = resolve(repoRoot, dirname(editPath));
  const images = new Map(
    await Promise.all(
      targets.map(async (target) => {
        const source = resolve(base, target);
        const sourceRelative = relative(repoRoot, source);
        if (
          sourceRelative === ".." ||
          sourceRelative.startsWith(`..${sep}`) ||
          isAbsolute(sourceRelative)
        ) {
          throw new Error(`SVG image must stay inside the repository: ${target}`);
        }
        return [
          target,
          `data:image/svg+xml;base64,${(await readFile(source)).toString("base64")}`,
        ];
      })
    )
  );

  return markdown.replace(imagePattern, (_, alt: string, target: string) => {
    const image = images.get(target);
    if (!image) throw new Error(`Missing inlined SVG image: ${target}`);
    return `![${alt}](${image})`;
  });
};

export const linkRelativeImagesToGitHub = (markdown: string, editPath: string) => {
  // Cloudflare Pages builds each pushed commit, so branch previews show that commit's images.
  const ref = process.env.CF_PAGES_COMMIT_SHA || "main";
  const readme = new URL(editPath, `https://raw.githubusercontent.com/HenryQW/pi-harness/${ref}/`);
  return markdown.replace(
    /!\[([^\]]*)\]\((\.\.?\/[^)\s]+)\)/g,
    (_, alt: string, target: string) => `![${alt}](${new URL(target, readme)})`
  );
};

export const linkRelativeMarkdownToGitHub = (markdown: string, editPath: string) => {
  const ref = process.env.CF_PAGES_COMMIT_SHA || "main";
  const base = new URL(editPath, `https://github.com/HenryQW/pi-harness/blob/${ref}/`);
  const chunks: string[] = [];
  let cursor = 0;
  const tree = fromMarkdown(markdown);
  function visit(node: typeof tree | (typeof tree.children)[number]): void {
    if (node.type === "link" && /^\.{1,2}\/.+\.md(?:#.*)?$/.test(node.url)) {
      const labelEnd = node.children.at(-1)?.position?.end.offset ?? (node.position!.start.offset! + 1);
      const prefix = /^\]\(\s*<?((?:\.{1,2}\/)+)/.exec(markdown.slice(labelEnd, node.position!.end.offset));
      if (prefix) {
        const end = labelEnd + prefix[0].length;
        chunks.push(markdown.slice(cursor, end - prefix[1].length), new URL(prefix[1], base).href);
        cursor = end;
      }
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  visit(tree);
  return chunks.join("") + markdown.slice(cursor);
};
