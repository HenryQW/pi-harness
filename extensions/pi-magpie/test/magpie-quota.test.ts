import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension, { details, footer, parseCards, sessionKey } from "../extensions/magpie.ts";

const now = Date.parse("2026-01-01T12:00:00Z");
const payload = [
	{ provider: "codex", name: "Codex", kind: "subscription", user: "one", readAt: "2026-01-01T11:59:00Z", windows: [
		{ name: "5h", remaining: 12, resetsAt: "2026-01-01T13:00:00Z" }, { name: "week", remaining: 42, resetsAt: "2026-01-01T11:00:00Z" },
		{ name: "images", text: true, display: "Unknown" }, { name: "wallet", balance: 5, unit: "USD" },
	] },
	{ provider: "codex", name: "Codex", kind: "subscription", user: "two", readAt: "2026-01-01T11:00:00Z", error: "secret-token", windows: [{ name: "week", remaining: 0 }] },
];
const servedOne = { id: 1, asked: "group/main", model: "codex/gpt", served: "gpt", tries: [], done: true, status: 200, started: 0, duration: 0, account: "one" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const claude = { provider: "claude", name: "Claude", kind: "subscription", user: "one", readAt: "2026-01-01T11:59:00Z", windows: [
	{ name: "7 days", remaining: 15 }, { name: "Usage credits", used: 100, remaining: 0, amount: 50.05, limit: 50, unit: "SGD" },
] };

// Each harness gets its own agent directory unless a test shares one to model a reload.
function harness(exec?: (...args: any[]) => any, agentDir = mkdtempSync(join(tmpdir(), "pi-magpie-"))) {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const events = new Map<string, Function>();
	let command!: (args: string, ctx: ExtensionContext) => Promise<void>;
	const statuses: (string | undefined)[] = [], models: (string | undefined)[] = [], notices: string[] = [];
	const ctx = { hasUI: true, model: { provider: "magpie", id: "auto/main", baseUrl: "http://127.0.0.1:3425/v1" }, sessionManager: { getSessionId: () => "pi-session" }, ui: { setStatus: (key: string, value?: string) => { assert.ok(key === "magpie-quota" || key === "magpie-model"); (key === "magpie-quota" ? statuses : models).push(value); }, notify: (value: string) => notices.push(value) } } as unknown as ExtensionContext;
	extension({ on: (name: string, handler: Function) => events.set(name, handler), registerCommand: (name: string, options: { handler: typeof command }) => { if (name === "magpie-quota") command = options.handler; }, exec: exec ?? (async () => ({ code: 0, stdout: JSON.stringify({ running: true, url: "http://127.0.0.1:3425" }) })) } as unknown as ExtensionAPI);
	return { events, command: (args: string) => command(args, ctx), ctx, statuses, models, notices, agentDir };
}
const route = { id: 123, asked: "auto/main", model: "codex/gpt", served: "gpt-v2", tries: [{ model: "other/model", fail: "secret" }, { model: "codex/gpt" }], done: true, status: 200 };

test("masks emails on quota displays while matching the full account", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const account = "person+quota@example.com";
	const cards = [{ ...payload[0], user: account, alias: "backup@example.net" }, { ...payload[0], user: "private@example.com", alias: "other" }];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: cards });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route });
		return Response.json({ total: 1, rows: [{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt", status: 200, providerAccount: account }] });
	});
	const h = harness(); h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick(); await tick();
	await h.command("");
	assert.match(h.statuses.at(-1)!, /codex \/ b\*\*\*@example\.net · 5h 12% remaining/);
	assert.ok(h.notices.some((notice) => notice.includes("Magpie codex / p***@example.com / subscription: 5h has 12% remaining.")));
	assert.match(h.notices.at(-1)!, /account p\*\*\*@example\.com/);
	assert.doesNotMatch(h.notices.join("\n") + h.statuses.join("\n"), /person\+quota@example\.com|private@example\.com|backup@example\.net/);
	const quoted = details(parseCards(JSON.stringify([{ ...payload[0], user: "", alias: '"first last"@example.org' }])), false, now);
	assert.match(quoted, /\*\*\*@example\.org/);
	assert.doesNotMatch(quoted, /first last/);
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("shows each quota window, resets, low and stale accounts without errors", () => {
	const cards = parseCards(JSON.stringify(payload));
	const line = footer(cards, false, now, "group/main", servedOne).quota;
	assert.match(line, /codex \/ one · 5h 12% remaining · resets ~1h/);
	assert.doesNotMatch(line, /week 0%/);
	assert.match(details(cards, false, now), /week: 42% remaining \(stale\)/);
	assert.match(details(cards, false, now), /images: Unknown/);
	assert.match(details(cards, false, now), /wallet: 5 USD balance/);
	assert.doesNotMatch(details(cards, false, now), /secret-token/);
	assert.throws(() => parseCards('{"provider":"codex"}'));
});

test("formats reset times in days, hours, and minutes", () => {
	for (const [offset, expected] of [[8487, "~5d 21h 27m"], [7759, "~5d 9h 19m"], [1440, "~1d"], [61, "~1h 1m"], [1 / 60, "~1m"], [0, "?"]] as const) {
		const card = { ...payload[0], windows: [{ name: "week", remaining: 20, resetsAt: new Date(now + offset * 60_000).toISOString() }] };
		assert.ok(footer(parseCards(JSON.stringify([card])), false, now, "group/main", servedOne).quota.includes(`week 20% remaining · resets ${expected}`));
	}
});

test("shows Claude extra usage separately from subscription quota", () => {
	const cards = parseCards(JSON.stringify([claude, { ...claude, provider: "other" }]));
	assert.match(details(cards, false, now), /Usage credits: 50\.05 \/ 50 SGD/);
	assert.match(footer(cards, false, now, "group/main", { ...servedOne, model: "claude/gpt" }).quota, /7 days 15% remaining/);
	const incomplete = parseCards(JSON.stringify([{ ...claude, windows: [{ name: "Usage credits", remaining: 0 }] }]));
	assert.match(details(incomplete, false, now), /Usage credits: unknown/);
	assert.match(footer(incomplete, false, now, "group/main", { ...servedOne, model: "claude/gpt" }).quota, /quota unavailable/);
});

test("groups newly low windows per card and tracks recovery separately", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let first = 15, second = 10;
	const card = () => [{ ...claude, windows: [
		{ name: "7 days", remaining: first }, { name: "5 hours", remaining: second }, claude.windows[1],
	] }];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: card() });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: null });
		return Response.json({ total: 0, rows: [] });
	});
	const h = harness(async (_: string, args: string[]) => ({ code: 0, stdout: JSON.stringify(args[0] === "status" ? { running: true, url: "http://127.0.0.1:3425" } : card()) }));
	h.events.get("session_start")!({}, h.ctx); await h.command("");
	const warnings = () => h.notices.filter((notice) => notice.includes("% remaining."));
	assert.deepEqual(warnings(), ["Magpie claude / one / subscription: 7 days has 15% remaining; 5 hours has 10% remaining."]);
	await h.command("refresh"); assert.equal(warnings().length, 1);
	first = 30; await h.command("refresh");
	first = 15; await h.command("refresh");
	assert.equal(warnings().at(-1), "Magpie claude / one / subscription: 7 days has 15% remaining.");
	assert.equal(warnings().length, 2);
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("shows only the confirmed group member's quota", () => {
	const cards = parseCards(JSON.stringify(payload));
	assert.deepEqual(footer(cards, false, now, "vps/group/gpt-6.2-sol", servedOne), {
		model: "gpt-6.2-sol group → codex/gpt",
		quota: "codex / one · 5h 12% remaining · resets ~1h",
	});
	const remoteRoute = { ...servedOne, model: "vps/group/gpt-6.2-sol", served: "gpt-6.2-sol", account: undefined };
	assert.deepEqual(footer(cards, false, now, "vps/group/gpt-6.2-sol", remoteRoute), {
		model: "gpt-6.2-sol group → vps/gpt-6.2-sol · account unavailable",
		quota: "Magpie: quota unavailable · low: codex / one 5h 12%",
	});
	assert.equal(footer(cards, false, now, "group/main", { ...servedOne, status: 500 }).quota, "Magpie: quota unavailable · low: codex / one 5h 12%");
});

