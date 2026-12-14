import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { userInfo } from "node:os";
import test, { type TestContext } from "node:test";
import { NativeTerminal } from "../src/native.ts";
import { parseResponse, parseSignals, type Signals } from "./protocol.ts";
import activate, { readSignals } from "./worker.ts";

const identity = "01234567-89ab-cdef-0123-456789abcdef";
const self = "this-mac";
const user = userInfo().username;

function host(t: TestContext, terminal = new NativeTerminal(), signals?: () => Promise<Signals>) {
	const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
	const store = new Map<string, unknown>();
	const posts: [string, unknown][] = [];
	const here: Signals = { console: user, locked: "no", lid_closed: "no", hid_idle_s: "3", identity };
	const read = t.mock.fn(signals ?? (async () => ({ ...here })));
	const orca = {
		panels: {
			handle(name: string, handler: (input: unknown, context: unknown) => Promise<unknown>) { handlers.set(name, handler); return { dispose() {} }; },
			post(event: string, payload: unknown) { posts.push([event, payload]); },
		},
		storage: {
			async get(key: string) { return store.get(key) ?? null; },
			async set(key: string, value: unknown) { store.set(key, value); },
		},
	} as unknown as Parameters<typeof activate>[0];
	activate(orca, terminal, read, self);
	const call = (name: string, input?: unknown, signal = new AbortController().signal) => handlers.get(name)!(input, { panel: { id: "p", surface: "panel", contributionId: "op-approval" }, signal });
	return { call, store, posts, here, read };
}

function fakeTerminal(t: TestContext, response: () => string) {
	const terminal = new NativeTerminal();
	const run = t.mock.method(terminal, "run", async () => response());
	return { terminal, run };
}

test("list answers carry metadata only and report the request to the panel", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => JSON.stringify({ result: [{
		id: "i1", title: "Login", category: "LOGIN", vault: { id: "v1", name: "Work" },
		fields: [{ value: "test secret" }], urls: [{ href: "https://example.com/token" }],
	}] }));
	const { call, posts } = host(t, terminal);
	const answer = await call("list", { operation: "items", vault: "Work" });
	assert.deepEqual(answer, { approvalMac: self, rows: [{ id: "i1", title: "Login", category: "LOGIN", vault: { id: "v1", name: "Work" } }] });
	assert.doesNotMatch(JSON.stringify(answer), /test secret|example\.com/);
	assert.deepEqual(run.mock.calls[0].arguments.slice(0, 2), ["local", identity]);
	assert.deepEqual(posts, [["pending", { mac: self }], ["pending", { mac: null }], ["state", {}]]);
});

test("bad list and action input is refused before any process starts", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call, read } = host(t, terminal);
	const refused = (name: string, input: unknown) => assert.rejects(call(name, input),
		(error: Error & { code?: string }) => error.code === "invalid_params" && !error.message.includes("--evil-value"));
	await refused("action", { action: "--evil-value" });
	await refused("action", { action: "check-service", url: "--evil-value" });
	await refused("action", undefined);
	await refused("actions", { reference: "--evil-value" });
	await refused("list", { operation: "read", reference: "--evil-value" });
	await refused("list", { operation: "vaults", vault: "--evil-value" });
	await refused("list", { operation: "items", account: " --evil-value" });
	assert.equal(read.mock.callCount(), 0);
	assert.equal(run.mock.callCount(), 0);
});

test("select accepts auto or this Mac and refuses any other mode unchanged", async (t) => {
	const { call, store } = host(t);
	await assert.rejects(call("select", { mode: "other-mac" }), { code: "invalid_params" });
	await assert.rejects(call("select", { mode: "auto", extra: true }), { code: "invalid_params" });
	assert.equal(store.has("mode"), false);
	assert.deepEqual(await call("select", { mode: self }), { mode: self });
	assert.equal(store.get("mode"), self);
	await assert.rejects(call("select", { mode: "other-mac" }), { code: "invalid_params" });
	assert.equal(store.get("mode"), self);
});

test("status names this Mac and its presence without running op", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call } = host(t, terminal);
	const status = await call("status") as Record<string, unknown>;
	assert.deepEqual(status, {
		self, mode: "auto", here: { console: user, locked: "no", lid_closed: "no", hid_idle_s: "3" },
		auto: { mac: self, why: { [self]: "present" } }, lastError: null, remotes: {}, pending: [],
	});
	assert.equal(run.mock.callCount(), 0);
});

