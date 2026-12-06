import { join } from "node:path";
import { createConfigStore, field, parsers } from "@henryqw/pi-config-store";

export interface RexExecResult {
	code: number;
	stdout: string;
	stderr: string;
	killed?: boolean;
}

/** Mutable-array executor, compatible with a bound `pi.exec`. Args are copied by createRexClient. */
export type RexExecutor<Options> = (
	command: string,
	args: string[],
	options: Options,
) => Promise<RexExecResult>;

export interface RexClient<Options> {
	exec(args: readonly string[], options: Options): Promise<RexExecResult>;
	run(args: readonly string[], options: Options): Promise<string>;
	json(args: readonly string[], options: Options): Promise<Record<string, unknown>>;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The Rex CLI that belongs to the server of this pane: `$REX_BIN_DIR/rex`, else `rex` on PATH. */
export function rexCommand(env: Env = process.env): string {
	const dir = env.REX_BIN_DIR?.trim();
	return dir ? join(dir, "rex") : "rex";
}

export function createRexClient<Options>(execute: RexExecutor<Options>, env: Env = process.env): RexClient<Options> {
	const command = rexCommand(env);
	const exec = async (args: readonly string[], options: Options): Promise<RexExecResult> => {
		if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
			throw new TypeError("Rex command arguments must be an array of strings");
		}
		return await execute(command, [...args], options);
	};
	const run = async (args: readonly string[], options: Options): Promise<string> => {
		const result = await exec(args, options);
		if (result.code !== 0 || result.killed) throw new RexCommandError(args, result);
		return result.stdout;
	};
	return {
		exec,
		run,
		async json(args, options) {
			const stdout = await run(args, options);
			try {
				const value: unknown = JSON.parse(stdout);
				if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
				return value as Record<string, unknown>;
			} catch {
				throw new Error(`${rexCommandName(args)} returned invalid JSON`);
			}
		},
	};
}

const COMMAND_GROUPS = new Set(["block", "window", "session", "hosts", "client", "config"]);

/** `rex block inspect` for a command group, else `rex wait`: never an ID, label or flag value. */
function rexCommandName(args: readonly string[]): string {
	const [first, second] = args;
	return ["rex", first, ...(first && COMMAND_GROUPS.has(first) && second ? [second] : [])].filter(Boolean).join(" ");
}

/** A Rex command that exited non-zero or was killed. `result` holds its exit status. */
export class RexCommandError extends Error {
	constructor(readonly args: readonly string[], readonly result: RexExecResult) {
		super(rexCommandFailure(args, result));
	}
}

/**
 * True only when Rex answered and refused the command: a non-zero exit that was not killed.
 * A timeout, a kill or an unreadable reply does not prove that the command did not run.
 */
export function isRexRejection(error: unknown): boolean {
	return error instanceof RexCommandError && !error.result.killed;
}

export function rexCommandFailure(args: readonly string[], result: RexExecResult): string {
	const detail = result.stderr.trim().replace(/^Error:\s*/, "") || result.stdout.trim() || (result.killed ? "killed" : `exit ${result.code}`);
	return `${rexCommandName(args)} failed: ${detail}`;
}

/** Rex exits 3 when a block, window or session target does not exist. */
export function isRexNotFound(result: Pick<RexExecResult, "code" | "stderr">): boolean {
	return result.code === 3 && /not found/.test(result.stderr);
}

// ---------------------------------------------------------------------------
// Multiplexer mode

export const MULTIPLEXERS = ["herdr", "rex"] as const;
export type Multiplexer = (typeof MULTIPLEXERS)[number];
export const MULTIPLEXER_SETTINGS = ["auto", ...MULTIPLEXERS] as const;
export type MultiplexerSetting = (typeof MULTIPLEXER_SETTINGS)[number];

const present = (value: string | undefined) => Boolean(value?.trim());
const inHerdr = (env: Env) => env.HERDR_ENV === "1" || present(env.HERDR_PANE_ID);
const inRex = (env: Env) => present(env.REX_BLOCK);

/**
 * The multiplexer that Pi runs in, or undefined outside both. In `auto`, the innermost one wins:
 * Herdr started inside a Rex pane inherits `REX_BLOCK`, so Herdr's own pane variables take precedence.
 * A forced setting applies only when that multiplexer's pane variables are present.
 */
export function detectMultiplexer(env: Env = process.env, setting: MultiplexerSetting = "auto"): Multiplexer | undefined {
	if (setting === "herdr") return inHerdr(env) ? "herdr" : undefined;
	if (setting === "rex") return inRex(env) ? "rex" : undefined;
	if (inHerdr(env)) return "herdr";
	if (inRex(env)) return "rex";
	return undefined;
}

/** The shared setting file `<agentDir>/config/pi-mux/config.json`: `{ "multiplexer": "auto" | "herdr" | "rex" }`. */
export function createMultiplexerConfigStore(agentDir?: string) {
	return createConfigStore({
		extensionId: "pi-mux",
		agentDir,
		fields: { multiplexer: field(parsers.oneOf(MULTIPLEXER_SETTINGS), "auto" as MultiplexerSetting) },
	});
}

