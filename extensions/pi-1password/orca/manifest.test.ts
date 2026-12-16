import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { render } from "./build-manifest.mjs";

const manifestText = await readFile(new URL("../orca-plugin.json", import.meta.url), "utf8");
const manifest = JSON.parse(manifestText);

test("the committed manifest matches the generator and has no hooks", () => {
	assert.equal(manifestText, render());
	assert.equal(manifest.contributes.hooks, undefined);
	assert.equal(manifest.hooks, undefined);
});

async function relay(t: TestContext, output: string) {
	const directory = await mkdtemp(join(tmpdir(), "op-approval-mcp-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const argvFile = join(directory, "argv");
	await writeFile(join(directory, "orca"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\nprintf '%s\\n' '${output}'\n`, { mode: 0o700 });
	const [server] = manifest.contributes.mcpServers;
	const child = spawn(server.command, server.args, { env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH}` }, stdio: ["pipe", "pipe", "inherit"] });
	t.after(() => child.kill());
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const request = async (id: number, method: string, params?: object) => {
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		return JSON.parse((await lines.next()).value!);
	};
	return { request, argv: async () => (await readFile(argvFile, "utf8")).trimEnd().split("\n"), child };
}

test("the manifest's MCP relay lists three tools and forwards a call to the plugin worker", async (t) => {
	const { request, argv, child } = await relay(t, '{"ok":true,"result":{"result":{"approvalMac":"this-mac","rows":[]}}}');
	const init = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
	assert.equal(init.result.protocolVersion, "2025-06-18");
	assert.equal(init.result.serverInfo.name, "op-approval");
	child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
	const list = await request(2, "tools/list");
	assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name), ["list", "actions", "action"]);
	const called = await request(3, "tools/call", { name: "list", arguments: { operation: "vaults" } });
	assert.deepEqual(called.result, { content: [{ type: "text", text: '{"approvalMac":"this-mac","rows":[]}' }] });
	assert.deepEqual(await argv(), ["plugin", "dev", "request", "local.op-approval", "list", "--data", '{"operation":"vaults"}', "--timeout-ms", "115000", "--environment", "local", "--json"]);
	assert.equal((await request(4, "tools/call", { name: "read", arguments: {} })).result.isError, true);
	assert.equal((await request(5, "resources/list")).error.code, -32601);
});

test("a failed plugin request reaches the agent as a tool error", async (t) => {
	const { request } = await relay(t, '{"ok":false,"error":{"code":"plugin_request_failed","message":"boom"}}');
	const called = await request(1, "tools/call", { name: "actions", arguments: {} });
	assert.deepEqual(called.result, { content: [{ type: "text", text: "boom" }], isError: true });
});
