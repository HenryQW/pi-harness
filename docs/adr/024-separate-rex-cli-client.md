# 024. Separate Rex CLI Client

- **Status:** accepted
- **Date:** 2026-12-07

## Context

Pi packages that run in Herdr can also run in Rex. The Rex CLI shares no command, socket, or readiness model with Herdr: Rex has no request socket, worktree workspaces, or shell-prompt probe, and it starts a command directly in a new block.

## Decision

Use `@henryqw/pi-rex` as the shared Rex CLI boundary, beside `@henryqw/pi-herdr` (see [ADR 002](002-shared-herdr-cli-client.md)). Do not add Rex support to `@henryqw/pi-herdr`, and do not merge both clients into one package.

`@henryqw/pi-rex` also owns the choice between Herdr mode and Rex mode: `detectMultiplexer`, `resolveMultiplexer`, and the `multiplexer` setting (`auto`, `herdr`, or `rex`). In `auto`, the innermost multiplexer wins. Consumers read the mode once and keep their own workflows.

## Consequences

- A package that supports both multiplexers depends on both clients.
- A package that needs only Rex does not load Herdr code.
- `@henryqw/pi-herdr-tools` is renamed `@henryqw/pi-mux-tools`, because it is no longer Herdr only. Its config folder, task IDs, Herdr metadata source, and session entry types keep the `pi-herdr-tools` storage key, so existing settings and records need no migration. Rex mode covers only features that need no Herdr worktree workspaces, main-tab tokens, or socket identity.
