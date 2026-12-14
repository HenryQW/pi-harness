import { execFile } from "node:child_process";
import { createInterface } from "node:readline";

const tools = [
	{
		name: "list",
		description: "List 1Password vault or item metadata (ids, names, titles, categories; never field values). Approve with Touch ID on the Approval Mac.",
		inputSchema: {
			type: "object",
			properties: {
				operation: { type: "string", enum: ["vaults", "items"] },
				account: { type: "string" },
				vault: { type: "string", description: "Only with operation items." },
			},
			required: ["operation"],
			additionalProperties: false,
		},
	},
	{
		name: "actions",
		description: "List the names of the 1Password actions configured on the Approval Mac. Named actions only; runs nothing and returns no values.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "action",
		description: "Run one named 1Password action configured on the Approval Mac. Named actions only: the Approval Mac sets the credential and the HTTPS destination. Approve with Touch ID on the Approval Mac. Returns completion status only.",
		inputSchema: {
			type: "object",
			properties: { action: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" } },
			required: ["action"],
			additionalProperties: false,
		},
	},
];

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const content = (id, text, isError) => reply(id, { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

function call(id, name, args) {
	if (!tools.some((tool) => tool.name === name)) return content(id, "Unknown tool.", true);
	const command = ["plugin", "dev", "request", "local.op-approval", name, "--data", JSON.stringify(args ?? {}), "--timeout-ms", "115000", "--environment", "local", "--json"];
	execFile("orca", command, { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
		let answer;
		try {
			answer = JSON.parse(stdout);
		} catch {}
		if (answer?.ok === true) return content(id, JSON.stringify(answer.result?.result));
		const message = typeof answer?.error?.message === "string" ? answer.error.message : String(stderr || error?.message || "The op-approval request failed.");
		content(id, message.slice(0, 500), true);
	});
}

createInterface({ input: process.stdin }).on("line", (line) => {
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
	}
	if (message?.id === undefined || message.id === null) return;
	const { id, method, params } = message;
	if (method === "initialize") return reply(id, { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "op-approval", version: "0.10.0" } });
	if (method === "ping") return reply(id, {});
	if (method === "tools/list") return reply(id, { tools });
	if (method === "tools/call") return call(id, params?.name, params?.arguments);
	send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});
