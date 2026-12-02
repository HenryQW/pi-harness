import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import onePassword from "../extensions/1password.ts";
import { metadata, opArgs } from "../src/bridge.mjs";
import { NativeTerminal } from "../src/native.ts";

const identity = "01234567-89ab-cdef-0123-456789abcdef";

test("selecting a Mac enables all three tools without setup and rejects changed routes", async (t) => {
	const profile = { id: "home", label: "Personal Mac", target: "ssh://user@mac:2222", enabled: true };
	const terminal = new NativeTerminal();
	let response = "";
	const run = t.mock.method(terminal, "run", async (target: string, mac: string) => {
		assert.equal(target, profile.target);
		assert.equal(mac, identity);
		return response;
	});
	let command!: Parameters<ExtensionAPI["registerCommand"]>[1];
	const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
	onePassword({
		on() {},
		registerCommand(_name: string, definition: typeof command) { command = definition; },
		registerTool(definition: Parameters<ExtensionAPI["registerTool"]>[0]) { tools.set(definition.name, definition); },
	} as unknown as ExtensionAPI, async (file, args) => {
		if (file === "herdr") return JSON.stringify([profile]);
		if (file === "/usr/bin/ssh" && args.at(-2) === profile.target) return `${identity}\n/opt/homebrew/bin/op\n2.42.0\n`;
		return null;
	}, terminal);
	const notices: string[] = [];
	const ctx = { hasUI: true, ui: {
		select: async (_title: string, choices: string[]) => choices[0],
		notify: (message: string) => notices.push(message),
	} } as unknown as ExtensionCommandContext & ExtensionToolContext;
	const call = (tool: string, input: Record<string, unknown>) => tools.get(tool)!.execute("test", input, undefined, undefined, ctx);
	for (const { parameters } of tools.values()) assert.ok("type" in parameters && parameters.type === "object");
	await assert.rejects(call("onepassword_list", { operation: "vaults" }), /Select an approval Mac/);
	assert.deepEqual(await command.getArgumentCompletions!("pair"), []);
	await command.handler("", ctx);
	assert.match(notices.at(-1)!, /Approval Mac selected/);
	await command.handler("status", ctx);
	assert.equal(run.mock.callCount(), 0);
	response = JSON.stringify({ actions: ["check-service"] });
	assert.match(JSON.stringify(await call("onepassword_actions", {})), /check-service/);
	response = JSON.stringify({ result: [{ id: "v1", name: "Work" }] });
	assert.match(JSON.stringify(await call("onepassword_list", { operation: "vaults" })), /Work/);
	response = JSON.stringify({ completed: true });
	assert.match(JSON.stringify(await call("onepassword_action", { action: "check-service" })), /completed/);
	await assert.rejects(call("onepassword_actions", { reference: "unrequested" }), /no parameters/);
	await assert.rejects(call("onepassword_action", { action: "check-service", url: "unrequested" }), /only an approved/);
	response = JSON.stringify({ actions: [{ reference: "private" }] });
	await assert.rejects(call("onepassword_actions", {}), /invalid action names/);
	response = JSON.stringify({ error: "header" });
	await assert.rejects(call("onepassword_actions", {}), /Fix actions.json.*header to bearer or x-api-key/);
	response = JSON.stringify({ error: "private remote output" });
	await assert.rejects(call("onepassword_actions", {}), { message: "The 1Password operation failed on the selected Mac." });
	profile.enabled = false;
	await assert.rejects(call("onepassword_list", { operation: "vaults" }), /route changed/);
	assert.equal(run.mock.callCount(), 6);
});

test("requests cannot select a command, inject flags, or attach unsupported fields", () => {
	assert.deepEqual(opArgs({ operation: "items", vault: "Work Vault", account: "example.1password.com" }), [
		"item", "list", "--format=json", "--vault=Work Vault", "--account=example.1password.com",
	]);
	assert.deepEqual(opArgs({ operation: "vaults", account: "--help" }), ["vault", "list", "--format=json", "--account=--help"]);
	assert.throws(() => opArgs({ operation: "run", args: ["sh"] }), /supports vault lists/);
	assert.throws(() => opArgs({ operation: "vaults", vault: "Work" }), /Unexpected/);
	assert.throws(() => opArgs({ operation: "read", reference: "op://vault/item/field" }), /supports vault lists and item lists/);
});

const itemRow = {
	id: "item1", title: "Example", category: "LOGIN", vault: { id: "vault1", name: "Work" },
	urls: [{ href: "https://example.com/token" }], fields: [{ value: "test secret" }],
};
const itemMetadata = { id: "item1", title: "Example", category: "LOGIN", vault: { id: "vault1", name: "Work" } };

test("metadata projection drops fields and URLs before the list reaches Pi", () => {
	assert.deepEqual(metadata("items", [itemRow]), [itemMetadata]);
	assert.deepEqual(metadata("vaults", [{ ...itemRow, name: "Work" }]), [{ id: "item1", name: "Work" }]);
});
