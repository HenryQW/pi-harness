import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { NativeTerminal } from "../src/native.ts";
import { listScript } from "../src/operations.ts";
import { type Presence, readSignals, type Signals } from "./presence.ts";
import { parseJob, parseResponse, type Status } from "./protocol.ts";
import activate, { callHubCli, FORGET_MS, NEXT_HOLD_MS, SEEN_MS } from "./worker.ts";

const identity = "01234567-89ab-cdef-0123-456789abcdef";
const self = "this-mac";
const remote = "second-mac";
const away: Presence = { console: "person", user: "person", locked: "yes", lid_closed: "no", hid_idle_s: "3", vnc_peers: "" };
const present: Presence = { ...away, locked: "no" };
const row = { id: "i1", title: "Login", category: "LOGIN", vault: { id: "v1", name: "Work" } };
const items = { operation: "items", vault: "Work" };
const hubConfig = { role: "hub", pollers: [remote] };

type Options = { terminal?: NativeTerminal; signals?: () => Promise<Signals>; name?: (() => string) | null; callHub?: Parameters<typeof activate>[4]; store?: Record<string, unknown> };

function host(t: TestContext, options: Options = {}) {
	const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
	const store = new Map<string, unknown>(Object.entries(options.store ?? {}));
	const posts: [string, unknown][] = [];
	const logs: string[] = [];
	const bars: unknown[] = [];
	const here: Signals = { ...present, identity };
	const read = t.mock.fn(options.signals ?? (async () => ({ ...here })));
	const orca = {
		panels: {
			handle(name: string, handler: (input: unknown, context: unknown) => Promise<unknown>) { handlers.set(name, handler); return { dispose() {} }; },
			post(event: string, payload: unknown) { posts.push([event, payload]); },
		},
		storage: {
			async get(key: string) { return store.get(key) ?? null; },
			async set(key: string, value: unknown) { store.set(key, value); },
		},
		log(message: string) { logs.push(message); },
		host: { async call(method: string, params: unknown) { assert.equal(method, "statusBar.update"); bars.push(params); return { ok: true }; } },
	} as unknown as Parameters<typeof activate>[0];
	activate(orca, options.terminal ?? new NativeTerminal(), read, options.name === null ? undefined : options.name ?? (() => self), options.callHub);
	const call = (name: string, input?: unknown, signal = new AbortController().signal) => handlers.get(name)!(input, { panel: { id: "p", surface: "panel", contributionId: "op-approval" }, signal });
	const status = () => call("status") as Promise<Status>;
	return { call, status, store, posts, logs, here, read, bars };
}

function fakeTerminal(t: TestContext, response: () => string) {
	const terminal = new NativeTerminal();
	const run = t.mock.method(terminal, "run", async () => response());
	return { terminal, run };
}

