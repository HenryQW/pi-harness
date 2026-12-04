# Pi Version Upgrade

Audit every published `@earendil-works/pi-*` release, including patches and versions already accepted by peer ranges. Pi patches can add features and breaking changes.

The last audited version is `1.8.0`. Set `BASE` to that version and `TARGET` to the release under review. Record both, the `origin/main` SHA, decisions, and validation status in `.context/progress.md`.

## 1. Inspect published artifacts

Unpack each relevant package at `TARGET`; add other owning packages to the loop when needed:

```bash
set -e
tmp="$(mktemp -d)"
for package in pi-coding-agent pi-agent-core pi-ai pi-tui; do
  mkdir "$tmp/$package"
  npm pack "@earendil-works/$package@$TARGET" --pack-destination "$tmp/$package"
  tar -xzf "$tmp/$package"/*.tgz -C "$tmp/$package"
done
```

Use `$tmp/<package>/package` only for APIs that package owns. `pi-coding-agent/package/CHANGELOG.md` holds the release notes. A release note is a lead, not proof: verify behavior against the target's published docs, examples, and types. Stop if the target is unpublished or its artifact lacks the claimed API.

## 2. Audit and implement

Read every changelog section in `(BASE, TARGET]`, including `Breaking Changes`. Compare each item with each extension's README and entry points. Search sources, tests, and the owning artifact for exact API, flag, setting, or event names. Include `packages/*` support libraries when an item affects them. Record one decision per item, in this priority order:

| Decision | Action |
| --- | --- |
| `remove` | Pi now provides the behavior. Delete our version in this release: [retire the extension](../releasing.md#retire-a-package), or delete the function or internal code and point the README to Pi's replacement. |
| `change` | Adapt to required changes, or improve performance with fewer hooks, scans, subprocesses, renders, or workarounds. |
| `none` | No extension is affected. |

Do not add runtime version checks. Choose peer ranges with [Pi peer ranges](../releasing.md#pi-peer-ranges).

Implement `remove` items first, then `change` items; record before and after measurements for performance changes in the PR.

### Audit the workbench skill

Also compare each item with [pi-extension-workbench](../../.agents/skills/pi-extension-workbench/SKILL.md) and its `references/`. Record a `change` decision when an item adds, renames, removes, or changes the contract of an event, API, doc, or example that the skill names, or adds a native API that the skill should prefer to custom code. Then check that each doc and example that the skill cites exists in the target artifact:

```bash
(
  cd .agents/skills/pi-extension-workbench
  rg -oN --no-filename '`[A-Za-z0-9_./-]+\.(ts|md)`' SKILL.md references | tr -d '`' | sort -u |
    while read -r path; do
      case "$path" in docs/* | examples/* | dist/*) ;; *) path="examples/extensions/$path" ;; esac
      test -e "$tmp/pi-coding-agent/package/$path" || echo "missing: $path"
    done
)
```

Replace or remove each missing citation. Set the `Last reviewed against Pi` comment in `SKILL.md` to `TARGET`, also when all skill decisions are `none`. Run `python3 .agents/skills/pi-extension-workbench/scripts/validate.py`.

## 3. Test the target

Before you release, test the final commit at the target. Each workspace resolves its own pinned Pi packages, so use a temporary workspace override. The trap restores the files also when a check fails:

```bash
(
  set -e
  trap 'git checkout -- pnpm-workspace.yaml pnpm-lock.yaml && pnpm install --frozen-lockfile' EXIT
  printf '\noverrides:\n' >> pnpm-workspace.yaml
  for package in pi-agent-core pi-ai pi-coding-agent pi-tui; do
    printf "  '@earendil-works/%s': %s\n" "$package" "$TARGET" >> pnpm-workspace.yaml
  done
  pnpm install && pnpm test && pnpm run typecheck
  PI_BIN="$PWD/extensions/pi-pr/node_modules/.bin/pi" node evals/run.ts --model <provider/id>
)
```

If pnpm rejects the target under `minimumReleaseAge`, add the target to `minimumReleaseAgeExclude` in the same temporary edit. Fix failures in a new commit and repeat the target test. Run live or interactive TUI tests only when the changed behavior needs them. The last command runs the skill evals with the target Pi before the trap restores the original install (see [evals/README.md](../../evals/README.md)). Report failing cases. Then release with [docs/releasing.md](../releasing.md).

After the audit, update the baseline version in this guide. Keep detailed findings and validation results in `.context/`.