/** Detect the mode with the shared setting. An invalid setting file falls back to `auto` and is reported in `issues`. */
export function resolveMultiplexer(env: Env = process.env, agentDir?: string): { mode: Multiplexer | undefined; setting: MultiplexerSetting; issues: string[] } {
	const load = createMultiplexerConfigStore(agentDir).loadSync();
	const setting: MultiplexerSetting = load.status === "ok" ? load.value.multiplexer : "auto";
	return { mode: detectMultiplexer(env, setting), setting, issues: load.issues.map((issue) => `${issue.key || "file"}: ${issue.message}`) };
}

// ---------------------------------------------------------------------------
// Typed helpers over the CLI. Every target is scoped with its session, because Rex resolves even a
// full ID only inside the caller's session unless `-s SESSION` names another.

export interface RexBlockInfo {
	blockId: string;
	sessionId: string;
	windowId: string;
	label: string;
}

function str(value: unknown, what: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`Rex returned no ${what}`);
	return value;
}

function nonEmpty(value: unknown, what: string): string {
	if (typeof value !== "string" || !value.trim()) throw new TypeError(`${what} must be a non-empty string`);
	return value;
}

/** The pane block Pi runs in, from `REX_BLOCK`. */
export function currentRexBlock(env: Env = process.env): string | undefined {
	return env.REX_BLOCK?.trim() || undefined;
}

export async function inspectRexBlock<O>(client: Pick<RexClient<O>, "json">, block: string, options: O, session?: string): Promise<RexBlockInfo> {
	const value = await client.json(["block", "inspect", ...(session ? ["-s", session] : []), nonEmpty(block, "Rex block"), "--json"], options);
	const info = value.block as Record<string, unknown> | undefined;
	return {
		blockId: str(info?.block_id, "block_id"),
		sessionId: str(value.session_id, "session_id"),
		windowId: str(info?.window_id, "window_id"),
		label: typeof info?.label === "string" ? info.label : "",
	};
}

export interface RexWindowInfo {
	windowId: string;
	label: string;
	/** Every block in the window, floating layers included. */
	blockIds: string[];
}

export interface RexSessionInfo {
	sessionId: string;
	label: string;
	activeWindowId?: string;
	windows: RexWindowInfo[];
}

export async function inspectRexSession<O>(client: Pick<RexClient<O>, "json">, session: string, options: O): Promise<RexSessionInfo> {
	const value = await client.json(["session", "inspect", nonEmpty(session, "Rex session"), "--json"], options);
	const windows = Array.isArray(value.windows) ? value.windows : [];
	return {
		sessionId: str(value.session_id, "session_id"),
		label: typeof value.label === "string" ? value.label : "",
		activeWindowId: typeof value.active_window_id === "string" ? value.active_window_id : undefined,
		windows: windows.map((entry: unknown) => {
			const window = entry as Record<string, unknown>;
			const layers = Array.isArray(window?.layers) ? window.layers as Array<Record<string, unknown>> : [];
			const blockIds = layers.flatMap((layer) => Array.isArray(layer?.blocks) ? layer.blocks : [])
				.map((block: unknown) => (block as Record<string, unknown>)?.block_id)
				.filter((id): id is string => typeof id === "string" && id.length > 0);
			return { windowId: str(window?.window_id, "window_id"), label: typeof window?.label === "string" ? window.label : "", blockIds };
		}),
	};
}

export interface RexLaunch {
	/** Session that holds the anchor or receives the new window. */
	session: string;
	/** Command and its arguments; Rex starts it through the login shell's environment. */
	command: readonly string[];
	cwd?: string;
	label?: string;
	focus?: boolean;
	keepOpen?: boolean;
	env?: readonly string[];
}

export interface RexSplitLaunch extends RexLaunch {
	anchor: string;
	split?: "right" | "left" | "above" | "below";
	ratio?: number;
}

function launchFlags(input: RexLaunch): string[] {
	if (!Array.isArray(input.command) || !input.command.length || input.command.some((arg) => typeof arg !== "string")) {
		throw new TypeError("Rex launch command must be a non-empty array of strings");
	}
	return [
		"-s", nonEmpty(input.session, "Rex session"),
		...(input.cwd ? ["-c", input.cwd] : []),
		...(input.label ? ["--label", input.label] : []),
		`--focus=${input.focus ?? false}`,
		...(input.keepOpen ? ["--keep-open"] : []),
		...(input.env ?? []).flatMap((entry) => ["--env", entry]),
		"--json",
	];
}

function firstBlock(value: Record<string, unknown>, what: string): string {
	const ids = value.block_ids;
	return str(Array.isArray(ids) ? ids[0] : undefined, `${what} block_id`);
}

