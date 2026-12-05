# Run repository tests

Run affected tests during development. Fetch the comparison branch first. The default base is `origin/main`.

```sh
pnpm run test:affected
pnpm run test:affected origin/release
```

The command includes working-tree changes and untracked source files. It prints the selected packages or the reason for a full run. Declare test dependencies in the consuming workspace's `devDependencies` so selection includes that workspace.

Use `pnpm test` for a full local run. Use `pnpm run docs:validate` for website validation. The [selector tests](../../scripts/affected-workspaces.test.mjs) specify fallback cases. The [workflow](../../.github/workflows/ci.yml) defines the checks for pull requests and `main`.