const flush = async () => {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function track<T>(promise: Promise<T>) {
	const state = { settled: false, promise };
	promise.then(() => { state.settled = true; }, () => { state.settled = true; });
	return state;
}

type Next = { job: { id: string; kind: string; request?: unknown } | null };
const next = (call: ReturnType<typeof host>["call"], signal?: AbortSignal) => call("approver.next", { mac: remote, presence: present }, signal) as Promise<Next>;

test("list answers carry metadata only and show the running request in status", async (t) => {
	let h!: ReturnType<typeof host>;
	let during: Status["pending"] = [];
	const terminal = new NativeTerminal();
	const run = t.mock.method(terminal, "run", async () => {
		during = (await h.status()).pending;
		return JSON.stringify({ result: [{ ...row, fields: [{ value: "test secret" }], urls: [{ href: "https://example.com/token" }] }] });
	});
	h = host(t, { terminal });
	const answer = await h.call("list", items);
	assert.deepEqual(answer, { approvalMac: self, rows: [row] });
	assert.doesNotMatch(JSON.stringify(answer), /test secret|example\.com/);
	assert.deepEqual(run.mock.calls[0].arguments.slice(0, 3), ["local", identity, listScript(items)]);
	assert.deepEqual(during, [{ mac: self, state: "running" }]);
	assert.deepEqual((await h.status()).pending, []);
	assert.ok(h.posts.length > 0 && h.posts.every(([event, payload]) => event === "state" && JSON.stringify(payload) === "{}"));
});

test("bad list and action input is refused before any process starts", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call, read } = host(t, { terminal });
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

test("select and approver.next accept only this Mac or a listed poller, and config refuses bad input", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call, store } = host(t);
	await assert.rejects(call("select", { mode: remote }), { code: "invalid_params" });
	await assert.rejects(next(call), { code: "invalid_params", message: `${remote} is not a poller of this hub. Add it to the hub config.` });
	await assert.rejects(call("select", { mode: "auto", extra: true }), { code: "invalid_params" });
	assert.equal(store.has("mode"), false);
	assert.deepEqual(await call("select", { mode: self }), { mode: self });

	assert.deepEqual(await call("config", null), { role: "hub", pollers: [] });
	await assert.rejects(call("config", { role: "hub", pollers: ["-x"] }), { code: "invalid_params" });
	await assert.rejects(call("config", { role: "hub", pollers: [remote, remote] }), { code: "invalid_params" });
	await assert.rejects(call("config", { role: "poller", hub: "-hub-mac" }), { code: "invalid_params" });
	await assert.rejects(call("config", { role: "poller", hub: "hub-mac", extra: true }), { code: "invalid_params" });
	await assert.rejects(call("config", { role: "hub", hub: "hub-mac" }), { code: "invalid_params" });
	assert.equal(store.has("config"), false);

	assert.deepEqual(await call("config", hubConfig), hubConfig);
	assert.deepEqual(await call("select", { mode: remote }), { mode: remote });
	await assert.rejects(call("select", { mode: "other-mac" }), { code: "invalid_params" });
	assert.equal(store.get("mode"), remote);
	await assert.rejects(call("approver.next", { mac: self, presence: present }), { code: "invalid_params", message: `${self} is this Mac. Serve it from another Mac.` });
});

test("status names this Mac and its presence without running op", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { status } = host(t, { terminal });
	assert.deepEqual(await status(), {
		self, config: { role: "hub", pollers: [] }, mode: "auto", here: present,
		auto: { mac: self, reason: `${self} is the only Mac in use.`, why: { [self]: "present" } },
		lastError: null, remotes: {}, pending: [], link: null,
	});
	assert.equal(run.mock.callCount(), 0);
});

test("auto fails at once on a locked Mac, keeps the error, and a later success clears it", async (t) => {
	let response = JSON.stringify({ result: [{ id: "v1", name: "Vault" }] });
	const { terminal, run } = fakeTerminal(t, () => response);
	let locked = true;
	const { call, status, here } = host(t, { terminal, signals: async () => ({ ...here, locked: locked ? "yes" : "no" }) });
	await assert.rejects(call("list", { operation: "vaults" }), { code: "conflict", message: "No Approval Mac was picked: No Mac is in use. Unlock a Mac, or choose one in the 1Password approval panel." });
	assert.equal(run.mock.callCount(), 0);
	const failed = await status();
	assert.equal(failed.lastError?.mac, null);
	assert.deepEqual(failed.auto, { mac: null, reason: "No Mac is in use.", why: { [self]: "locked" } });
	locked = false;
	await call("list", { operation: "vaults" });
	assert.equal((await status()).lastError, null);
	response = JSON.stringify({ error: "header" });
	await assert.rejects(call("actions", {}), { message: "Fix actions.json on the approval Mac (header)." });
	assert.equal((await status()).lastError?.mac, self);
	assert.equal(run.mock.callCount(), 2);
});

test("a queued request whose caller gave up never starts, and a lone request runs with its signal", async (t) => {
	let release!: () => void;
	const first = new Promise<void>((resolve) => { release = resolve; });
	const terminal = new NativeTerminal();
	const run = t.mock.method(terminal, "run", async () => { await first; return JSON.stringify({ completed: true }); });
	const { call } = host(t, { terminal });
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
	const passed = run.mock.calls[0].arguments[3] as AbortSignal;
	assert.equal(passed.aborted, false);
	alone.abort();
	assert.equal(passed.aborted, true);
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
	const { call } = host(t, { terminal });
	await Promise.all([1, 2, 3].map(() => call("list", { operation: "vaults" })));
	assert.equal(most, 1);
});