test("auto fails at once on a locked Mac, keeps the error, and a later success clears it", async (t) => {
	let response = JSON.stringify({ result: [{ id: "v1", name: "Vault" }] });
	const { terminal, run } = fakeTerminal(t, () => response);
	let locked = true;
	const { call, store, here } = host(t, terminal, async () => ({ ...here, locked: locked ? "yes" : "no" }));
	await assert.rejects(call("list", { operation: "vaults" }), { code: "conflict" });
	assert.equal(run.mock.callCount(), 0);
	const failed = await call("status") as { lastError: { mac: null; message: string }; auto: { mac: null; why: object } };
	assert.equal(failed.lastError.mac, null);
	assert.match(failed.lastError.message, /No approval Mac/);
	assert.deepEqual(failed.auto, { mac: null, why: { [self]: "locked" } });
	locked = false;
	await call("list", { operation: "vaults" });
	assert.equal((await call("status") as { lastError: null }).lastError, null);
	response = JSON.stringify({ error: "header" });
	await assert.rejects(call("actions", {}), { message: "Fix actions.json on the approval Mac (header)." });
	assert.equal((await call("status") as { lastError: { mac: string } }).lastError.mac, self);
	store.set("mode", "other-mac");
	await assert.rejects(call("actions", null), { code: "conflict" });
	assert.equal(run.mock.callCount(), 2);
});

test("a queued request whose caller gave up never starts, and a lone request runs with its signal", async (t) => {
	let release!: () => void;
	const first = new Promise<void>((resolve) => { release = resolve; });
	const terminal = new NativeTerminal();
	const run = t.mock.method(terminal, "run", async () => { await first; return JSON.stringify({ completed: true }); });
	const { call } = host(t, terminal);
	const alone = new AbortController();
	const running = call("action", { action: "check-service" }, alone.signal);
	const caller = new AbortController();
	const queued = call("action", { action: "check-service" }, caller.signal);
	await new Promise((resolve) => setImmediate(resolve));
	caller.abort();
	release();
	assert.deepEqual(await running, { approvalMac: self, completed: true });
	await assert.rejects(queued);
	assert.equal(run.mock.callCount(), 1);
	assert.equal(run.mock.calls[0].arguments[3], alone.signal);
});

test("a missing or unknown lock value reads as locked", () => {
	assert.equal(parseSignals("console=someone\nlid_closed=no").locked, "yes");
	assert.equal(parseSignals("locked=maybe").locked, "yes");
	assert.equal(parseSignals("locked=no").locked, "no");
});

test("an answer with an extra key is refused", () => {
	assert.throws(() => parseResponse(JSON.stringify({ result: [], secret: "x" }), "result"), /invalid 1Password response/);
	assert.deepEqual(parseResponse(JSON.stringify({ result: [] }), "result"), []);
});

test("concurrent requests run one at a time in the terminal", async (t) => {
	let active = 0;
	let most = 0;
	const terminal = new NativeTerminal();
	t.mock.method(terminal, "run", async () => {
		most = Math.max(most, ++active);
		await new Promise((resolve) => setTimeout(resolve, 5));
		active--;
		return JSON.stringify({ result: [] });
	});
	const { call } = host(t, terminal);
	await Promise.all([1, 2, 3].map(() => call("list", { operation: "vaults" })));
	assert.equal(most, 1);
});

test("a failed lock read gives a fixed message and status still answers", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call } = host(t, terminal, async () => { throw new Error("Command failed: /bin/sh -c echo console=..."); });
	await assert.rejects(call("list", { operation: "vaults" }), { message: "This Mac's lock state could not be read." });
	const status = await call("status") as { lastError: { message: string }; here: { locked: string }; auto: { mac: null } };
	assert.equal(status.lastError.message, "This Mac's lock state could not be read.");
	assert.equal(status.here.locked, "yes");
	assert.equal(status.auto.mac, null);
	assert.equal(run.mock.callCount(), 0);
});

function unlockedConsoleLogin(): boolean {
	if (process.platform !== "darwin") return false;
	const consoleUid = childProcess.execFileSync("/usr/bin/stat", ["-f", "%u", "/dev/console"], { encoding: "utf8" }).trim();
	const locked = /CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(childProcess.execFileSync("/usr/sbin/ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8" }));
	return consoleUid === String(process.getuid?.()) && consoleUid !== "0" && !locked;
}

test("a second list reuses the warm local terminal", { skip: !unlockedConsoleLogin() && "No matching unlocked desktop login." }, async (t) => {
	const terminal = new NativeTerminal();
	t.after(() => terminal.close());
	const run = terminal.run.bind(terminal);
	terminal.run = (target, mac) => run(target, mac, `printf '%s' '{"result":[{"id":"v1","name":"Vault"}]}'`);
	const { call } = host(t, terminal, readSignals);
	await call("list", { operation: "vaults" });
	const started = performance.now();
	const answer = await call("list", { operation: "vaults" });
	const ms = Math.round(performance.now() - started);
	console.log(`second list ms=${ms}`);
	assert.deepEqual(answer, { approvalMac: self, rows: [{ id: "v1", name: "Vault" }] });
	assert.ok(ms < 1500, `second list took ${ms} ms`);
});
