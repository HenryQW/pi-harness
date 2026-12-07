import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { collectInstallablePackages, renderInstaller } from "./generate-installer.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const websiteDir = resolve(scriptDir, "..");
const repoRoot = resolve(websiteDir, "..");
const installerPath = join(websiteDir, "public", "install.sh");

function packageNamesFromInstaller(source) {
  const match = source.match(/# BEGIN GENERATED EXTENSIONS\nEXTENSIONS='\n([\s\S]*?)\n'\n# END GENERATED EXTENSIONS/);
  assert.ok(match, "install.sh has generated extension markers");
  return match[1].split("\n").filter(Boolean);
}

function writeExecutable(path, source) {
  writeFileSync(path, source, { mode: 0o755 });
}

function withInstaller(piSource, herdrSource, callback, {
  piLatest = "1.1.0",
  herdrLatest = "0.9.0",
  extensions,
  rexSource,
  rexInstallerSource,
  platform = "Linux",
} = {}) {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "pi-harness-installer-"));
  const binDirectory = join(temporaryDirectory, "bin");
  const logPath = join(temporaryDirectory, "commands.log");
  const fixtureInstallerPath = join(temporaryDirectory, "install.sh");

  try {
    mkdirSync(binDirectory);
    const installer = readFileSync(installerPath, "utf8");
    writeFileSync(
      fixtureInstallerPath,
      extensions ? renderInstaller(installer, extensions) : installer,
    );
    writeExecutable(join(binDirectory, "pi"), piSource);
    writeExecutable(join(binDirectory, "herdr"), herdrSource);
    if (rexSource) writeExecutable(join(binDirectory, "rex"), rexSource);
    if (rexInstallerSource) writeFileSync(join(temporaryDirectory, "rex-install.sh"), rexInstallerSource);
    writeExecutable(join(binDirectory, "uname"), `#!/bin/sh\nprintf '${platform}\\n'\n`);
    writeExecutable(join(binDirectory, "curl"), `#!/bin/sh
case "$*" in
  *https://pi.dev/api/installer/releases/latest*) printf '{"version":"${piLatest}"}\\n' ;;
  *https://herdr.dev/latest.json*) printf '{"version":"${herdrLatest}"}\\n' ;;
  *https://pkgs.superlogical.com/rex/install.sh*)
    while [ "$#" -gt 1 ] && [ "$1" != -o ]; do shift; done
    cp "$PI_HARNESS_TEST_DIR/rex-install.sh" "$2"
    ;;
  *) exit 1 ;;
esac
`);

    callback({
      commands: () => readFileSync(logPath, "utf8").trim().split("\n"),
      runInstaller: (...args) => spawnSync("sh", [fixtureInstallerPath, ...(args.length ? args : ["--all"])], {
        cwd: temporaryDirectory,
        detached: true,
        encoding: "utf8",
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("REX_") && !key.startsWith("HERDR_"))),
          HOME: temporaryDirectory,
          // Only system tools, so a Rex or Herdr installed on this machine cannot satisfy a test.
          PATH: `${binDirectory}:/usr/bin:/bin`,
          PI_HARNESS_TEST_DIR: temporaryDirectory,
          PI_HARNESS_TEST_LOG: logPath,
          TERM: "dumb",
        },
      }),
    });
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
}

function updatableTool(name, current, latest) {
  return `#!/bin/sh
printf '${name} %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"
state="$PI_HARNESS_TEST_DIR/${name}-version"
case "$1" in
  --version)
    version='${current}'
    if [ -f "$state" ]; then IFS= read -r version < "$state"; fi
    printf '${name} %s\\n' "$version"
    ;;
  update) printf '${latest}\\n' > "$state" ;;
esac
`;
}

function compatibleTool(name, version) {
  return `#!/bin/sh
printf '${name} %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"
printf '${name} ${version}\\n'
`;
}

function legacyPi({
  installFails = false,
  uninstallFails = false,
  removalPersists = false,
  packageSource = "npm:@henryqw/pi-auto-dag",
  packageScopes = ["User"],
  filtered = false,
} = {}) {
  return `#!/bin/sh
printf 'pi %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"
marker="$PI_HARNESS_TEST_DIR/pi-initialized"
source="$PI_HARNESS_TEST_DIR/legacy-source"
if [ ! -f "$marker" ]; then
  : > "$marker"
  for scope in ${packageScopes.join(" ")}; do : > "$source-$scope"; done
fi
case "$1" in
  --version) printf 'pi 1.1.0\\n' ;;
  install)
    ${installFails ? "[ \"$2\" != \"npm:@henryqw/pi-mux-tools\" ] || exit 1" : ":"}
    ;;
  list)
    for scope in ${packageScopes.join(" ")}; do
      [ ! -f "$source-$scope" ] || printf '%s packages:\\n  ${packageSource}${filtered ? " (filtered)" : ""}\\n    /tmp/legacy-package\\n' "$scope"
    done
    ;;
  uninstall)
    [ "$2" = '${packageSource}' ] || exit 1
    scope=User
    [ "\${3:-}" != --local ] || scope=Project
    ${uninstallFails ? "exit 1" : removalPersists ? ":" : "rm -f \"$source-$scope\""}
    ;;
esac
`;
}

