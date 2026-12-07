import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension, { footer } from "../extensions/magpie.ts";
import modelPicker from "../extensions/model-picker.ts";

const now = Date.parse("2026-01-01T12:00:00Z");
const group = { provider: "magpie", id: "vps/group/luna", name: "luna", baseUrl: "http://127.0.0.1:3425/v1" };
const terra = { ...group, id: "vps/group/terra", name: "terra" };
const sol = { ...group, id: "vps/group/sol", name: "sol" };
const direct = { ...group, id: "vps/claude/opus-5.5", name: "opus" };

function harness(model = group) {
	const events = new Map<string, Function>(), commands = new Map<string, Function>();
	const notices: string[] = [];
	const ctx = {
		hasUI: true, model, sessionManager: { getSessionId: () => "pi-session" },
		modelRegistry: { getAvailable: () => [group, terra, sol, direct], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "secret" }) },
		ui: { setStatus() {}, notify: (value: string) => notices.push(value) },
	} as unknown as ExtensionContext;
	extension({ on: (name: string, handler: Function) => events.set(name, handler), registerCommand: (name: string, options: { handler: Function }) => commands.set(name, options.handler) } as unknown as ExtensionAPI);
	const groups = async (args = "") => { await commands.get("magpie-groups")!(args, ctx); return notices.at(-1)!; };
	const respond = (status: number, headers: Record<string, string> = {}) => events.get("after_provider_response")!({ type: "after_provider_response", status, headers }, ctx);
	return { ctx, notices, groups, respond };
}

test("turns a group off after a quota refusal and on again after a success or its time", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const h = harness();
	h.respond(500);
	assert.match(await h.groups(), /vps\/group\/luna: on/);
	h.respond(429, { "Retry-After": "55" });
	h.respond(429);
	assert.equal(h.notices.filter((notice) => notice.includes("out of quota")).length, 1);
	assert.match(await h.groups(), /vps\/group\/luna: off ~15m \(HTTP 429\)/);
	assert.match(footer([], false, now, group.id, undefined, { until: now + 15 * 60_000, status: 429 }).model, /group out of quota, off ~15m/);
	t.mock.timers.setTime(now + 15 * 60_000);
	assert.match(await h.groups(), /vps\/group\/luna: on/);
	h.respond(402, { "retry-after": "7200" });
	assert.match(await h.groups(), /vps\/group\/luna: off ~2h \(HTTP 402\)/);
	h.respond(200);
	assert.match(await h.groups(), /vps\/group\/luna: on/);
});

test("does not turn off a model that is not a group", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const h = harness(direct);
	h.respond(429);
	assert.doesNotMatch(await h.groups(), /off/);
	assert.equal(h.notices.length, 1);
});

test("rechecks every group with one short request to the selected gateway", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const h = harness();
	h.respond(429);
	const requests: { url: string; auth: string | null; model: string }[] = [];
	t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		requests.push({ url: input, auth: new Headers(init.headers).get("authorization"), model: body.model });
		return new Response("{}", { status: { [group.id]: 200, [terra.id]: 429, [sol.id]: 500 }[body.model as string], headers: { "retry-after": "3600" } });
	});
	const result = await h.groups("recheck");
	assert.deepEqual(requests.map((r) => r.model).sort(), [group.id, sol.id, terra.id].sort());
	assert.ok(requests.every((r) => r.url === "http://127.0.0.1:3425/v1/chat/completions" && r.auth === "Bearer secret"));
	assert.match(result, /vps\/group\/luna: on/);
	assert.match(result, /vps\/group\/terra: off ~1h \(HTTP 429\)/);
	assert.match(result, /vps\/group\/sol: not checked \(HTTP 500\)/);
});

test("lists an off group with its state and does not select it", async () => {
	let command!: Function;
	const selections: unknown[] = [], notices: string[] = [];
	let options: string[] = [];
	modelPicker({ registerCommand: (_name: string, config: { handler: Function }) => { command = config.handler; }, setModel: async (model: unknown) => { selections.push(model); return true; } } as unknown as ExtensionAPI,
		(id) => id === group.id ? { until: Date.now() + 60 * 60_000, status: 429 } : undefined);
	await command("", {
		hasUI: true, mode: "rpc",
		modelRegistry: { refresh: async () => {}, getError: () => undefined, getAvailable: () => [group, terra] },
		ui: { select: async (_title: string, labels: string[]) => { options = labels; return labels[0]; }, notify: (message: string) => notices.push(message) },
	});
	assert.deepEqual(options, ["group/luna [magpie] · off ~1h (HTTP 429)", "group/terra [magpie]"]);
	assert.deepEqual(selections, []);
	assert.match(notices[0]!, /vps\/group\/luna is off ~1h.*\/magpie-groups recheck/);
});