test("a failed lock read gives a fixed message and status still answers", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call, status } = host(t, { terminal, signals: async () => { throw new Error("Command failed: /bin/sh -c echo console=..."); }, store: { mode: self } });
	assert.equal((await status()).lastError, null);
	await assert.rejects(call("list", { operation: "vaults" }), { message: "This Mac's lock state could not be read." });
	const after = await status();
	assert.equal(after.lastError?.message, "This Mac's lock state could not be read.");
	assert.equal(after.here.locked, "yes");
	assert.deepEqual(after.auto, { mac: null, reason: "No Mac is in use.", why: { [self]: "lock state could not be read" } });
	assert.equal(run.mock.callCount(), 0);
});

test("a hub sends the request, never a script, and filters the second Mac's answer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call, status } = host(t, { terminal, store: { mode: remote, config: hubConfig } });
	const listing = call("list", items);
	const { job } = await next(call);
	assert.deepEqual(job, { id: job!.id, kind: "run", request: { tool: "list", input: items } });
	assert.deepEqual((await status()).pending, [{ mac: remote, state: "running" }]);
	const output = JSON.stringify({ result: [{ ...row, secret: "test secret" }] });
	await assert.rejects(call("approver.done", { id: job!.id, output, extra: true }), { code: "invalid_params" });
	await call("approver.done", { id: job!.id, output });
	assert.deepEqual(await listing, { approvalMac: remote, rows: [row] });
	await assert.rejects(call("approver.done", { id: job!.id, output }), { code: "invalid_params", message: "Unknown job." });
	assert.equal(run.mock.callCount(), 0);
});

test("a poller runs only the script prepare builds and answers a bad job with an error", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { terminal, run } = fakeTerminal(t, () => JSON.stringify({ result: [{ ...row, secret: "test secret" }] }));
	const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"];
	const queue: unknown[] = [
		new Error("hub-mac did not answer."),
		{ job: { id: ids[0], kind: "run", request: { tool: "list", input: items } } },
		{ job: { id: ids[1], kind: "run", request: { tool: "read", input: {} } } },
		{ job: { id: ids[2], kind: "run", request: { tool: "list", input: { operation: "read", reference: "op://v/i/f" } } } },
		{ job: { id: ids[3], kind: "presence" } },
		{ job: { id: ids[4], kind: "run", request: { tool: "action", input: { action: "--evil-value" } } } },
	];
	const calls: [string, string, unknown][] = [];
	const callHub = async (hub: string, name: string, data: unknown) => {
		calls.push([hub, name, data]);
		if (name !== "approver.next") return {};
		const answer = queue.shift();
		if (answer instanceof Error) throw answer;
		return answer ?? new Promise(() => {});
	};
	const { call, status, logs, here , bars } = host(t, { terminal, callHub, store: { config: { role: "poller", hub: "hub-mac" } } });
	await flush();
	const item = (text: string, tone: string) => ({ id: "link", visible: true, icon: "link", text, tone });
	assert.deepEqual(bars, [item("1Password linking", "warning"), item("1Password not linked", "warning")]);
	assert.deepEqual(logs, ["Serving hub-mac failed: hub-mac did not answer."]);
	const failed = (await status()).link;
	assert.deepEqual({ ...failed, at: typeof failed?.at }, { hub: "hub-mac", ok: false, at: "number", error: "hub-mac did not answer." });
	t.mock.timers.tick(4999);
	await flush();
	assert.equal(calls.length, 1);
	t.mock.timers.tick(1);
	await flush();
	const { identity: _, ...presence } = here;
	assert.deepEqual(calls[0], ["hub-mac", "approver.next", { mac: self, presence }]);
	assert.deepEqual(calls.filter(([, name]) => name === "approver.done").map(([, , data]) => data), [
		{ id: ids[0], output: JSON.stringify({ result: [row] }) },
		{ id: ids[1], error: "Unknown tool." },
		{ id: ids[2], error: "This route supports vault lists and item lists." },
		{ id: ids[3], presence },
		{ id: ids[4], error: "Send only an approved 1Password action name." },
	]);
	assert.equal(run.mock.callCount(), 1);
	assert.deepEqual(run.mock.calls[0].arguments.slice(0, 3), ["local", identity, listScript(items)]);
	assert.equal((await status()).link?.ok, true);
	assert.deepEqual(bars.at(-1), item("1Password linked", "success"));
	assert.deepEqual(await call("config", { role: "hub" }), { role: "hub", pollers: [] });
	assert.deepEqual(bars.at(-1), { id: "link", visible: false });
	assert.equal((await status()).link, null);
});

