import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import onePassword from "../extensions/1password.ts";
import { metadata, opArgs } from "../src/bridge.mjs";
import { NativeTerminal } from "../src/native.ts";

const identity = "01234567-89ab-cdef-0123-456789abcdef";

test("lists locally by default and honors explicit remote selection", async (t) => {
	const platform = process.platform;
	Object.defineProperty(process, "platform", { value: "darwin" });
	t.after(() => { Object.defineProperty(process, "platform", { value: platform }); });
	const directory = await mkdtemp(join(tmpdir(), "pi-1password-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const executable = join(directory, "op");
	await writeFile(executable, `#!/bin/sh\nprintf '%s\\n' '[{"id":"local-v1","name":"Local Vault"}]'\n`, { mode: 0o700 });
	let localAvailable = false;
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
		if (file === "/bin/sh" && localAvailable) return `${identity}\n${executable}\n2.42.0\n`;
		if (file === "herdr") return JSON.stringify([profile]);
		if (file === "/usr/bin/ssh" && args.at(-2) === profile.target) return `${identity}\n/opt/homebrew/bin/op\n2.42.0\n`;
		return null;
	}, terminal);
	const notices: string[] = [];
	const ctx = { hasUI: true, ui: {
		select: async (title: string, choices: string[]) => {
			assert.match(title, /current: local/);
			return choices.find(choice => choice === `${profile.label} (${profile.id})`);
		},
		notify: (message: string) => notices.push(message),
	} } as unknown as ExtensionCommandContext & ExtensionToolContext;
	const call = (tool: string, input: Record<string, unknown>) => tools.get(tool)!.execute("test", input, undefined, undefined, ctx);
	// Codemode scripts receive structuredContent, so it must match the declared output schema.
	const scripted = async (tool: string, input: Record<string, unknown>) => {
		const result = await call(tool, input);
		assert.ok(Value.Check(tools.get(tool)!.outputSchema!, result.structuredContent), tool);
		assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), result.structuredContent);
		return result.structuredContent;
	};
	for (const { parameters } of tools.values()) assert.ok("type" in parameters && parameters.type === "object");
	await assert.rejects(call("onepassword_list", { operation: "vaults" }), /Select an approval Mac/);
	localAvailable = true;
	const localList = await call("onepassword_list", { operation: "vaults" });
	assert.deepEqual(localList.content, [{ type: "text", text: JSON.stringify({
		piHost: hostname(), approvalMac: "local", rows: [{ id: "local-v1", name: "Local Vault" }],
	}) }]);
	await command.handler("status", ctx);
	assert.match(notices.at(-1)!, /Local approval \(default\)/);
	await assert.rejects(call("onepassword_actions", {}), /Select a remote approval Mac/);
	assert.deepEqual(await command.getArgumentCompletions!("pair"), []);
	await command.handler("", ctx);
	assert.match(notices.at(-1)!, /Approval Mac selected/);
	await command.handler("status", ctx);
	assert.equal(run.mock.callCount(), 0);
	response = JSON.stringify({ actions: ["check-service"] });
	assert.deepEqual(await scripted("onepassword_actions", {}), { approvalMac: profile.label, actions: ["check-service"] });
	response = JSON.stringify({ result: [{ id: "i1", title: "Login", category: "LOGIN", vault: { id: "v1", name: "Work" }, fields: "private" }] });
	assert.deepEqual((await scripted("onepassword_list", { operation: "items" }) as { rows: unknown }).rows, [
		{ id: "i1", title: "Login", category: "LOGIN", vault: { id: "v1", name: "Work" } },
	]);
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
	assert.equal(run.mock.callCount(), 7);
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
