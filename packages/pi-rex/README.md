# `@henryqw/pi-rex`

Call the [Rex](https://www.superlogical.com/rex) command-line interface (CLI) from Node through one shared package, and choose between Herdr mode and Rex mode. Extension authors share process handling and mode selection without copying the list of Rex commands. Pi users usually install an extension that uses it, such as [`@henryqw/pi-herdr-tools`](https://pi.henry.wang/extensions/pi-herdr-tools) or [`@henryqw/pi-pr`](https://pi.henry.wang/extensions/pi-pr).

## Install

```bash
npm install @henryqw/pi-rex
```

The client runs `$REX_BIN_DIR/rex`, which Rex sets in each pane, and otherwise `rex` on `PATH`. It requires Rex 1.0 or later. Run `rex whoami` to verify the server.

## Use

```ts
import { createRexClient, currentRexBlock, inspectRexBlock, resolveMultiplexer } from "@henryqw/pi-rex";

if (resolveMultiplexer().mode === "rex") {
	const rex = createRexClient(pi.exec.bind(pi));
	const { sessionId } = await inspectRexBlock(rex, currentRexBlock()!, { cwd: ctx.cwd });
}
```

## Mode

`detectMultiplexer(env, setting)` returns `herdr`, `rex`, or `undefined` outside both.

| Setting | Result |
| --- | --- |
| `auto` (default) | The innermost multiplexer. Herdr started in a Rex pane inherits `REX_BLOCK`, so Herdr's pane variables win. |
| `herdr` | Herdr mode when Herdr's pane variables are present. |
| `rex` | Rex mode when `REX_BLOCK` is present. |

`resolveMultiplexer()` reads the setting from `~/.pi/agent/config/pi-rex/config.json`:

```json
{ "multiplexer": "auto" }
```

An invalid file falls back to `auto` and returns its problems in `issues`.

## API

Every helper that targets a block, window, or session passes `-s SESSION`. Rex resolves even a full ID only in the caller's session unless the command names another session.

| Surface | Type | Purpose |
| --- | --- | --- |
| `createRexClient` | function | Returns `exec`, `run` (requires exit 0, returns stdout), and `json` (parses one JSON object). |
| `rexCommandFailure`, `isRexNotFound` | function | Format a failed command; detect a missing target (exit 3). |
| `detectMultiplexer`, `resolveMultiplexer` | function | Choose Herdr mode or Rex mode; see Mode. |
| `currentRexBlock` | function | Reads the pane block ID from `REX_BLOCK`. |
| `inspectRexBlock`, `inspectRexSession` | function | Return the block's session and window, or the session label and windows. |
| `rexSplit`, `rexNewWindow` | function | Start a command in a new split or a new window. Rex starts it directly, so no shell-prompt probe is needed. |
| `rexWait` | function | Returns `exited` with the child's exit code, `timeout`, or `gone` for a block that closed first. |
| `rexCapture`, `rexSend` | function | Read a block's text, or type text into it. |
| `renameRexSession`, `renameRexWindow`, `renameRexBlock` | function | Set a label. |
| `closeRexBlock`, `focusRexBlock` | function | Close a block (false when it was already gone), or focus it. |

Pi 1.8.0 reports its own program status to Rex (OSC 7501), including dialogs that wait for input, so this package writes no status sequences.