test("with no poller, a remote request fails at 5 s", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call } = host(t, { store: { mode: remote, config: hubConfig } });
	const listing = track(call("list", { operation: "vaults" }));
	await flush();
	t.mock.timers.tick(4999);
	await flush();
	assert.equal(listing.settled, false);
	t.mock.timers.tick(1);
	await flush();
	assert.equal(listing.settled, true);
	await assert.rejects(listing.promise, { code: "unavailable", message: `${remote} is not connected: its Orca or its op-approval plugin did not pick up the request in 5 s.` });
});

test("a taken job fails at 100 s, and a job queued behind a running one waits past 5 s", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call } = host(t, { store: { mode: remote, config: hubConfig } });
	const first = track(call("list", { operation: "vaults" }));
	const { job } = await next(call);
	t.mock.timers.tick(99_999);
	await flush();
	assert.equal(first.settled, false);
	t.mock.timers.tick(1);
	await flush();
	assert.equal(first.settled, true);
	await assert.rejects(first.promise, { code: "timeout", message: `${remote} gave no answer in 100 s.` });
	await assert.rejects(call("approver.done", { id: job!.id, output: "{}" }), { message: "Unknown job." });

	const second = track(call("list", { operation: "vaults" }));
	const third = track(call("list", { operation: "vaults" }));
	const taken = await next(call);
	t.mock.timers.tick(30_000);
	await flush();
	assert.equal(third.settled, false);
	await call("approver.done", { id: taken.job!.id, output: JSON.stringify({ result: [] }) });
	assert.deepEqual(await second.promise, { approvalMac: remote, rows: [] });
	const last = await next(call);
	await call("approver.done", { id: last.job!.id, output: JSON.stringify({ result: [] }) });
	assert.deepEqual(await third.promise, { approvalMac: remote, rows: [] });
});

test("an aborted request leaves the queue at once", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call, status } = host(t, { store: { mode: remote, config: hubConfig } });
	const caller = new AbortController();
	const listing = track(call("list", { operation: "vaults" }, caller.signal));
	await flush();
	caller.abort();
	await flush();
	assert.equal(listing.settled, true);
	await assert.rejects(listing.promise, { name: "AbortError" });
	assert.deepEqual((await status()).pending, []);
	const waiting = track(next(call));
	await flush();
	assert.equal(waiting.settled, false);
	t.mock.timers.tick(NEXT_HOLD_MS);
	assert.deepEqual(await waiting.promise, { job: null });
});

test("automatic asks a waiting poller for its presence and sends the run to it", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call, status, here } = host(t, { terminal, signals: async () => ({ ...here, locked: "yes" }), store: { config: hubConfig } });
	const waiting = next(call);
	await flush();
	const started = performance.now();
	const listing = call("list", { operation: "vaults" });
	const asked = await waiting;
	assert.deepEqual(asked, { job: { id: asked.job!.id, kind: "presence" } });
	await call("approver.done", { id: asked.job!.id, presence: present });
	const { job } = await next(call);
	const ms = performance.now() - started;
	console.log(`auto pick ms=${ms.toFixed(2)}`);
	assert.equal(job?.kind, "run");
	await call("approver.done", { id: job!.id, output: JSON.stringify({ result: [{ id: "v1", name: "Vault" }] }) });
	assert.deepEqual(await listing, { approvalMac: remote, rows: [{ id: "v1", name: "Vault" }] });
	assert.ok(ms < 2000, `auto pick took ${ms} ms`);
	assert.equal(run.mock.callCount(), 0);
	assert.deepEqual((await status()).auto.why, { [self]: "locked", [remote]: "present" });
});

test("a poller between two jobs still gets the second job, and the hub sees it as reachable", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call, status } = host(t, { store: { mode: remote, config: hubConfig } });
	const first = call("list", { operation: "vaults" });
	const taken = await next(call);
	await call("approver.done", { id: taken.job!.id, output: JSON.stringify({ result: [] }) });
	await first;
	const second = track(call("list", { operation: "vaults" }));
	await flush();
	t.mock.timers.tick(7000);
	await flush();
	assert.equal(second.settled, false);
	assert.equal((await status()).remotes[remote].reachable, true);
	const again = await next(call);
	assert.equal(again.job?.kind, "run");
	await call("approver.done", { id: again.job!.id, output: JSON.stringify({ result: [] }) });
	assert.deepEqual(await second.promise, { approvalMac: remote, rows: [] });
});