test("does not associate an ambiguous account with a quota card", () => {
	const cards = parseCards(JSON.stringify([payload[0], { ...payload[0], name: "another" }]));
	const current = { id: 1, asked: "codex/gpt", model: "codex/gpt", served: "", tries: [], done: true, status: 200, started: 0, duration: 0, account: "one" };
	assert.match(footer(cards, false, now, "group/main", current).model, /account unavailable/);
	assert.equal(footer(cards, false, now, "group/main", current).quota, "Magpie: quota unavailable · low: codex / one 5h 12%");
	assert.deepEqual(footer([], true, now, "vps/group/gpt-6.2-sol"), { quota: "Magpie: quota unavailable", model: "gpt-6.2-sol group · route unavailable" });
});

test("reads the selected remote gateway and identifies its served account", async (t) => {
	const requests: { url: URL; authorization: string | null }[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		assert.equal(init?.redirect, "error");
		requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: { ...route, asked: "gpt-6.1-terra", model: "codex/gpt-6.1-terra", served: "gpt-6.1-terra", tries: [{ model: "codex/gpt-6.1-terra" }] } });
		return Response.json({ total: 1, rows: [{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt-6.1-terra", status: 200, providerAccount: "two" }] });
	});
	const h = harness();
	(h.ctx as any).model = { provider: "magpie", id: "gpt-6.1-terra", baseUrl: "https://gateway.example/v1" };
	(h.ctx as any).modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }) };
	h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick(); await tick();
	assert.equal(h.models.at(-1), "gpt-6.1-terra → codex/gpt-6.1-terra");
	await h.command("refresh");
	assert.ok(requests.filter(({ url }) => url.pathname.endsWith("quotas")).every(({ url }) => !url.search));
	assert.ok(requests.every(({ url, authorization }) => url.origin === "https://gateway.example" && authorization === "Bearer test-key"));
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("does not send credentials to a gateway that differs from the resolved auth address", async (t) => {
	let requests = 0;
	t.mock.method(globalThis, "fetch", async () => { requests++; return Response.json({}); });
	const h = harness();
	(h.ctx as any).model = { provider: "magpie", id: "gpt-6.1-terra", baseUrl: "https://gateway.example/v1" };
	(h.ctx as any).modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key", baseUrl: "https://other.example/v1" }) };
	h.events.get("session_start")!({}, h.ctx); await h.command("");
	assert.equal(requests, 0);
	assert.equal(h.statuses.at(-1), "Magpie: quota unavailable");
	assert.equal(h.models.at(-1), "gpt-6.1-terra · route unavailable");
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("refreshes the newly selected gateway after an earlier refresh is cancelled", async (t) => {
	let release!: (response: Response) => void;
	const origins: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input)); origins.push(url.origin);
		if (url.origin === "https://old.example") return new Promise<Response>((resolve) => { release = resolve; });
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route });
		return Response.json({ total: 1, rows: [{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt", status: 200, providerAccount: "two" }] });
	});
	const h = harness();
	(h.ctx as any).modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }) };
	(h.ctx as any).model = { provider: "magpie", id: "auto/main", baseUrl: "https://old.example/v1" };
	h.events.get("session_start")!({}, h.ctx); await tick();
	(h.ctx as any).model = { provider: "magpie", id: "auto/main", baseUrl: "https://new.example/v1" };
	h.events.get("model_select")!({ model: h.ctx.model }, h.ctx);
	release(Response.json({ data: payload })); await tick(); await tick(); await tick();
	assert.ok(origins.includes("https://new.example"));
	assert.equal(h.models.at(-1), "auto/main → codex/gpt-v2 fallback(1)");
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("correlates fallback and served account across usage pages", async (t) => {
	const urls: URL[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input)); urls.push(url);
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route });
		if (url.searchParams.get("offset") === "0") return Response.json({ total: 101, rows: Array.from({ length: 100 }, () => ({ route_id: 123, session: "other", provider: "codex", model: "gpt", status: 200, providerAccount: "wrong" })) });
		return Response.json({ total: 101, rows: [{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt", status: 200, providerAccount: "two" }] });
	});
	const h = harness(); h.events.get("session_start")!({}, h.ctx);
	await h.command(""); await tick(); await tick();
	const text = h.statuses.at(-1)!;
	assert.equal(h.models.at(-1), "auto/main → codex/gpt-v2 fallback(1)");
	assert.match(text, /codex \/ two · quota unavailable · stale/);
	assert.doesNotMatch(text, /one/);
	await h.command("");
	assert.match(h.notices.at(-1)!, /auto\/main → codex\/gpt \(served gpt-v2\).*tried other\/model → codex\/gpt.*account two/);
	assert.doesNotMatch(text, /secret|wrong/);
	assert.equal(urls.filter((url) => url.pathname.endsWith("requests")).length, 2);
	// Scheduled reads ask for a current report; the kept report can be empty and never advances.
	assert.ok(urls.filter((url) => url.pathname.endsWith("quotas")).every((url) => !url.search));
	assert.equal(urls.find((url) => url.pathname.endsWith("requests"))?.searchParams.get("route"), "123");
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("does not attribute unrelated, unavailable, or failed usage to a session", async (t) => {
	let usage: object | Response = { total: 2, rows: [
		{ route_id: 123, session: "another", provider: "codex", model: "gpt", status: 200, providerAccount: "wrong" },
		{ route_id: 123, session: sessionKey("pi-session"), provider: "other", model: "gpt", status: 200, providerAccount: "wrong" },
	] };
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route });
		return usage instanceof Response ? usage : Response.json(usage);
	});
	const h = harness(); h.events.get("session_start")!({}, h.ctx);
	await h.command(""); await tick(); await tick();
	assert.match(h.models.at(-1)!, /gpt-v2.*account unavailable/);
	usage = new Response("denied", { status: 403 });
	h.events.get("turn_end")!({}, h.ctx); await tick(); await tick();
	assert.match(h.models.at(-1)!, /gpt-v2.*account unavailable/);
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("scopes headers and clears old routes on model switch and shutdown", async (t) => {
	let resolveRoute!: (response: Response) => void;
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) return new Promise<Response>((resolve) => { resolveRoute = resolve; });
		return Response.json({ total: 0, rows: [] });
	});
	const h = harness(); h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick();
	const headers: Record<string, string> = { existing: "keep", "x-magpie-session": "old" };
	h.events.get("before_provider_headers")!({ headers }, h.ctx);
	assert.deepEqual(headers, { existing: "keep", "X-Magpie-Session": sessionKey("pi-session") });
	(h.ctx as any).model = { provider: "other", id: "example" };
	h.events.get("model_select")!({ model: h.ctx.model }, h.ctx);
	const otherHeaders = { existing: "keep" };
	h.events.get("before_provider_headers")!({ headers: otherHeaders }, h.ctx);
	assert.deepEqual(otherHeaders, { existing: "keep" });
	resolveRoute(Response.json({ session: sessionKey("pi-session"), route })); await tick();
	assert.equal(h.statuses.at(-1), undefined);
	assert.equal(h.models.at(-1), undefined);
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("ignores routes from another selected model and aborts manual refresh", async (t) => {
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: { ...route, asked: "auto/old" } });
		return Response.json({ total: 0, rows: [] });
	});
	let finish!: (value: object) => void;
	let signal!: AbortSignal;
	const h = harness(async (_: string, args: string[], opts: { signal: AbortSignal }) => {
		if (args[0] === "status") return { code: 0, stdout: JSON.stringify({ running: true, url: "http://127.0.0.1:3425" }) };
		signal = opts.signal; return new Promise((resolve) => { finish = resolve; });
	});
	h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick(); await tick();
	assert.match(h.models.at(-1)!, /route unavailable/);
	const pending = h.command("refresh");
	h.events.get("session_shutdown")!({}, h.ctx); assert.equal(signal.aborted, true);
	finish({ code: 0, stdout: JSON.stringify(payload) }); await pending;
	assert.equal(h.statuses.at(-1), undefined);
});

