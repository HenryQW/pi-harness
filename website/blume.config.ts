import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { defineConfig } from "blume";
import { orama } from "blume/search";
import { custom, type ContentSource } from "blume/sources";
import { footer } from "@henryqw/theme/projects";
import { colors } from "@henryqw/theme/tokens";

import { catalog, extensions, repoRoot, supportLibraries } from "./extension-catalog.ts";
import { licenseBadgeUrl, npmBadgeUrl, versionBadgeUrl } from "./npm-badge.ts";
import { mermaid } from "./mermaid.ts";
import {
  inlineRelativeSvgImages,
  linkRelativeImagesToGitHub,
  linkRelativeMarkdownToGitHub,
} from "./repository-markdown.ts";

const docs = [
  {
    data: {
      seo: {
        description: "Repository notes, extension relationships, and development commands.",
      },
      title: "Repository overview",
    },
    editPath: "README.md",
    npm: null,
    path: join(repoRoot, "README.md"),
    ref: "index.md",
    slug: "overview",
  },
  ...catalog.map((item) => {
    const { description, directory, name, version } = item;
    const root = Object.hasOwn(item, "pi") ? "extensions" : "packages";
    return {
      data: { ai: { exclude: root !== "extensions" }, description, seo: { description }, title: name },
      editPath: `${root}/${directory}/README.md`,
      npm: { name, version },
      path: join(repoRoot, root, directory, "README.md"),
      ref: `${root}/${directory}/index.md`,
      slug: `${root}/${directory}`,
    };
  }),
];
const docsByRef = new Map(docs.map((doc) => [doc.ref, doc]));
const readDoc = async ({ editPath, npm, path }: (typeof docs)[number]) => {
  const text = linkRelativeImagesToGitHub(
    await inlineRelativeSvgImages(
      (await readFile(path, "utf8")).replace(/^# .+\n+/, ""),
      editPath,
      repoRoot
    ),
    editPath
  );
  if (editPath === "README.md") {
    return text.replace(/\]\(\.\/([^)]+)\)/g, (_, target: string) => {
      const route = target.replace(/\.md$/, "");
      return `](/${route})`;
    });
  }

  if (!npm) return text;
  const npmUrl = `https://www.npmjs.com/package/${npm.name}`;
  const badgeUrl = npmBadgeUrl(npm.name).replaceAll("&", "&amp;");
  const versionBadge = versionBadgeUrl(npm.version).replaceAll("&", "&amp;");
  const licenseUrl = `https://github.com/HenryQW/pi-harness/blob/main/${editPath.replace(/README\.md$/, "LICENSE")}`;
  const licenseBadge = licenseBadgeUrl(npm.name).replaceAll("&", "&amp;");
  const stats = `<div class="not-prose my-6 flex flex-wrap items-center gap-3"><a href="${npmUrl}" aria-label="View ${npm.name} version v${npm.version} on npm"><img alt="Version v${npm.version}" height="20" src="${versionBadge}" width="96"></a><div class="ml-auto flex flex-wrap items-center justify-end gap-3"><a href="${npmUrl}" aria-label="View ${npm.name} on npm"><img alt="Monthly npm downloads" height="20" src="${badgeUrl}" width="144"></a><a href="${licenseUrl}" aria-label="View the MIT license for ${npm.name}"><img alt="MIT license" height="20" src="${licenseBadge}" width="78"></a></div></div>`;
  const linkedText = linkRelativeMarkdownToGitHub(text, editPath);
  return `${stats}\n\n${linkedText}`;
};
const packageDocs: ContentSource = {
  name: "packages",
  staged: true,
  load: async () => ({
    diagnostics: [],
    entries: await Promise.all(
      docs.map(async ({ data, editPath, ref, slug, ...doc }) => {
        const text = await readDoc({ data, editPath, ref, slug, ...doc });
        const raw = `---\ntitle: ${JSON.stringify(data.title)}\nseo:\n  description: ${JSON.stringify(data.seo.description)}\n---\n\n${text}`;
        return {
          body: { format: "md" as const, text },
          data,
          editUrl: `https://github.com/HenryQW/pi-harness/edit/main/${editPath}`,
          raw,
          ref,
          slug,
        };
      })
    ),
  }),
  read: (ref) => {
    const doc = docsByRef.get(ref);
    if (!doc) throw new Error(`Unknown documentation ref: ${ref}`);
    return readDoc(doc);
  },
};

const site = "https://pi.henry.wang";

export default defineConfig({
  integrations: [mermaid()],
  title: "Henry Pi Harness",
  description: "Opinionated Pi extensions for memory, delegation, Git, model routing, and interaction.",
  feedback: false,
  footer: footer(site, "HenryQW/pi-harness", [{ label: "npm profile", href: "https://www.npmjs.com/~henryqw" }]),
  logo: { image: "/favicon.ico", text: "Henry Pi Harness" },
  content: {
    sources: [custom(packageDocs)],
  },
  deployment: {
    site,
  },
  github: {
    owner: "HenryQW",
    repo: "pi-harness",
    dir: "website",
  },
  navigation: {
    sidebar: [
      "/overview",
      {
        label: "Extensions",
        collapsed: false,
        items: extensions.map(({ directory }) => `/extensions/${directory}`),
      },
      {
        label: "Support libraries",
        collapsed: false,
        items: supportLibraries.map(({ directory }) => `/packages/${directory}`),
      },
    ],
  },
  redirects: [
    {
      from: "/extensions/pi-multi-codex",
      to: "https://github.com/HenryQW/pi-harness/blob/main/deprecated/pi-multi-codex/README.md",
    },
    {
      from: "/extensions/pi-herdr-tools",
      to: "/extensions/pi-mux-tools",
    },
    {
      from: "/extensions/pi-herdr-btw",
      to: "/extensions/pi-mux-tools",
    },
    {
      from: "/extensions/pi-herdr-clone",
      to: "/extensions/pi-mux-tools",
    },
    {
      from: "/extensions/pi-herdr-rename",
      to: "/extensions/pi-mux-tools",
    },
    {
      from: "/extensions/pi-herdr-done",
      to: "/extensions/pi-mux-tools",
    },
    {
      from: "/extensions/pi-open-in",
      to: "/extensions/pi-footer",
    },
    {
      from: "/extensions/pi-config-store",
      to: "/packages/pi-config-store",
    },
    {
      from: "/extensions/pi-herdr",
      to: "/packages/pi-mux",
    },
    {
      from: "/packages/pi-herdr",
      to: "/packages/pi-mux",
    },
    {
      from: "/deprecated",
      to: "https://github.com/HenryQW/pi-harness/tree/main/deprecated",
    },
    {
      from: "/docs/releasing",
      to: "https://github.com/HenryQW/pi-harness/blob/main/docs/releasing.md",
    },
  ],
  search: orama(),
  seo: {
    og: {
      description: "Built on Pi. Tuned by Henry.",
      logo: "/og-logo.svg",
      palette: {
        accent: colors.accent,
        background: colors.inverseBackground,
        border: colors.inverseBorder,
        foreground: colors.inverseForeground,
        muted: colors.inverseMuted,
      },
    },
  },
  agents: {
    agentReadability: true,
    llmsTxt: {
      enabled: true,
      openapi: false,
    },
  },
  ai: {
    openInChat: ["claude", "chatgpt", "cursor"],
  },
  theme: {
    accent: {
      dark: colors.accentSoft,
      light: colors.accent,
    },
    background: {
      dark: colors.inverseBackground,
      light: colors.background,
    },
    fonts: { body: "geist", display: "geist", mono: "geist-mono" },
    radius: "sm",
  },
});
