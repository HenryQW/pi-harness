# 021. One Herdr Workflow Extension

- **Status:** accepted
- **Note:** `@henryqw/pi-herdr` became `@henryqw/pi-mux`; see [ADR 024](024-one-multiplexer-client.md).
- **Date:** 2026-10-05

`@henryqw/pi-mux-tools` replaces `pi-herdr-btw`, `pi-herdr-clone`, and `pi-herdr-rename` with one package and one extension entry point. Clone, completion, side-thread, and title behavior stay in separate internal modules; this reduces installation and loaded-extension count without rewriting their safety boundaries. The shared `@henryqw/pi-herdr` CLI library remains separate for other consumers.

We accept losing native per-feature resource selection rather than introduce feature-toggle configuration or retain wrapper packages. Commands, task-model IDs, title session entries, BTW payload flags, config paths, and pending-delivery storage keep their existing identifiers so migration requires removing old installs, not rewriting user data. Old packages leave the active workspace and website catalog. Their final pre-merge source, documentation, and tests remain frozen under `deprecated/`, including the earlier standalone `pi-herdr-done`; archived READMEs point to the replacement. Archives are excluded from active extension loading, tests, and publishing. Registry deprecation follows publication of the replacement.