const compatiblePi = compatibleTool("pi", "1.1.0");
const compatibleHerdr = compatibleTool("herdr", "0.9.0");
const baseHerdr = compatibleTool("herdr", "0.7.4");

test("installer package discovery ignores directories without manifests", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-harness-packages-"));

  try {
    mkdirSync(join(root, "extensions", "stale-package", "dist"), { recursive: true });
    mkdirSync(join(root, "extensions", "example"));
    writeFileSync(join(root, "extensions", "example", "package.json"), JSON.stringify({
      name: "@henryqw/example",
      pi: {},
    }));

    assert.deepEqual(collectInstallablePackages(root), ["@henryqw/example"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("installer stays synchronized with every public Pi package", () => {
  const source = readFileSync(installerPath, "utf8");
  const names = collectInstallablePackages(repoRoot);

  assert.deepEqual(packageNamesFromInstaller(source), names);
  assert.equal(renderInstaller(source, names), source);
  assert.ok(!names.includes("@henryqw/pi-config-store"));
  assert.ok(!names.includes("@henryqw/pi-mux"));
  assert.ok(!names.includes("@henryqw/pi-auto-dag"));
  assert.ok(!names.includes("@henryqw/pi-orchestrator"));
  assert.ok(names.includes("@henryqw/pi-subagent"));
  assert.ok(!names.includes("@henryqw/pi-cron"));
});

test("all mode accepts Herdr 0.7.4, installs every extension, and skips absent legacy cleanup", () => {
  const names = collectInstallablePackages(repoRoot);

  withInstaller(compatiblePi, baseHerdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller().status, 0);
    assert.deepEqual(commands(), [
      "pi --version",
      "herdr --version",
      ...names.flatMap((name) => [
        `pi install npm:${name}`,
        ...(["@henryqw/pi-footer", "@henryqw/pi-mux-tools"].includes(name) ? ["pi list"] : []),
      ]),
    ]);
  }, { herdrLatest: "0.7.4" });
});

test("rex mode checks Rex 1.0.0 and never runs Herdr", () => {
  withInstaller(compatiblePi, baseHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller("--all", "--rex");
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Pi \+ Rex \+ selected extensions/);
    assert.deepEqual(commands(), [
      "pi --version",
      "rex version",
      "pi install npm:@henryqw/pi-mux-tools",
      "pi list",
    ]);
  }, { extensions: ["@henryqw/pi-mux-tools"], rexSource: compatibleTool("rex", "1.0.0") });
});

test("rex mode rejects Rex below 1.0.0 before extension installation", () => {
  withInstaller(compatiblePi, baseHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller("--all", "--rex");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Rex 0\.9\.9 at .* is too old\. Rex 1\.0\.0\+ is required/);
    assert.deepEqual(commands(), ["pi --version", "rex version"]);
  }, { rexSource: compatibleTool("rex", "0.9.9") });
});

test("rex mode on macOS without Rex points to the app download and installs nothing", () => {
  withInstaller(compatiblePi, baseHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller("--all", "--rex");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Install the Rex app from https:\/\/www\.superlogical\.com\/rex\/download/);
    assert.deepEqual(commands(), ["pi --version"]);
  }, { platform: "Darwin" });
});

test("rex mode on Linux without Rex runs the Rex installer", () => {
  withInstaller(compatiblePi, baseHerdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller("--all", "--rex").status, 0);
    assert.deepEqual(commands(), [
      "pi --version",
      "rex-installer",
      "rex version",
      "pi install npm:@henryqw/pi-notes",
    ]);
  }, {
    extensions: ["@henryqw/pi-notes"],
    rexInstallerSource: `printf 'rex-installer\\n' >> "$PI_HARNESS_TEST_LOG"
printf '#!/bin/sh\\nprintf "rex %%s\\\\n" "$*" >> "$PI_HARNESS_TEST_LOG"\\nprintf "rex 1.0.1\\\\n"\\n' > "$PI_HARNESS_TEST_DIR/bin/rex"
chmod +x "$PI_HARNESS_TEST_DIR/bin/rex"
`,
  });
});