test("does not substitute an older account when the latest matching record has none", async (t) => {
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route });
		return Response.json({ total: 2, rows: [
			{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt", status: 200 },
			{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt", status: 200, providerAccount: "old" },
		] });
	});
	const h = harness(); h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick(); await tick();
	assert.match(h.models.at(-1)!, /account unavailable/);
	assert.doesNotMatch(h.models.at(-1)!, /account old/);
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("serializes manual refreshes and marks readings stale on time", { timeout: 5_000 }, async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: [{ ...payload[0], windows: [payload[0].windows[0]], readAt: new Date(now).toISOString() }] });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: { ...route, tries: [{ model: "codex/gpt" }] } });
		return Response.json({ total: 1, rows: [{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt", status: 200, providerAccount: "one" }] });
	});
	const complete: ((value: object) => void)[] = [];
	let signalSecondStarted!: () => void;
	const secondStarted = new Promise<void>((resolve) => { signalSecondStarted = resolve; });
	const h = harness(async (_: string, args: string[]) => args[0] === "status"
		? { code: 0, stdout: JSON.stringify({ running: true, url: "http://127.0.0.1:3425" }) }
		: new Promise((resolve) => {
			complete.push(resolve);
			if (complete.length === 2) signalSecondStarted();
		}));
	h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick(); await tick();
	assert.match(h.statuses.at(-1)!, /5h 12% remaining/);
	assert.doesNotMatch(h.statuses.at(-1)!, /stale/);
	t.mock.timers.tick(600_000);
	assert.match(h.statuses.at(-1)!, /stale/);
	const pending = [h.command("refresh"), h.command("refresh")];
	assert.equal(complete.length, 1);
	complete[0]({ code: 0, stdout: JSON.stringify(payload) });
	// The first refresh awaits warning-state I/O before the next command can start.
	await secondStarted;
	complete[1]({ code: 0, stdout: JSON.stringify(payload) }); await Promise.all(pending);
	assert.equal(complete.length, 2);
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("warns once for each fresh low window and warns again after recovery", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let reading = 50, readAt = now;
	const card = () => [{ ...payload[0], readAt: new Date(readAt).toISOString(), windows: [{ name: "5h", remaining: reading, resetsAt: "2026-01-01T13:00:00Z" }] }];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: card() });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: null });
		return Response.json({ total: 0, rows: [] });
	});
	const h = harness(async (_: string, args: string[]) => ({ code: 0, stdout: JSON.stringify(args[0] === "status" ? { running: true, url: "http://127.0.0.1:3425" } : card()) }));
	h.events.get("session_start")!({}, h.ctx); await h.command("");
	reading = 20; readAt = now - 11 * 60_000; await h.command("refresh");
	assert.equal(h.notices.filter((notice) => notice.includes("has 20% remaining")).length, 0);
	readAt = now; await h.command("refresh"); await h.command("refresh");
	assert.equal(h.notices.filter((notice) => notice.includes("has 20% remaining")).length, 1);
	reading = 30; await h.command("refresh"); reading = 20; await h.command("refresh");
	assert.equal(h.notices.filter((notice) => notice.includes("has 20% remaining")).length, 2);
	h.events.get("session_shutdown")!({}, h.ctx);
});

