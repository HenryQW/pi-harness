# 024. One Multiplexer Client Package

- **Status:** accepted
- **Date:** 2026-12-07

## Context

Pi packages that run in Herdr can also run in Rex. The Rex CLI shares no command, socket, or readiness model with Herdr: Rex has no request socket, worktree workspaces, or shell-prompt probe, and it starts a command directly in a new block. Every package that supports Rex also uses Herdr, and both clients need the same mode choice.

## Decision

Merge `@henryqw/pi-herdr` and the Rex client into one library, `@henryqw/pi-mux`. It keeps one module per CLI (`herdr.ts`, `rex.ts`) behind one entry point, plus checkout admission and path locks. This replaces the single-CLI package rule of [ADR 002](002-shared-herdr-cli-client.md) for multiplexers.

`@henryqw/pi-mux` owns the choice between Herdr mode and Rex mode: `detectMultiplexer`, `resolveMultiplexer`, and the `multiplexer` setting (`auto`, `herdr`, or `rex`) in `config/pi-mux/config.json`. In `auto`, the innermost multiplexer wins. Consumers read the mode once and keep their own workflows.

Earlier on the same day, this ADR chose a separate `@henryqw/pi-rex` package. That package was never published; the merge replaced it before release.

The library and the `pi-mux-tools` extension stay separate packages, so a breaking command change in the extension does not force a major release of the library that `pi-pr` and `pi-subagent` depend on.

## Consequences

- A package that supports both multiplexers has one dependency. A package that needs only Rex also loads the Herdr module; both use only Node built-ins and `@henryqw/pi-config-store`.
- The checkout admission event channel keeps its literal `pi-herdr:checkout-admission`, so an installed older `pi-subagent` and the new code still exclude each other.
- `@henryqw/pi-herdr` is not published again. Its registry deprecation follows the first `@henryqw/pi-mux` release.
- `@henryqw/pi-herdr-tools` is renamed `@henryqw/pi-mux-tools`, because it is no longer Herdr only. Its config folder, task IDs, Herdr metadata source, and session entry types keep the `pi-herdr-tools` storage key, so existing settings and records need no migration. Rex mode covers only features that need no Herdr worktree workspaces, main-tab tokens, or socket identity.
