import { createEventBus } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import subagentExtension from "../../extensions/subagent.ts";

const root = process.env.RECOVERY_ROOT!;
const kind = process.env.RECOVERY_KIND!;
process.env.PI_CODING_AGENT = "true";
process.title = "pi";
process.argv[1] = join(root, "worker.mjs");
const branch: any[] = (process.env.RECOVERY_PACKET || process.env.RECOVERY_RESTART) ? JSON.parse(readFileSync(join(root, "branch.json"), "utf8")) : [];
const handlers = new Map<string, Array<(...args: any[]) => any>>();
let tool: any;
const api: any = {
 getActiveTools: () => ["delegate_task"], events: createEventBus(),
 on(name: string, fn: (...args: any[]) => any) { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); },
 registerTool(value: any) { if (value.name === "delegate_task") tool = value; }, registerMessageRenderer() {}, registerEntryRenderer() {}, registerCommand() {}, getCommands() { return []; },
 appendEntry(customType: string, data: unknown) { branch.push({ id: `e${branch.length}`, type: "custom", customType, data }); writeFileSync(join(root, "branch.json"), JSON.stringify(branch)); },
 sendMessage(message: any, options: any) {
  appendFileSync(join(root, "messages.jsonl"), JSON.stringify({ message, options }) + "\n");
  branch.push({ id: `e${branch.length}`, type: "custom_message", customType: message.customType, details: message.details });
  writeFileSync(join(root, "branch.json"), JSON.stringify(branch));
 },
 exec(command: string, args: string[], options: any) { return new Promise((resolve) => execFile(command, args, options, (error, stdout, stderr) => resolve({ stdout: String(stdout), stderr: String(stderr), code: error ? (typeof error.code === "number" ? error.code : -1) : 0, killed: Boolean(error && "killed" in error && error.killed) }))); },
};
const model = { provider: "test", id: "text-model", name: "Text Model", api: "openai-responses", baseUrl: "https://example.test", input: ["text"], contextWindow: 100000, maxTokens: 10000, reasoning: true, thinkingLevelMap: { off: "none", low: "low", high: "high" } };
const ctx: any = { cwd: root, model, thinkingLevel: "low", hasUI: false, mode: "interactive", isProjectTrusted: () => true, modelRegistry: { getAvailable: () => [model] }, scopedModels: [],
 sessionManager: { getSessionFile: () => join(root, "session.jsonl"), getSessionId: () => "session", getBranch: () => branch, getEntries: () => [{ type: "message", id: "user", message: { role: "user" } }, ...branch] }, ui: { notify() {}, setWidget() {} } };
subagentExtension(api);
for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
if (process.env.RECOVERY_RESTART) await new Promise(() => {});
const params = process.env.RECOVERY_PACKET ? JSON.parse(process.env.RECOVERY_PACKET) : kind === "read" ? { mode: "direct", tasks: [
 { role: "worker", name: "Busy", task: "wait for interruption", access: "read" },
 { role: "worker", name: "Later", task: "inspect the remaining work", access: "read" },
] } : { mode: "direct", chain: [
 { role: "worker", name: "Busy", task: "wait for interruption", access: "write" },
 { role: "worker", name: "Later", task: "use {previous}", access: "read" },
] };
for (const handler of handlers.get("tool_call") ?? []) { const result = await handler({ toolCallId: "run", toolName: "delegate_task", input: params }, ctx); if (result?.block) throw new Error(JSON.stringify(result)); }
await tool.execute("run", params, undefined, undefined, ctx);
await new Promise(() => {});