async function lowWarnings(t: any, card: () => unknown[], steps: (() => void)[], agentDir?: string) {
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: card() });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: null });
		return Response.json({ total: 0, rows: [] });
	});
	const h = harness(async (_: string, args: string[]) => ({ code: 0, stdout: JSON.stringify(args[0] === "status" ? { running: true, url: "http://127.0.0.1:3425" } : card()) }), agentDir);
	h.events.get("session_start")!({}, h.ctx); await h.command("");
	for (const step of steps) { step(); await h.command("refresh"); }
	h.events.get("session_shutdown")!({}, h.ctx);
	return h.notices.filter((notice) => notice.includes("% remaining."));
}

test("does not warn again when a low reading moves between 24 and 25 percent", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let reading = 24;
	const card = () => [{ ...payload[0], readAt: "2026-01-01T11:59:00Z", windows: [{ name: "5h", remaining: reading, resetsAt: "2026-01-01T13:00:00Z" }] }];
	assert.equal((await lowWarnings(t, card, [() => { reading = 25; }, () => { reading = 24; }])).length, 1);
});

test("warns once for an account that has a local and a relayed card", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const window = { name: "5 hours", remaining: 24, resetsAt: "2026-01-01T13:00:00Z" };
	const card = () => [
		{ provider: "vps/claude", name: "Claude Code · VPS", kind: "subscription", user: "one", alias: "1", from: "VPS", readAt: "2026-01-01T11:59:00Z", windows: [window] },
		{ provider: "claude", name: "Claude Code", kind: "subscription", user: "one", readAt: "2026-01-01T11:59:00Z", windows: [window] },
	];
	assert.equal((await lowWarnings(t, card, [])).length, 1);
});