test("the installer refuses both multiplexer flags", () => {
  withInstaller(compatiblePi, baseHerdr, ({ runInstaller }) => {
    const result = runInstaller("--herdr", "--rex");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Choose one multiplexer: --herdr or --rex/);
  });
});

test("pi-mux-tools alone retains the Herdr 0.7.4 floor", () => {
  withInstaller(compatiblePi, baseHerdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller().status, 0);
    assert.deepEqual(commands(), [
      "pi --version",
      "herdr --version",
      "pi install npm:@henryqw/pi-mux-tools",
      "pi list",
    ]);
  }, {
    extensions: ["@henryqw/pi-mux-tools"],
    herdrLatest: "0.7.4",
  });
});

test("update flag approves available Pi and Herdr updates", () => {
  const names = collectInstallablePackages(repoRoot);
  const pi = updatableTool("pi", "1.0.0", "1.1.0");
  const herdr = updatableTool("herdr", "0.8.2", "0.9.0");

  withInstaller(pi, herdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller("--all", "--update").status, 0);
    assert.deepEqual(commands(), [
      "pi --version",
      "pi update --self",
      "pi --version",
      "herdr --version",
      "herdr update",
      "herdr --version",
      ...names.flatMap((name) => [
        `pi install npm:${name}`,
        ...(["@henryqw/pi-footer", "@henryqw/pi-mux-tools"].includes(name) ? ["pi list"] : []),
      ]),
    ]);
  }, { piLatest: "1.1.0", herdrLatest: "0.9.0" });
});

test("an approved update failure stops before extension installation", () => {
  const pi = `#!/bin/sh
printf 'pi %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"
case "$1" in
  --version) printf 'pi 1.0.0\\n' ;;
  update) exit 1 ;;
esac
`;

  withInstaller(pi, compatibleHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller("--all", "--update");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Pi update failed/);
    assert.deepEqual(commands(), ["pi --version", "pi update --self"]);
  }, { piLatest: "1.1.0" });
});

test("a broken existing Pi stops before extension installation", () => {
  withInstaller(`#!/bin/sh\nprintf 'pi %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"\nexit 1\n`, compatibleHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not start.*1\.1\.0\+/);
    assert.deepEqual(commands(), ["pi --version"]);
  });
});

test("an unrecognized existing Pi version stops before extension installation", () => {
  withInstaller(`#!/bin/sh\nprintf 'pi %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"\nprintf 'development build\\n'\n`, compatibleHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not report a recognized semantic version.*1\.1\.0\+/);
    assert.deepEqual(commands(), ["pi --version"]);
  });
});

test("an older existing Pi reports the required version floor", () => {
  withInstaller(`#!/bin/sh\nprintf 'pi %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"\nprintf 'pi 1.0.9\\n'\n`, compatibleHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Pi 1\.0\.9.*Pi 1\.1\.0\+ is required/);
    assert.deepEqual(commands(), ["pi --version"]);
  });
});

test("a broken existing Herdr reports the selected floor", () => {
  withInstaller(compatiblePi, `#!/bin/sh\nprintf 'herdr %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"\nexit 1\n`, ({ commands, runInstaller }) => {
    const result = runInstaller();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not start.*0\.7\.4\+/);
    assert.deepEqual(commands(), ["pi --version", "herdr --version"]);
  });
});

test("an unrecognized existing Herdr version reports the selected floor", () => {
  withInstaller(compatiblePi, `#!/bin/sh\nprintf 'herdr %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"\nprintf 'development build\\n'\n`, ({ commands, runInstaller }) => {
    const result = runInstaller();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not report a recognized semantic version.*0\.7\.4\+/);
    assert.deepEqual(commands(), ["pi --version", "herdr --version"]);
  });
});

test("folded packages are removed only after their selected replacement installs", () => {
  for (const [replacement, retired] of [
    ["@henryqw/pi-mux-tools", "npm:@henryqw/pi-herdr-tools"],
    ["@henryqw/pi-mux-tools", "npm:@henryqw/pi-herdr-btw"],
    ["@henryqw/pi-mux-tools", "npm:@henryqw/pi-herdr-clone"],
    ["@henryqw/pi-mux-tools", "npm:@henryqw/pi-herdr-rename"],
    ["@henryqw/pi-mux-tools", "npm:@henryqw/pi-herdr-done"],
    ["@henryqw/pi-footer", "npm:@henryqw/pi-open-in"],
  ]) {
    withInstaller(legacyPi({ packageSource: retired }), baseHerdr, ({ commands, runInstaller }) => {
      assert.equal(runInstaller().status, 0);
      assert.deepEqual(commands(), [
        "pi --version", "herdr --version", `pi install npm:${replacement}`,
        "pi list", `pi uninstall ${retired}`, "pi list",
      ]);
    }, { extensions: [replacement], herdrLatest: "0.7.4" });
  }
});