test("a request gets the hub's timeout at 105 s, before the relay limit", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call } = host(t, { store: { mode: remote, config: hubConfig } });
	const first = track(call("list", { operation: "vaults" }));
	const second = track(call("list", { operation: "vaults" }));
	const taken = await next(call);
	t.mock.timers.tick(99_000);
	await flush();
	await call("approver.done", { id: taken.job!.id, output: JSON.stringify({ result: [] }) });
	await first.promise;
	t.mock.timers.tick(5_999);
	await flush();
	assert.equal(second.settled, false);
	t.mock.timers.tick(1);
	await flush();
	assert.equal(second.settled, true);
	await assert.rejects(second.promise, { code: "timeout", message: `${remote} gave no answer in 105 s.` });
});

test("an abort reaches a job that the poller took, and a finished job is not cancelled", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call } = host(t, { store: { mode: remote, config: hubConfig } });
	const caller = new AbortController();
	const listing = track(call("list", { operation: "vaults" }, caller.signal));
	const taken = await next(call);
	const watch = track(call("approver.watch", { id: taken.job!.id }));
	await flush();
	assert.equal(watch.settled, false);
	caller.abort();
	assert.deepEqual(await watch.promise, { cancelled: true });
	await assert.rejects(listing.promise, { name: "AbortError" });
	await assert.rejects(call("approver.done", { id: taken.job!.id, output: "{}" }), { message: "Unknown job." });

	const done = call("list", { operation: "vaults" });
	const other = await next(call);
	const quiet = call("approver.watch", { id: other.job!.id });
	await call("approver.done", { id: other.job!.id, output: JSON.stringify({ result: [] }) });
	assert.deepEqual(await quiet, { cancelled: false });
	await done;
	await assert.rejects(call("approver.watch", { id: "x" }), { code: "invalid_params" });
});

test("a poller stops the local run when the hub cancels the job", async (t) => {
	const id = "11111111-1111-4111-8111-111111111111";
	const terminal = new NativeTerminal();
	let started!: () => void;
	const running = new Promise<void>((resolve) => { started = resolve; });
	const run = t.mock.method(terminal, "run", (_target: string, _identity: string, _script: string, signal?: AbortSignal) => {
		started();
		return new Promise<string>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
	});
	let sent = false;
	const done: unknown[] = [];
	const callHub = async (_hub: string, name: string, data: unknown) => {
		if (name === "approver.next") {
			if (sent) return new Promise(() => {});
			sent = true;
			return { job: { id, kind: "run", request: { tool: "action", input: { action: "check-service" } } } };
		}
		if (name === "approver.watch") return running.then(() => ({ cancelled: true }));
		done.push(data);
		return {};
	};
	host(t, { terminal, callHub, store: { config: { role: "poller", hub: "hub-mac" } } });
	await flush();
	assert.equal(run.mock.callCount(), 1);
	assert.deepEqual(done, [{ id, error: "The request was cancelled on the hub." }]);
});

test("a job waits for the poller of its own Mac, and a Mac not seen for 10 min is forgotten", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call, status } = host(t, { store: { mode: remote, config: { role: "hub", pollers: [remote, "third-mac"] } } });
	const listing = call("list", { operation: "vaults" });
	await flush();
	const gone = new AbortController();
	const wrong = call("approver.next", { mac: "third-mac", presence: present }, gone.signal);
	await flush();
	gone.abort();
	assert.deepEqual(await wrong, { job: null });
	const right = await next(call);
	await call("approver.done", { id: right.job!.id, output: JSON.stringify({ result: [] }) });
	await listing;
	assert.deepEqual(Object.keys((await status()).remotes).sort(), [remote, "third-mac"]);
	t.mock.timers.tick(FORGET_MS + 1);
	assert.deepEqual((await status()).remotes, {});
});

test("in automatic, a failed lock read counts as locked", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => JSON.stringify({ result: [] }));
	const { call, status } = host(t, { terminal, signals: async () => { throw new Error("no ioreg"); } });
	await assert.rejects(call("list", { operation: "vaults" }), { code: "conflict" });
	assert.deepEqual((await status()).auto.why, { [self]: "lock state could not be read" });
	assert.equal(run.mock.callCount(), 0);
});