test("remembers a warning across reloads and other Pi windows until the window resets", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let resetsAt = "2026-01-01T13:00:00Z";
	const card = () => [{ ...payload[0], readAt: "2026-01-01T11:59:00Z", windows: [{ name: "5h", remaining: 20, resetsAt }] }];
	const agentDir = await mkdtemp(join(tmpdir(), "pi-magpie-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	assert.equal((await lowWarnings(t, card, [], agentDir)).length, 1);
	assert.equal((await lowWarnings(t, card, [], agentDir)).length, 0);
	assert.deepEqual(Object.values(JSON.parse(await readFile(join(agentDir, "config", "pi-magpie", "low-quota.json"), "utf8"))), [Date.parse(resetsAt)]);
	resetsAt = "2026-01-01T17:00:00Z";
	t.mock.timers.setTime(Date.parse("2026-01-01T13:30:00Z"));
	const later = await lowWarnings(t, () => [{ ...card()[0], readAt: "2026-01-01T13:29:00Z" }], [], agentDir);
	assert.equal(later.length, 1);
});

test("shows another account's low window in the footer", () => {
	const other = { ...payload[0], user: "two", alias: "2", error: undefined, windows: [{ name: "week", remaining: 13, resetsAt: "2026-01-01T20:00:00Z" }, { name: "5h", remaining: 24, resetsAt: "2026-01-01T13:00:00Z" }] };
	const cards = parseCards(JSON.stringify([payload[0], other]));
	assert.match(footer(cards, false, now, "group/main", servedOne).quota, /codex \/ one · 5h 12% remaining · resets ~1h · low: codex \/ 2 week 13% \+1$/);
	assert.doesNotMatch(footer(cards, true, now, "group/main", servedOne).quota, /low:/);
});

test("does not match accounts that differ after the display limit", async (t) => {
	const prefix = "a".repeat(120);
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: [{ ...payload[0], user: `${prefix}1` }] });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route });
		return Response.json({ total: 1, rows: [{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt", status: 200, providerAccount: `${prefix}2` }] });
	});
	const h = harness(); h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick(); await tick();
	assert.match(h.models.at(-1)!, /account unavailable/);
	assert.equal(h.statuses.at(-1), "Magpie: quota unavailable");
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("retries the account lookup after the route completes", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let rows: object[] = [], visible = false;
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: visible ? route : null });
		return Response.json({ total: rows.length, rows });
	});
	const h = harness(); h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick(); await tick();
	assert.match(h.models.at(-1)!, /route unavailable/);
	visible = true; t.mock.timers.tick(2_000); await tick(); await tick();
	assert.match(h.models.at(-1)!, /account unavailable/);
	assert.equal(h.statuses.at(-1), "Magpie: quota unavailable");
	rows = [{ route_id: 123, session: sessionKey("pi-session"), provider: "codex", model: "gpt", status: 200, providerAccount: "one" }];
	t.mock.timers.tick(2_000); await tick(); await tick();
	assert.match(h.statuses.at(-1)!, /codex \/ one · 5h 12% remaining/);
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("does not restore a previous route during a new request", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	let routeReads = 0;
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("quotas")) return Response.json({ data: payload });
		if (url.pathname.endsWith("route")) { routeReads++; return Response.json({ session: sessionKey("pi-session"), route }); }
		return Response.json({ total: 0, rows: [] });
	});
	const h = harness(); h.events.get("session_start")!({}, h.ctx); await h.command(""); await tick(); await tick();
	h.events.get("before_provider_headers")!({ headers: {} }, h.ctx);
	const before = routeReads;
	t.mock.timers.tick(5 * 60_000); await tick(); await tick();
	assert.equal(routeReads, before);
	assert.match(h.models.at(-1)!, /route unavailable/);
	h.events.get("session_shutdown")!({}, h.ctx);
});