/** Split `anchor` and start a command in the new block. Rex starts the command directly; no shell prompt is involved. */
export async function rexSplit<O>(client: Pick<RexClient<O>, "json">, input: RexSplitLaunch, options: O): Promise<{ blockId: string }> {
	const value = await client.json([
		"split", "-b", nonEmpty(input.anchor, "Rex anchor block"),
		"--split", input.split ?? "right",
		...(input.ratio ? ["--ratio", String(input.ratio)] : []),
		...launchFlags(input), "--", ...input.command,
	], options);
	return { blockId: firstBlock(value, "rex split") };
}

/** Open a new window (tab) in `session` that runs a command. `label` names the block; `windowLabel` names the tab. */
export async function rexNewWindow<O>(
	client: Pick<RexClient<O>, "json" | "run">,
	input: RexLaunch & { windowLabel?: string },
	options: O,
): Promise<{ windowId: string; blockId: string }> {
	const value = await client.json(["run", ...launchFlags(input), "--", ...input.command], options);
	const windowId = str(value.window_id, "rex run window_id");
	const blockId = firstBlock(value, "rex run");
	if (input.windowLabel) await client.run(["window", "rename", "-s", input.session, windowId, input.windowLabel], options);
	return { windowId, blockId };
}

export type RexWaitResult =
	| { kind: "exited"; exitCode: number }
	| { kind: "timeout" }
	| { kind: "gone" };

/**
 * Wait for a terminal block's child to exit. `gone` means the block closed before the wait started
 * (Rex cannot report its status any more); `timeout` means `forSeconds` passed first.
 */
export async function rexWait<O>(
	client: Pick<RexClient<O>, "exec">,
	input: { session: string; block: string; forSeconds?: number },
	options: O,
): Promise<RexWaitResult> {
	const args = ["wait", "-s", nonEmpty(input.session, "Rex session"), nonEmpty(input.block, "Rex block"),
		...(input.forSeconds ? ["--for", `${input.forSeconds}s`] : []), "--json"];
	const result = await client.exec(args, options);
	if (result.killed) throw new Error(rexCommandFailure(args, result));
	if (result.stdout.trim()) {
		let payload: unknown;
		try {
			payload = JSON.parse(result.stdout);
		} catch {
			throw new Error("rex wait returned invalid JSON");
		}
		const code = (payload as { exit_code?: unknown })?.exit_code;
		if (typeof code === "number") return { kind: "exited", exitCode: code };
		return { kind: "exited", exitCode: result.code };
	}
	if (isRexNotFound(result)) return { kind: "gone" };
	if (result.code === 1 && /timed out/.test(result.stderr)) return { kind: "timeout" };
	throw new Error(rexCommandFailure(args, result));
}

/** Read a block's screen and scrollback as plain text, with soft wraps joined and trailing blanks removed. */
export async function rexCapture<O>(client: Pick<RexClient<O>, "run">, input: { session: string; block: string }, options: O): Promise<string> {
	return await client.run(["capture", "-s", nonEmpty(input.session, "Rex session"), "-b", nonEmpty(input.block, "Rex block"), "--trim", "--unwrap"], options);
}

/** Type text into a block, as if pasted. Add "\r" to submit a line. */
export async function rexSend<O>(client: Pick<RexClient<O>, "run">, input: { session: string; block: string; text: string }, options: O): Promise<void> {
	await client.run(["block", "send", "-s", nonEmpty(input.session, "Rex session"), "-b", nonEmpty(input.block, "Rex block"), input.text], options);
}

export async function renameRexSession<O>(client: Pick<RexClient<O>, "run">, session: string, label: string, options: O): Promise<void> {
	await client.run(["session", "rename", nonEmpty(session, "Rex session"), nonEmpty(label, "Rex session label")], options);
}

export async function renameRexWindow<O>(client: Pick<RexClient<O>, "run">, input: { session: string; window: string; label: string }, options: O): Promise<void> {
	await client.run(["window", "rename", "-s", nonEmpty(input.session, "Rex session"), nonEmpty(input.window, "Rex window"), nonEmpty(input.label, "Rex window label")], options);
}

export async function renameRexBlock<O>(client: Pick<RexClient<O>, "run">, input: { session: string; block: string; label: string }, options: O): Promise<void> {
	await client.run(["block", "rename", "-s", nonEmpty(input.session, "Rex session"), nonEmpty(input.block, "Rex block"), nonEmpty(input.label, "Rex block label")], options);
}

/** Close a block. Returns false when it was already gone. */
export async function closeRexBlock<O>(client: Pick<RexClient<O>, "exec">, input: { session: string; block: string }, options: O): Promise<boolean> {
	const args = ["block", "close", "-s", nonEmpty(input.session, "Rex session"), nonEmpty(input.block, "Rex block")];
	const result = await client.exec(args, options);
	if (result.code === 0 && !result.killed) return true;
	if (isRexNotFound(result)) return false;
	throw new Error(rexCommandFailure(args, result));
}

export async function focusRexBlock<O>(client: Pick<RexClient<O>, "run">, input: { session: string; block: string }, options: O): Promise<void> {
	await client.run(["block", "focus", "-s", nonEmpty(input.session, "Rex session"), nonEmpty(input.block, "Rex block")], options);
}