test("approver.done refuses a job that no poller took", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const id = "66666666-6666-4666-8666-666666666666";
	t.mock.method(crypto, "randomUUID", () => id);
	const { call } = host(t, { store: { mode: remote, config: hubConfig } });
	const listing = track(call("list", { operation: "vaults" }));
	await flush();
	await assert.rejects(call("approver.done", { id, output: JSON.stringify({ result: [] }) }), { code: "invalid_params", message: "Unknown job." });
	assert.equal(listing.settled, false);
	t.mock.timers.tick(5000);
	await assert.rejects(listing.promise, { code: "unavailable" });
});

test("a job from the hub with an extra key is refused", () => {
	const id = "11111111-1111-4111-8111-111111111111";
	assert.deepEqual(parseJob({ job: { id, kind: "presence" } }), { id, kind: "presence" });
	assert.throws(() => parseJob({ job: { id, kind: "presence", script: "x" } }), /invalid job/);
	assert.throws(() => parseJob({ job: null, extra: 1 }), /invalid job/);
	assert.throws(() => parseJob({ job: { id, kind: "run", request: { tool: "list", input: {}, script: "x" } } }), /invalid job/);
});

test("the hub call goes through the orca command and keeps the request data out of its errors", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "op-approval-hub-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const saved = process.env.ORCA_CLI_COMMAND;
	t.after(() => { if (saved === undefined) delete process.env.ORCA_CLI_COMMAND; else process.env.ORCA_CLI_COMMAND = saved; });
	process.env.ORCA_CLI_COMMAND = join(directory, "orca");
	const fake = (output: string, status: number) => writeFile(join(directory, "orca"),
		`#!/bin/sh\nprintf '%s\\n' "$@" > '${join(directory, "argv")}'\necho "$*" >&2\nprintf '%s\\n' '${output}'\nexit ${status}\n`, { mode: 0o700 });
	await fake('{"ok":true,"result":{"result":{"job":null}}}', 0);
	assert.deepEqual(await callHubCli("hub env", "approver.next", { mac: self }, 30_000), { job: null });
	assert.deepEqual((await readFile(join(directory, "argv"), "utf8")).trimEnd().split("\n"),
		["plugin", "dev", "request", "local.op-approval", "approver.next", "--data", `{"mac":"${self}"}`, "--timeout-ms", "30000", "--environment", "hub env", "--json"]);
	await fake('{"ok":false,"error":{"code":"invalid_params","message":"Unknown job."}}', 1);
	await assert.rejects(callHubCli("hub env", "approver.done", { id: "x", output: "test secret" }, 10_000), { message: "Unknown job." });
	await fake("", 1);
	await assert.rejects(callHubCli("hub env", "approver.done", { id: "x", output: "test secret" }, 10_000), (error: Error) => error.message === "hub env did not answer.");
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
	// A Screen Sharing session into this Mac would stop Automatic; this test is about the terminal only.
	const { call } = host(t, { terminal, signals: async () => ({ ...await readSignals(), vnc_peers: "" }) });
	await call("list", { operation: "vaults" });
	const started = performance.now();
	const answer = await call("list", { operation: "vaults" });
	const ms = Math.round(performance.now() - started);
	console.log(`second list ms=${ms}`);
	assert.deepEqual(answer, { approvalMac: self, rows: [{ id: "v1", name: "Vault" }] });
	assert.ok(ms < 1500, `second list took ${ms} ms`);
});

test("automatic keeps a busy poller's presence, so a second request does not prompt on an idle hub", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call, here } = host(t, { terminal, signals: async () => ({ ...here, hid_idle_s: "600" }), store: { config: hubConfig } });
	const waiting = next(call);
	await flush();
	const first = call("list", { operation: "vaults" });
	const asked = await waiting;
	await call("approver.done", { id: asked.job!.id, presence: { ...present, hid_idle_s: "1" } });
	const taken = await next(call);
	assert.equal(taken.job?.kind, "run");
	t.mock.timers.tick(51_000);
	const second = track(call("list", { operation: "vaults" }));
	await flush();
	assert.equal(second.settled, false);
	assert.equal(run.mock.callCount(), 0);
	await call("approver.done", { id: taken.job!.id, output: JSON.stringify({ result: [] }) });
	assert.deepEqual(await first, { approvalMac: remote, rows: [] });
	const queued = await next(call);
	assert.equal(queued.job?.kind, "run");
	await call("approver.done", { id: queued.job!.id, output: JSON.stringify({ result: [] }) });
	assert.deepEqual(await second.promise, { approvalMac: remote, rows: [] });
	assert.equal(run.mock.callCount(), 0);
});