test("follows a relay gateway to the account that served the request", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "pi-magpie-"));
	const previous = process.env.HOME;
	process.env.HOME = home;
	t.after(async () => { process.env.HOME = previous; await rm(home, { recursive: true, force: true }); });
	await mkdir(join(home, ".config", "magpie"), { recursive: true });
	await writeFile(join(home, ".config", "magpie", "providers.json"), JSON.stringify({ providers: [{ id: "vps", preset: "remote-magpie", key: "relay-key", chat: "http://relay.example:3425/v1" }] }));
	const time = "2026-01-01T11:59:30Z";
	let innerServed = "opus-x";
	const relayAuth: (string | null)[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		assert.equal(init?.redirect, url.pathname.endsWith("quotas") ? undefined : "error");
		if (url.origin === "http://relay.example:3425") {
			relayAuth.push(new Headers(init?.headers).get("authorization"));
			if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: { id: 9, time, ms: 900, asked: "claude/opus", model: "claude/opus-x", served: innerServed, tries: [{ model: "claude/opus-x" }], done: true, status: 200 } });
			return Response.json({ total: 1, rows: [{ route_id: 9, session: sessionKey("pi-session"), provider: "claude", model: "opus-x", status: 200, providerAccount: "one" }] });
		}
		if (url.pathname.endsWith("quotas")) return Response.json({ data: [{ ...claude, provider: "vps/claude", from: "VPS" }, { ...claude, provider: "vps/claude", from: "VPS", user: "two" }] });
		if (url.pathname.endsWith("route")) return Response.json({ session: sessionKey("pi-session"), route: { id: 3, time, ms: 1_000, asked: "vps/claude/opus", model: "vps/claude/opus", served: "opus-x", tries: [{ model: "vps/claude/opus" }], done: true, status: 200 } });
		return Response.json({ total: 1, rows: [{ route_id: 3, session: sessionKey("pi-session"), provider: "vps", model: "claude/opus", status: 200, providerAccount: null }] });
	});
	const h = harness();
	(h.ctx as any).model = { provider: "magpie", id: "vps/claude/opus", baseUrl: "http://127.0.0.1:3425/v1" };
	// The relay lookup reads a file, so wait for the footer instead of a fixed number of ticks.
	const settle = async (done: () => boolean) => { for (let i = 0; i < 500 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 2)); };
	h.events.get("session_start")!({}, h.ctx); await h.command("");
	await settle(() => /one/.test(h.statuses.at(-1) ?? ""));
	assert.match(h.statuses.at(-1)!, /^vps\/claude \/ one · 7 days 15% remaining/);
	assert.ok(relayAuth.length && relayAuth.every((value) => value === "Bearer relay-key"));
	innerServed = "another-reply";
	h.events.get("turn_end")!({}, h.ctx);
	await settle(() => /account unavailable/.test(h.models.at(-1) ?? ""));
	assert.match(h.models.at(-1)!, /account unavailable/);
	assert.equal(h.statuses.at(-1), "Magpie: quota unavailable");
	h.events.get("session_shutdown")!({}, h.ctx);
});
