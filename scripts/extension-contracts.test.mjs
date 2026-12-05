import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const manifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const packages = readdirSync(join(root, "extensions"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(root, "extensions", entry.name))
  .filter((dir) => readdirSync(dir).includes("package.json"));

test("root Pi entry points match the extension manifests", () => {
  const declared = packages.flatMap((dir) => (manifest(dir).pi?.extensions ?? []).map((entry) => resolve(dir, entry)));
  const registered = manifest(root).pi.extensions.map((entry) => resolve(root, entry));
  assert.deepEqual(registered.sort(), declared.sort());
});

test("both dependency diagrams describe current runtime and peer dependencies", () => {
  const edges = packages.flatMap((dir) => {
    const pkg = manifest(dir);
    const dependencies = { ...pkg.dependencies, ...pkg.peerDependencies };
    return Object.keys(dependencies).filter((name) => name.startsWith("@henryqw/"))
      .map((name) => `${basename(dir)} ${name}`);
  }).sort();
  for (const format of ["svg", "html"]) {
    const diagram = readFileSync(join(root, "docs", `extension-dependencies.${format}`), "utf8");
    const rows = [...diagram.matchAll(/data-row="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(rows.sort(), packages.map((dir) => basename(dir)).sort(), format);
    const drawn = [...diagram.matchAll(/data-extension="([^"]+)" data-dependency="([^"]+)"/g)];
    assert.deepEqual(drawn.map(([, owner, dependency]) => `${owner} ${dependency}`).sort(), edges, format);
  }
});

test("registered tool schemas serialize to provider-compatible object roots", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "pi-tool-schemas-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  process.env.PI_CODING_AGENT_DIR = scratch;
  process.env.PI_CODING_AGENT = "true";
  process.title = "pi";
  for (const dir of packages) {
    const entries = manifest(dir).pi?.extensions;
    if (!entries?.length) continue;
    const sdk = dirname(findPackageJSON("@earendil-works/pi-coding-agent", pathToFileURL(join(dir, "package.json"))));
    const { discoverAndLoadExtensions } = await import(pathToFileURL(resolve(sdk, manifest(sdk).main)));
    const loaded = await discoverAndLoadExtensions(entries.map((entry) => resolve(dir, entry)), scratch, scratch);
    assert.deepEqual(loaded.errors, [], dir);
    assert.ok(loaded.extensions.length > 0, dir);
    for (const extension of loaded.extensions) {
      for (const { definition } of extension.tools.values()) {
        const schema = JSON.parse(JSON.stringify(definition.parameters));
        assert.equal(schema.type, "object", definition.name);
        assert.ok(schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties), definition.name);
        assert.ok(!Object.hasOwn(schema, "oneOf") && !Object.hasOwn(schema, "anyOf"), definition.name);
      }
    }
  }
});