test("a busy poller's idle time ages, so a Mac the person left is not picked", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call, here } = host(t, { terminal, signals: async () => ({ ...here, hid_idle_s: "70" }), store: { config: hubConfig } });
	const waiting = next(call);
	await flush();
	const first = call("list", { operation: "vaults" });
	const asked = await waiting;
	await call("approver.done", { id: asked.job!.id, presence: { ...present, hid_idle_s: "1" } });
	const taken = await next(call);
	assert.equal(taken.job?.kind, "run");
	t.mock.timers.tick(90_000);
	const second = track(call("list", { operation: "vaults" }));
	await flush();
	assert.equal(second.settled, true, "the second request queued on the poller");
	await assert.rejects(second.promise, { code: "conflict", message: /More than one Mac was used in the last 60 s/ });
	assert.equal(run.mock.callCount(), 0);
	await call("approver.done", { id: taken.job!.id, output: JSON.stringify({ result: [] }) });
	assert.deepEqual(await first, { approvalMac: remote, rows: [] });
});

test("a finished job does not reset the age of the poller's presence", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const { call, here } = host(t, { terminal, signals: async () => ({ ...here, hid_idle_s: "70" }), store: { config: hubConfig } });
	const waiting = next(call);
	await flush();
	const first = call("list", { operation: "vaults" });
	const asked = await waiting;
	await call("approver.done", { id: asked.job!.id, presence: { ...present, hid_idle_s: "1" } });
	const taken = await next(call);
	t.mock.timers.tick(90_000);
	await call("approver.done", { id: taken.job!.id, output: JSON.stringify({ result: [] }) });
	assert.deepEqual(await first, { approvalMac: remote, rows: [] });
	const second = track(call("list", { operation: "vaults" }));
	await flush();
	assert.equal(second.settled, true, "the second request queued on the poller");
	await assert.rejects(second.promise, { code: "conflict", message: /More than one Mac was used in the last 60 s/ });
	assert.equal(run.mock.callCount(), 0);
});

test("a poller idle time that is not a number is not aged into one", async (t) => {
	const { call, status, here } = host(t, { signals: async () => ({ ...here, hid_idle_s: "600" }), store: { config: hubConfig } });
	void call("approver.next", { mac: remote, presence: { ...present, hid_idle_s: "" } }).catch(() => {});
	await flush();
	assert.equal((await status()).auto.mac, null);
});

test("an idle poller not seen for SEEN_MS counts as unreachable", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { call, status } = host(t, { store: { config: hubConfig } });
	const waiting = next(call);
	await flush();
	assert.equal((await status()).auto.why[remote], "present");
	t.mock.timers.tick(NEXT_HOLD_MS);
	assert.deepEqual(await waiting, { job: null });
	t.mock.timers.tick(SEEN_MS);
	assert.equal((await status()).auto.why[remote], "unreachable");
});

test("a config saved in the old shape still loads, and a bad one gives a clear error", async (t) => {
	const old = host(t, { store: { config: { role: "hub" } } });
	assert.deepEqual(await old.call("select", { mode: self }), { mode: self });
	assert.deepEqual((await old.status()).config, { role: "hub", pollers: [] });
	const bad = host(t, { store: { config: { role: "hub", pollers: "second-mac" } } });
	await assert.rejects(bad.status(), { code: "conflict", message: "The saved op-approval config is not valid. Send a new one with the config request." });
	assert.deepEqual(await bad.call("config", hubConfig), hubConfig);
	assert.deepEqual((await bad.status()).config, hubConfig);
});

test("a refused Mac name fails only the calls that need it", async (t) => {
	const { terminal, run } = fakeTerminal(t, () => "{}");
	const reason = "This Mac has no valid LocalHostName. Set one in System Settings > General > Sharing.";
	const { call } = host(t, { terminal, name: () => { throw new Error(reason); } });
	await assert.rejects(call("list", { operation: "vaults" }), { message: reason });
	assert.deepEqual(await call("config", hubConfig), hubConfig);
	assert.equal(run.mock.callCount(), 0);
});

test("activate with the default name reader starts, and status gives the name or a clear error", async (t) => {
	const { status } = host(t, { name: null });
	const answer = await status().then((s) => s.self, (error: Error) => error.message);
	assert.match(answer, /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$|^This Mac has no valid LocalHostName\./);
});