test("selecting footer does not remove the retired Herdr completion package", () => {
  withInstaller(legacyPi({ packageSource: "npm:@henryqw/pi-herdr-done" }), baseHerdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller().status, 0);
    assert.deepEqual(commands(), [
      "pi --version", "herdr --version", "pi install npm:@henryqw/pi-footer", "pi list",
    ]);
  }, { extensions: ["@henryqw/pi-footer"], herdrLatest: "0.7.4" });
});

test("a later install failure does not leave an earlier replacement's retired source installed", () => {
  withInstaller(legacyPi({ installFails: true, packageSource: "npm:@henryqw/pi-open-in" }), baseHerdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller().status, 1);
    assert.deepEqual(commands(), [
      "pi --version",
      "herdr --version",
      "pi install npm:@henryqw/pi-footer",
      "pi list",
      "pi uninstall npm:@henryqw/pi-open-in",
      "pi list",
      "pi install npm:@henryqw/pi-mux-tools",
    ]);
  }, { extensions: ["@henryqw/pi-footer", "@henryqw/pi-mux-tools"], herdrLatest: "0.7.4" });
});

test("a failed replacement install leaves its own retired sources untouched", () => {
  withInstaller(legacyPi({ installFails: true, packageSource: "npm:@henryqw/pi-herdr-btw" }), baseHerdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller().status, 1);
    assert.deepEqual(commands(), ["pi --version", "herdr --version", "pi install npm:@henryqw/pi-mux-tools"]);
  }, { extensions: ["@henryqw/pi-mux-tools"], herdrLatest: "0.7.4" });
});

test("pinned filtered sources are removed from both user and project scopes", () => {
  const packageSource = "npm:@henryqw/pi-open-in@1.0.0";
  withInstaller(legacyPi({ packageSource, filtered: true, packageScopes: ["User", "Project"] }), baseHerdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller().status, 0);
    assert.deepEqual(commands(), [
      "pi --version", "herdr --version", "pi install npm:@henryqw/pi-footer", "pi list",
      `pi uninstall ${packageSource}`, "pi list",
      `pi uninstall ${packageSource} --local`, "pi list",
    ]);
  }, { extensions: ["@henryqw/pi-footer"], herdrLatest: "0.7.4" });
});

test("legacy cleanup ignores package-name substrings", () => {
  const pi = `#!/bin/sh
printf 'pi %s\\n' "$*" >> "$PI_HARNESS_TEST_LOG"
case "$1" in
  --version) printf 'pi 1.1.0\\n' ;;
  list) printf 'User packages:\\n  npm:@henryqw/pi-herdr-btw-copy\\n    /tmp/pi-herdr-btw\\n' ;;
esac
`;
  withInstaller(pi, baseHerdr, ({ commands, runInstaller }) => {
    assert.equal(runInstaller().status, 0);
    assert.deepEqual(commands(), [
      "pi --version",
      "herdr --version",
      "pi install npm:@henryqw/pi-mux-tools",
      "pi list",
    ]);
  }, { extensions: ["@henryqw/pi-mux-tools"], herdrLatest: "0.7.4" });
});

test("a failed legacy uninstall aborts", () => {
  withInstaller(legacyPi({ uninstallFails: true, packageSource: "npm:@henryqw/pi-open-in" }), baseHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Could not remove retired Pi package source npm:@henryqw\/pi-open-in/);
    assert.deepEqual(commands(), [
      "pi --version",
      "herdr --version",
      "pi install npm:@henryqw/pi-footer",
      "pi list",
      "pi uninstall npm:@henryqw/pi-open-in",
    ]);
  }, { extensions: ["@henryqw/pi-footer"], herdrLatest: "0.7.4" });
});

test("failed proof of legacy removal aborts", () => {
  withInstaller(legacyPi({ removalPersists: true, packageSource: "npm:@henryqw/pi-open-in" }), baseHerdr, ({ commands, runInstaller }) => {
    const result = runInstaller();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /npm:@henryqw\/pi-open-in is still installed/);
    assert.deepEqual(commands(), [
      "pi --version",
      "herdr --version",
      "pi install npm:@henryqw/pi-footer",
      "pi list",
      "pi uninstall npm:@henryqw/pi-open-in",
      "pi list",
    ]);
  }, { extensions: ["@henryqw/pi-footer"], herdrLatest: "0.7.4" });
});
