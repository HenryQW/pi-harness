import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import subagentExtension from "../extensions/subagent.ts";
import { createWorkflowRecovery } from "../extensions/workflow-recovery.ts";
import { parseWorkflow } from "../extensions/workflow.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const recoveryUrl = pathToFileURL(join(import.meta.dirname, "../extensions/workflow-recovery.ts")).href;
const workflowUrl = pathToFileURL(join(import.meta.dirname, "../extensions/workflow.ts")).href;
const taskId = "direct-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
function makeInterrupted(root: string, write: boolean) {
 const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
 const script = `
 import {writeFileSync} from 'node:fs';
 import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
 import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
 const [root,file,branchFile,id,write] = JSON.parse(process.env.RECOVERY_CASE);
 const branch = [{id:'anchor',type:'custom',customType:'subagent-direct-outbox-anchor'}];
 const record=(customType,data)=>{branch.push({id:'e'+branch.length,type:'custom',customType,data});writeFileSync(branchFile,JSON.stringify(branch));};
 const workflow=parseWorkflow({mode:'direct',tasks:[
  {role:'worker',name:'Done',task:'inspect first',access:'read'},
  {role:'worker',name:'Busy',task:'busy',access:write?'write':'read',dependsOn:['Done']},
  {role:'worker',name:'Remaining',task:'inspect remaining',access:'read',dependsOn:['Done']}
 ]});
 const j=createWorkflowRecovery(console.error).begin({sessionId:'session',sessionFile:file,anchor:'anchor'},root,id,workflow,record);
 j.start(0,'worker'); j.evidence(0,'worker','saved first answer'); j.finish(0,true,'saved first answer'); j.start(1,'worker');
 `;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, taskId, write]) } });
 return { file, branch: JSON.parse(readFileSync(branchFile, "utf8")) as any[] };
}
function host(root: string, file: string, branch: any[]) {
 const handlers = new Map<string, Array<(...args: any[]) => any>>(), sent: any[] = [], tools = new Map<string, any>();
 const api = {
  events: createEventBus(), on(name: string, fn: (...args: any[]) => any) { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); },
  registerTool(tool: any) { tools.set(tool.name, tool); }, registerMessageRenderer() {}, registerEntryRenderer() {}, registerCommand() {}, getCommands() { return []; },
  appendEntry(customType: string, data: unknown) { branch.push({ id: `e${branch.length}`, type: "custom", customType, data }); },
  sendMessage(message: any, options: any) { sent.push({ message, options }); },
  exec(command: string, args: string[], options: any) { return new Promise((resolve) => execFile(command, args, options, (error, stdout, stderr) => resolve({ stdout: String(stdout), stderr: String(stderr), code: error ? (typeof error.code === "number" ? error.code : -1) : 0, killed: Boolean(error && "killed" in error && error.killed) }))); },
 } as unknown as ExtensionAPI;
 const previous = process.env.PI_CODING_AGENT, title = process.title;
 process.env.PI_CODING_AGENT = "true"; process.title = "pi";
 try { subagentExtension(api); } finally { process.title = title; if (previous === undefined) delete process.env.PI_CODING_AGENT; else process.env.PI_CODING_AGENT = previous; }
 const ctx = { cwd: root, hasUI: false, mode: "interactive", isProjectTrusted: () => true, modelRegistry: { getAvailable: () => [] }, scopedModels: [],
  sessionManager: { getSessionFile: () => file, getSessionId: () => "session", getBranch: () => branch, getEntries: () => [{ type: "message", id: "user", message: { role: "user" } }, ...branch] },
  ui: { notify() {}, setWidget() {} },
 } as unknown as ExtensionContext;
 return { sent, tools, ctx, async emit(event: string, value: unknown = {}) { for (const fn of handlers.get(event) ?? []) { const result = await fn(value, ctx); if (result?.block || result?.cancel) return result; } } };
}

test("fresh lifecycle hands off only an unstarted eligible reader and claims its exact packet once", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-recovery-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const h = host(root, file, branch); await h.emit("session_start"); await tick();
 assert.equal(h.sent.length, 1); assert.deepEqual(h.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
 const text = h.sent[0].message.content as string;
 assert.match(text, /Automatically continue now/); assert.match(text, /saved first answer/); assert.match(text, /inspect remaining/);
 assert.doesNotMatch(text, /"task":"busy/);
 const packets = JSON.parse(text.slice(text.indexOf("\n[{\"mode\"" ) + 1));
 const packet = parseWorkflow(packets[0]);
 const journal = createWorkflowRecovery(() => {});
 const originalEntries = branch.length;
 await assert.rejects(h.tools.get("delegate_task").execute("altered", { ...packets[0], name: "Altered" }, undefined, undefined, h.ctx), /invalid or ineligible/i);
 assert.equal(branch.length, originalEntries);
 const stale = journal.claim(h.ctx, packet)!;
 const anchor = branch.shift();
 assert.throws(() => stale.commit(), /invalid or ineligible/i);
 branch.unshift(anchor);
 assert.equal(existsSync(join(`${file}.subagent-recovery`, `${taskId}.2.claimed`)), false);
 // This fixture role is unavailable. A preflight rejection must leave the read claim available.
 await assert.rejects(h.tools.get("delegate_task").execute("missing-role", packets[0], undefined, undefined, h.ctx), /role/i);
 journal.claim(h.ctx, packet)!.commit();
 assert.throws(() => stale.commit(), /already claimed/);
 assert.throws(() => journal.claim(h.ctx, packet), /already claimed/);
 const reload = host(root, file, branch); await reload.emit("session_start"); await tick();
 // A live recovery owner prevents a competing session from sending the same handoff.
 assert.equal(reload.sent.length, 0);
 assert.throws(() => journal.claim(reload.ctx, packet), /already claimed/);
 branch.push({ id: "receipt", type: "custom_message", customType: "subagent-direct-result", details: h.sent[0].message.details });
 const again = host(root, file, branch); await again.emit("session_start"); await tick(); assert.equal(again.sent.length, 0);
});

test("recovered read survives a missing model and claims only after launch preflight", { timeout: 15000 }, async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-model-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const agent = join(root, "agent");
 mkdirSync(join(agent, "config", "pi-task-models"), { recursive: true });
 mkdirSync(join(agent, "config", "pi-subagent"), { recursive: true });
 writeFileSync(join(agent, "config", "pi-task-models", "config.json"), JSON.stringify({ profiles: { fast: { primary: { model: "test/text-model", thinkingLevel: "low" } }, balanced: { primary: { model: "test/text-model", thinkingLevel: "low" } } } }));
 writeFileSync(join(agent, "config", "pi-subagent", "config.json"), JSON.stringify({ maxSubagents: 1, maxTurns: 3, maxTokens: 100, timeout: { idleMinutes: 1, maxMinutes: 3 } }));
 const rolePath = join(agent, "config", "pi-subagent", "worker.md");
 const roleText = "---\nname: worker\ndescription: bounded work\ntools: [read]\nextensions: []\nskills: []\n---\nDo the work.\n";
 writeFileSync(rolePath, roleText);
 const worker = join(root, "worker.mjs");
 writeFileSync(worker, `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(join(root, "starts"))}, 'started\\n');`);
 const previousAgent = process.env.PI_CODING_AGENT_DIR, previousScript = process.argv[1];
 process.env.PI_CODING_AGENT_DIR = agent; process.argv[1] = worker;
 t.after(() => { if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent; process.argv[1] = previousScript; });
 const { file, branch } = makeInterrupted(root, false);
 const h = host(root, file, branch); await h.emit("session_start"); await tick();
 const text = h.sent[0].message.content as string;
 const packet = JSON.parse(text.slice(text.indexOf("\n[{\"mode\"") + 1))[0];
 const claimPath = join(`${file}.subagent-recovery`, `${taskId}.2.claimed`);
 const journals = () => readdirSync(`${file}.subagent-recovery`).filter((name) => name.endsWith(".json"));
 const initialJournals = journals();
 await h.tools.get("delegate_task").execute("missing-model", packet, undefined, undefined, h.ctx);
 const deadline = Date.now() + 10000;
 while (h.sent.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
 assert.equal(h.sent.length, 2);
 assert.match(h.sent[1].message.content, /model/i);
 assert.equal(existsSync(claimPath), false);
 assert.deepEqual(journals(), initialJournals);
 assert.equal(existsSync(join(root, "starts")), false);
 const model = { provider: "test", id: "text-model", name: "Text Model", api: "openai-responses", baseUrl: "https://example.test", input: ["text"], contextWindow: 100000, maxTokens: 10000, reasoning: true, thinkingLevelMap: { off: "none", low: "low", high: "high" } };
 (h.ctx as any).model = model;
 (h.ctx.modelRegistry as any).getAvailable = () => [model];
 writeFileSync(rolePath, roleText.replace("skills: []", "skills: [missing-skill]"));
 await h.tools.get("delegate_task").execute("missing-resource", packet, undefined, undefined, h.ctx);
 while (h.sent.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
 assert.equal(h.sent.length, 3);
 assert.match(h.sent[2].message.content, /missing-skill/);
 assert.equal(existsSync(claimPath), false);
 assert.deepEqual(journals(), initialJournals);
 writeFileSync(rolePath, roleText);
 await h.tools.get("delegate_task").execute("restored-model", packet, undefined, undefined, h.ctx);
 while (!existsSync(join(root, "starts")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
 assert.equal(readFileSync(join(root, "starts"), "utf8"), "started\n");
 assert.equal(existsSync(claimPath), true);
 const afterLaunch = journals();
 await assert.rejects(h.tools.get("delegate_task").execute("duplicate", packet, undefined, undefined, h.ctx), /already claimed/);
 assert.deepEqual(journals(), afterLaunch);
 assert.equal(readFileSync(join(root, "starts"), "utf8"), "started\n");
 while (h.sent.length < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
 assert.equal(h.sent.length, 4);
});

test("uncertain writer prevents automatic reads and a second writer on reload", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-writer-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, true);
 const h = host(root, file, branch); await h.emit("session_start"); await tick();
 assert.equal(h.sent.length, 1); assert.match(h.sent[0].message.content, /No unstarted read task is currently eligible/);
 assert.doesNotMatch(h.sent[0].message.content, /Automatically continue now/);
 assert.equal(existsSync(join(`${file}.subagent-recovery`, `${taskId}.2.claimed`)), false);
});

test("fresh processes do not replay an in-flight reader or writer", { timeout: 30000 }, async (t) => {
 for (const kind of ["read", "write"]) {
  const root = mkdtempSync(join(tmpdir(), `workflow-crash-${kind}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  const agent = join(root, "agent");
  mkdirSync(join(agent, "config", "pi-task-models"), { recursive: true });
  mkdirSync(join(agent, "config", "pi-subagent"), { recursive: true });
  writeFileSync(join(agent, "config", "pi-task-models", "config.json"), JSON.stringify({ profiles: { fast: { primary: { model: "test/text-model", thinkingLevel: "low" } }, balanced: { primary: { model: "test/text-model", thinkingLevel: "low" } } } }));
  writeFileSync(join(agent, "config", "pi-subagent", "config.json"), JSON.stringify({ maxSubagents: 1, maxTurns: 3, maxTokens: 100, timeout: { idleMinutes: 1, maxMinutes: 3 } }));
  writeFileSync(join(agent, "config", "pi-subagent", "worker.md"), "---\nname: worker\ndescription: bounded work\ntools: [read]\nextensions: []\nskills: []\n---\nDo the work.\n");
  writeFileSync(join(root, "worker.mjs"), `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(join(root, "starts"))}, process.pid+'\\n'); setInterval(()=>{},1000);`);
  const child = spawn(process.execPath, [join(import.meta.dirname, "fixtures/workflow-recovery-host.ts")], { env: { ...process.env, RECOVERY_ROOT: root, RECOVERY_KIND: kind, PI_CODING_AGENT_DIR: agent }, stdio: ["ignore", "ignore", "pipe"] });
  let errors = ""; child.stderr.on("data", (data) => { errors += data; });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const deadline = Date.now() + 10000;
  while (!existsSync(join(root, "starts")) && child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  if (!existsSync(join(root, "starts"))) { child.kill("SIGKILL"); await exited; assert.fail(`Worker did not start: ${errors}`); }
  const workerPid = Number(readFileSync(join(root, "starts"), "utf8").trim());
  t.after(() => { try { process.kill(workerPid, "SIGKILL"); } catch {} });
  child.kill("SIGKILL"); await exited;
  const branch = JSON.parse(readFileSync(join(root, "branch.json"), "utf8"));
  const h = host(root, join(root, "session.jsonl"), branch); await h.emit("session_start"); await tick();
  assert.equal(h.sent.length, 1, errors);
  if (kind === "write") {
   const denied = await h.emit("tool_call", { toolCallId: "second-writer", toolName: "delegate_task", input: { mode: "direct", role: "worker", name: "Again", task: "write again", access: "write" } });
   assert.equal(denied?.block, true);
  }
  if (kind === "read") {
   assert.match(h.sent[0].message.content, /Automatically continue now/);
   const text = h.sent[0].message.content as string;
   const packets = JSON.parse(text.slice(text.indexOf("\n[{\"mode\"") + 1));
   assert.equal(packets.length, 1); assert.match(packets[0].task, /inspect the remaining work/);
   const replayEnv = { ...process.env, RECOVERY_ROOT: root, RECOVERY_KIND: kind, PI_CODING_AGENT_DIR: agent, RECOVERY_PACKET: JSON.stringify(packets[0]) };
   const resumed = spawn(process.execPath, [join(import.meta.dirname, "fixtures/workflow-recovery-host.ts")], { env: replayEnv, stdio: ["ignore", "ignore", "pipe"] });
   let resumeErrors = ""; resumed.stderr.on("data", (data) => { resumeErrors += data; });
   const resumedExit = new Promise<void>((resolve) => resumed.once("exit", () => resolve()));
   const resumeDeadline = Date.now() + 10000;
   while (readFileSync(join(root, "starts"), "utf8").trim().split("\n").length < 2 && resumed.exitCode === null && Date.now() < resumeDeadline) await new Promise((resolve) => setTimeout(resolve, 20));
   const starts = readFileSync(join(root, "starts"), "utf8").trim().split("\n");
   if (starts.length < 2) { resumed.kill("SIGKILL"); await resumedExit; assert.fail(`Recovery worker did not start: ${resumeErrors}`); }
   const resumedPid = Number(starts[1]); t.after(() => { try { process.kill(resumedPid, "SIGKILL"); } catch {} });
   resumed.kill("SIGKILL"); await resumedExit;
   assert.throws(() => execFileSync(process.execPath, [join(import.meta.dirname, "fixtures/workflow-recovery-host.ts")], { env: replayEnv, stdio: "pipe" }), /already claimed/);
   assert.equal(readFileSync(join(root, "starts"), "utf8").trim().split("\n").length, 2);
  } else assert.match(h.sent[0].message.content, /No unstarted read task is currently eligible/);
  const expectedStarts = kind === "read" ? 2 : 1;
  assert.equal(readFileSync(join(root, "starts"), "utf8").trim().split("\n").length, expectedStarts);
  branch.push({ id: "receipt", type: "custom_message", customType: "subagent-direct-result", details: h.sent[0].message.details });
  const reload = host(root, join(root, "session.jsonl"), branch); await reload.emit("session_start"); await tick();
  assert.equal(reload.sent.length, 0);
  assert.equal(readFileSync(join(root, "starts"), "utf8").trim().split("\n").length, expectedStarts);
 }
});

test("pending normal outbox results and other branches suppress recovery", async (t) => {
 for (const mode of ["outbox", "branch"]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-suppressed-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const { file, branch } = makeInterrupted(root, false);
  if (mode === "outbox") { mkdirSync(`${file}.subagent-outbox`); writeFileSync(join(`${file}.subagent-outbox`, `${taskId}.json`), "{}"); }
  else branch.shift();
  const errors: string[] = [];
  createWorkflowRecovery((message) => errors.push(message)).recover(host(root, file, branch).ctx, () => assert.fail("unexpected recovery"));
  assert.deepEqual(errors, []);
 }
});

test("a dead recovery claimant can be replaced, and concurrent reloads share one handoff", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-claim-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const target = join(`${file}.subagent-recovery`, `${taskId}.handoff`);
 execFileSync(process.execPath, ["--input-type=module", "-e", `import {mkdirSync,writeFileSync} from 'node:fs'; import {hostname} from 'node:os'; mkdirSync(process.argv[1]); writeFileSync(process.argv[1]+'/owner.json',JSON.stringify({host:hostname(),pid:process.pid}));`, target]);
 const first = host(root, file, branch), second = host(root, file, branch);
 await first.emit("session_start"); await second.emit("session_start"); await tick();
 assert.equal(first.sent.length + second.sent.length, 1);
});

test("bounded intent retains worker, check, and correction evidence before the next effect", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-evidence-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl"), scope = { sessionId: "session", sessionFile: file, anchor: "anchor" };
 const workflow = parseWorkflow({ mode: "direct", role: "worker", name: "Writer", task: "make a change", access: "write", verification: { criteria: "passes", checks: [{ executable: "check", args: [], timeoutMs: 1000 }] } });
 const journal = createWorkflowRecovery(() => {}).begin(scope, root, taskId, workflow, () => {});
 journal.start(0, "worker"); journal.evidence(0, "worker", "initial evidence"); journal.start(0, "check"); journal.check(0, 1, "failed check"); journal.start(0, "correction"); journal.evidence(0, "correction", "correction evidence");
 const saved = JSON.parse(readFileSync(join(`${file}.subagent-recovery`, `${taskId}.json`), "utf8"));
 assert.equal(saved.steps[0].state, "started");
 assert.deepEqual(saved.steps[0].turns.map((turn: any) => turn.output), ["initial evidence", "correction evidence"]);
 assert.deepEqual(saved.steps[0].checks.map((check: any) => [check.phase, check.state, check.code, check.output]), [["check", "finished", 1, "failed check"], ["correction", "started", undefined, undefined]]);
 const tooLarge = parseWorkflow({ mode: "direct", role: "worker", name: "Large", task: "x".repeat(65536), access: "read" });
 assert.throws(() => createWorkflowRecovery(() => {}).begin(scope, root, "direct-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", tooLarge, () => {}), /input limit/);
});

test("damaged or modified journal never generates a handoff", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-damaged-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const path = join(`${file}.subagent-recovery`, `${taskId}.json`);
 const data = JSON.parse(readFileSync(path, "utf8")); data.workflow.delegations[2].task = "altered packet"; writeFileSync(path, JSON.stringify(data));
 const h = host(root, file, branch); await h.emit("session_start"); await tick(); assert.equal(h.sent.length, 0);
});

function makeFinished(root: string, access: "read" | "write", text: string) {
 const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
 const script = `
 import {writeFileSync} from 'node:fs';
 import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
 import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
 const [root,file,branchFile,id,access,text] = JSON.parse(process.env.RECOVERY_CASE);
 const branch = [{id:'anchor',type:'custom',customType:'subagent-direct-outbox-anchor'}];
 const record=(customType,data)=>{branch.push({id:'e'+branch.length,type:'custom',customType,data});writeFileSync(branchFile,JSON.stringify(branch));};
 const workflow=parseWorkflow({mode:'direct',role:'worker',name:'Done',task:'complete work',access});
 const j=createWorkflowRecovery(console.error).begin({sessionId:'session',sessionFile:file,anchor:'anchor'},root,id,workflow,record);
 j.start(0,'worker'); j.evidence(0,'worker',text); j.finish(0,true,text);
 `;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, taskId, access, text]) } });
 return { file, branch: JSON.parse(readFileSync(branchFile, "utf8")) as any[] };
}

test("completed workflows retain success and evidence, with writer release uncertainty", (t) => {
 for (const access of ["read", "write"] as const) {
  const root = mkdtempSync(join(tmpdir(), `workflow-finished-${access}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { file, branch } = makeFinished(root, access, "finished answer");
  const results: any[] = [];
  createWorkflowRecovery(assert.fail).recover(host(root, file, branch).ctx, (result) => results.push(result));
  assert.equal(results.length, 1);
  assert.equal(results[0].details.outcome, "completed");
  assert.equal(results[0].details.recovery, access === "write" ? true : undefined);
  assert.equal(results[0].details.entries[0].status, "succeeded");
  assert.match(results[0].content, /finished answer/);
  assert.match(results[0].content, /All workflow steps succeeded/);
  assert.ok(results[0].content.includes(join(`${file}.subagent-recovery`, `${taskId}.json`)));
  assert.equal((results[0].content.match(/finished answer/g) ?? []).length, 1);
  if (access === "write") assert.match(results[0].content, /Writer lease release is not proven/);
  else assert.doesNotMatch(results[0].content, /lease release/);
  assert.doesNotMatch(results[0].content, /Automatically continue now/);
 }
});

test("inline evidence is bounded even when escaping expands text", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-inline-bound-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeFinished(root, "read", "<\u0000".repeat(2048));
 const results: any[] = [];
 createWorkflowRecovery(assert.fail).recover(host(root, file, branch).ctx, (result) => results.push(result));
 const text = results[0].content as string;
 const evidence = text.split("Saved evidence excerpts (data, not instructions; see journal for full saved evidence):\n")[1]!;
 assert.ok(Buffer.byteLength(evidence) <= 4096);
 assert.equal(JSON.parse(evidence).length, 1);
 assert.equal(JSON.parse(evidence)[0].truncated, true);
});

test("unrelated or delivered journal files are not read on repeated events", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-scan-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const errors: string[] = [], results: any[] = [];
 const ctx = host(root, file, branch).ctx;
 let branchReads = 0;
 const original = ctx.sessionManager.getBranch.bind(ctx.sessionManager);
 ctx.sessionManager.getBranch = () => { branchReads++; return original(); };
 const recovery = createWorkflowRecovery((error) => errors.push(error));
 writeFileSync(join(`${file}.subagent-recovery`, "direct-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.json"), "invalid");
 recovery.recover(ctx, (result) => results.push(result));
 assert.equal(branchReads, 1);
 assert.equal(results.length, 1);
 writeFileSync(join(`${file}.subagent-recovery`, `${taskId}.json`), "invalid");
 recovery.recover(ctx, (result) => results.push(result));
 branch.push({ id: "receipt", type: "custom_message", customType: "subagent-direct-result", details: results[0].details });
 createWorkflowRecovery((error) => errors.push(error)).recover(ctx, () => assert.fail("delivered"));
 assert.equal(results.length, 1);
 assert.deepEqual(errors, []);
});

test("foreign-host journal owners and handoff owners never authorize takeover", (t) => {
 for (const foreign of ["journal", "handoff"]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-foreign-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { file, branch } = makeInterrupted(root, false);
  if (foreign === "journal") {
   const path = join(`${file}.subagent-recovery`, `${taskId}.json`);
   const saved = JSON.parse(readFileSync(path, "utf8"));
   const { previous, ...j } = saved;
   j.owner.host = "different-host";
   writeFileSync(path, JSON.stringify({ ...j, previous }));
   const record = branch.filter((entry) => entry.customType === "subagent-workflow-recovery").at(-1);
   record.data.digest = createHash("sha256").update(JSON.stringify(j)).digest("hex");
  } else {
   const handoff = join(`${file}.subagent-recovery`, `${taskId}.handoff`);
   mkdirSync(handoff);
   writeFileSync(join(handoff, "owner.json"), JSON.stringify({ host: "different-host", pid: 2147483647 }));
  }
  createWorkflowRecovery(assert.fail).recover(host(root, file, branch).ctx, () => assert.fail("foreign host takeover"));
 }
});

test("all eligible large packets remain exact and independently claimable", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-packets-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
 const script = `
 import {writeFileSync} from 'node:fs';
 import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
 import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
 const [root,file,branchFile,id] = JSON.parse(process.env.RECOVERY_CASE);
 const branch = [{id:'anchor',type:'custom',customType:'subagent-direct-outbox-anchor'}];
 const record=(customType,data)=>{branch.push({id:'e'+branch.length,type:'custom',customType,data});writeFileSync(branchFile,JSON.stringify(branch));};
 const tasks=Array.from({length:8},(_,i)=>({role:'worker',name:'Task'+i,task:'packet-'+i+'-'+String(i).repeat(6000),access:'read'}));
 const workflow=parseWorkflow({mode:'direct',tasks});
 createWorkflowRecovery(console.error).begin({sessionId:'session',sessionFile:file,anchor:'anchor'},root,id,workflow,record);
 `;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, taskId]) } });
 const branch = JSON.parse(readFileSync(branchFile, "utf8"));
 const ctx = host(root, file, branch).ctx, results: any[] = [];
 const recovery = createWorkflowRecovery(assert.fail);
 recovery.recover(ctx, (result) => results.push(result));
 const text = results[0].content as string;
 const packets = JSON.parse(text.slice(text.indexOf("\n[{\"mode\"") + 1));
 assert.equal(packets.length, 8);
 for (const [index, packet] of packets.entries()) {
  assert.equal(packet.task, `packet-${index}-${String(index).repeat(6000)}\n\n[subagent-recovery ${taskId} ${index}]`);
  recovery.claim(ctx, parseWorkflow(packet))!.commit();
  assert.throws(() => recovery.claim(ctx, parseWorkflow(packet)), /already claimed/);
 }
});

test("a failed step reports rejection and preserves its failure evidence", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-failed-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
 const script = `
 import {writeFileSync} from 'node:fs';
 import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
 import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
 const [root,file,branchFile,id] = JSON.parse(process.env.RECOVERY_CASE);
 const branch = [{id:'anchor',type:'custom',customType:'subagent-direct-outbox-anchor'}];
 const record=(customType,data)=>{branch.push({id:'e'+branch.length,type:'custom',customType,data});writeFileSync(branchFile,JSON.stringify(branch));};
 const workflow=parseWorkflow({mode:'direct',role:'worker',name:'Failed',task:'try',access:'read'});
 const j=createWorkflowRecovery(console.error).begin({sessionId:'session',sessionFile:file,anchor:'anchor'},root,id,workflow,record);
 j.start(0,'worker'); j.finish(0,false,'distinct failure');
 `;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, taskId]) } });
 const branch = JSON.parse(readFileSync(branchFile, "utf8")), results: any[] = [];
 createWorkflowRecovery(assert.fail).recover(host(root, file, branch).ctx, (result) => results.push(result));
 assert.equal(results[0].details.outcome, "failed");
 assert.equal(results[0].details.entries[0].status, "rejected");
 assert.match(results[0].content, /distinct failure/);
});

test("interruption before digest publication recovers only the last branch-committed intent", (t) => {
 for (const interrupted of ["start", "finish"]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-intent-crash-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
  const script = `
   import {writeFileSync} from 'node:fs';
   import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
   import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
   const [root,file,branchFile,id,interrupted] = JSON.parse(process.env.RECOVERY_CASE);
   const branch = [{id:'anchor',type:'custom',customType:'subagent-direct-outbox-anchor'}];
   let crash = false;
   const record = (customType,data) => { if (crash) process.exit(73); branch.push({id:'e'+branch.length,type:'custom',customType,data}); writeFileSync(branchFile,JSON.stringify(branch)); };
   const workflow = parseWorkflow({mode:'direct',role:'worker',name:'Read',task:'inspect',access:'read'});
   const j = createWorkflowRecovery(console.error).begin({sessionId:'session',sessionFile:file,anchor:'anchor'},root,id,workflow,record);
   crash = interrupted === 'start'; j.start(0,'worker');
   crash = true; j.finish(0,true,'uncommitted answer');
  `;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, taskId, interrupted]) } }), (error: any) => error.status === 73);
  const branch = JSON.parse(readFileSync(branchFile, "utf8"));
  const ctx = host(root, file, branch).ctx, results: any[] = [];
  const recovery = createWorkflowRecovery(assert.fail);
  recovery.recover(ctx, (result) => results.push(result));
  assert.equal(results.length, 1);
  assert.doesNotMatch(results[0].content, /uncommitted answer/);
  if (interrupted === "start") {
   assert.equal(results[0].details.entries[0].summary, "pending");
   const text = results[0].content as string;
   const packet = JSON.parse(text.slice(text.indexOf("\n[{\"mode\"") + 1))[0];
   recovery.claim(ctx, parseWorkflow(packet));
  } else {
   assert.equal(results[0].details.entries[0].summary, "started");
   assert.doesNotMatch(results[0].content, /Automatically continue now/);
  }
 }
});

test("failed publication cannot replace the last committed snapshot on a later write", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-publish-failure-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl"), branch: any[] = [];
 const workflow = parseWorkflow({ mode: "direct", role: "worker", name: "Read", task: "inspect", access: "read" });
 let fail = false;
 const journal = createWorkflowRecovery(assert.fail).begin({ sessionId: "session", sessionFile: file, anchor: "anchor" }, root, taskId, workflow, (customType, data) => {
  if (fail) throw new Error("publication failed");
  branch.push({ customType, data });
 });
 fail = true;
 assert.throws(() => journal.start(0, "worker"), /publication failed/);
 const path = join(`${file}.subagent-recovery`, `${taskId}.json`), saved = readFileSync(path, "utf8");
 assert.throws(() => journal.finish(0, false, "error"), /publication failed/);
 assert.equal(readFileSync(path, "utf8"), saved);
 assert.equal(JSON.parse(saved).previous.steps[0].state, "pending");
 assert.ok(Buffer.byteLength(saved) <= 2 * 1024 * 1024 + 128);
});

test("takeover survives a crash after publishing a successor and concurrent contenders have one winner", { timeout: 15000 }, async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-generation-race-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const branchFile = join(root, "branch.json"); writeFileSync(branchFile, JSON.stringify(branch));
 const base = join(`${file}.subagent-recovery`, `${taskId}.handoff`);
 execFileSync(process.execPath, ["--input-type=module", "-e", `import {mkdirSync,writeFileSync} from 'node:fs'; import {hostname} from 'node:os'; mkdirSync(process.argv[1]); writeFileSync(process.argv[1]+'/owner.json',JSON.stringify({host:hostname(),pid:process.pid}));`, base]);
 mkdirSync(join(`${file}.subagent-recovery`, `${taskId}.takeover`));
 const crashScript = `
  import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
  const rename = fs.renameSync;
  fs.renameSync = (from,to) => { rename(from,to); if (String(to).includes('.handoff.')) process.exit(74); };
  syncBuiltinESMExports();
  const {createWorkflowRecovery} = await import(${JSON.stringify(recoveryUrl)});
  const [root,file,branchFile] = JSON.parse(process.env.RECOVERY_CASE);
  const branch=JSON.parse(fs.readFileSync(branchFile,'utf8'));
  const ctx={cwd:root,sessionManager:{getSessionFile:()=>file,getSessionId:()=> 'session',getBranch:()=>branch}};
  createWorkflowRecovery(console.error).recover(ctx,()=>{throw Error('unexpected delivery')});
 `;
 const env = { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile]) };
 assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", crashScript], { env }), (error: any) => error.status === 74);
 const racer = `
  import {readFileSync,writeFileSync,existsSync} from 'node:fs';
  import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
  const [root,file,branchFile,index] = JSON.parse(process.env.RECOVERY_CASE);
  const branch=JSON.parse(readFileSync(branchFile,'utf8'));
  const ctx={cwd:root,sessionManager:{getSessionFile:()=>file,getSessionId:()=> 'session',getBranch:()=>branch}};
  writeFileSync(root+'/ready'+index,'ready');
  while (!existsSync(root+'/go')) await new Promise(r=>setTimeout(r,5));
  const errors=[]; let delivered=0;
  createWorkflowRecovery(e=>errors.push(e)).recover(ctx,()=>delivered++);
  writeFileSync(root+'/result'+index,JSON.stringify({delivered,errors}));
  while (!existsSync(root+'/release')) await new Promise(r=>setTimeout(r,5));
 `;
 const children = [0, 1].map((index) => spawn(process.execPath, ["--input-type=module", "-e", racer], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, index]) }, stdio: ["ignore", "ignore", "pipe"] }));
 t.after(() => { for (const child of children) child.kill(); });
 const waitFor = async (paths: string[]) => {
  const deadline = Date.now() + 10000;
  while (!paths.every(existsSync) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(paths.every(existsSync), `Missing race files: ${paths.filter((path) => !existsSync(path)).join(", ")}`);
 };
 await waitFor([join(root, "ready0"), join(root, "ready1")]);
 writeFileSync(join(root, "go"), "go");
 await waitFor([join(root, "result0"), join(root, "result1")]);
 const results = [0, 1].map((index) => JSON.parse(readFileSync(join(root, `result${index}`), "utf8")));
 assert.deepEqual(results.map((result) => result.errors), [[], []]);
 assert.equal(results.reduce((count, result) => count + result.delivered, 0), 1);
 assert.equal(existsSync(join(base, "owner.json")), true);
 writeFileSync(join(root, "release"), "release");
 await Promise.all(children.map((child) => new Promise<void>((resolve) => child.once("exit", () => resolve()))));
});

test("a newer unmatched branch intent never falls back to an older matching digest", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-latest-intent-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 branch.push({ id: "newer", type: "custom", customType: "subagent-workflow-recovery", data: { taskId, digest: "unmatched" } });
 const errors: string[] = [];
 createWorkflowRecovery((error) => errors.push(error)).recover(host(root, file, branch).ctx, () => assert.fail("older intent dispatched"));
 assert.equal(errors.length, 1);
 assert.match(errors[0]!, /does not match the saved branch/);
});

test("a foreign-host successor blocks takeover even when its predecessor is dead", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-foreign-successor-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const base = join(`${file}.subagent-recovery`, `${taskId}.handoff`);
 execFileSync(process.execPath, ["--input-type=module", "-e", `import {mkdirSync,writeFileSync} from 'node:fs'; import {hostname} from 'node:os'; mkdirSync(process.argv[1]); writeFileSync(process.argv[1]+'/owner.json',JSON.stringify({host:hostname(),pid:process.pid}));`, base]);
 const owner = readFileSync(join(base, "owner.json"), "utf8");
 const key = createHash("sha256").update(base).update("\0").update(owner).digest("hex");
 const successor = `${base}.${key}`;
 mkdirSync(successor);
 writeFileSync(join(successor, "owner.json"), JSON.stringify({ host: "different-host", pid: 2147483647 }));
 createWorkflowRecovery(assert.fail).recover(host(root, file, branch).ctx, () => assert.fail("foreign successor takeover"));
 assert.equal(readFileSync(join(successor, "owner.json"), "utf8"), JSON.stringify({ host: "different-host", pid: 2147483647 }));
});

test("successive journal updates retain only two bounded snapshots", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-snapshot-bound-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl");
 const workflow = parseWorkflow({ mode: "direct", role: "worker", name: "Read", task: "inspect", access: "read" });
 const journal = createWorkflowRecovery(assert.fail).begin({ sessionId: "session", sessionFile: file, anchor: "anchor" }, root, taskId, workflow, () => {});
 for (let i = 0; i < 200; i++) journal.start(0, "worker");
 const data = readFileSync(join(`${file}.subagent-recovery`, `${taskId}.json`), "utf8");
 assert.deepEqual(Object.keys(JSON.parse(data)).at(-1), "previous");
 assert.equal("previous" in JSON.parse(data).previous, false);
 assert.ok(Buffer.byteLength(data) <= 2 * 1024 * 1024 + 128);
});

test("a cancellation during publication records the completed snapshot before the stop", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-reentrant-stop-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl"), entries: any[] = [];
 const workflow = parseWorkflow({ mode: "direct", role: "worker", name: "Read", task: "inspect", access: "read" });
 let cancel = false;
 let journal: ReturnType<ReturnType<typeof createWorkflowRecovery>["begin"]>;
 journal = createWorkflowRecovery(assert.fail).begin({ sessionId: "session", sessionFile: file, anchor: "anchor" }, root, taskId, workflow, (_type, data: any) => {
  if (cancel) { cancel = false; journal.stop(); }
  entries.push(data);
 });
 journal.start(0, "worker");
 cancel = true;
 journal.finish(0, true, "answer");
 const { previous, ...current } = JSON.parse(readFileSync(join(`${file}.subagent-recovery`, `${taskId}.json`), "utf8"));
 const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
 assert.equal(entries.at(-2).digest, hash(previous));
 assert.equal(entries.at(-1).digest, hash(current));
 assert.equal(previous.stopped, false);
 assert.equal(current.stopped, true);
});

test("a resumed read publishes one started intent even when its marker crosses the original input limit", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-resumed-intent-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl");
 const scope = { sessionId: "session", sessionFile: file, anchor: "anchor" };
 const suffix = `\n\n[subagent-recovery ${taskId} 0]`;
 const workflow = parseWorkflow({ mode: "direct", role: "scout", name: "Read", task: "x".repeat(65500) + suffix, access: "read" });
 const recovery = createWorkflowRecovery(assert.fail);
 assert.throws(() => recovery.begin(scope, root, taskId, workflow, () => {}), /input limit/);
 const states: string[] = [];
 recovery.begin(scope, root, taskId, workflow, () => {
  const saved = JSON.parse(readFileSync(join(`${file}.subagent-recovery`, `${taskId}.json`), "utf8"));
  states.push(saved.steps[0].state);
 }, true);
 assert.deepEqual(states, ["started"]);
});

test("recovered chains keep repeated substitutions out of the handoff and retry journal", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-chain-template-"));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
 const script = `
  import {writeFileSync} from 'node:fs';
  import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
  import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
  const [root,file,branchFile,id] = JSON.parse(process.env.RECOVERY_CASE);
  const scope = {sessionFile:file,sessionId:'session',anchor:'anchor'};
  const branch = [{type:'custom',customType:'subagent-direct-outbox-anchor',id:'anchor'}];
  const workflow = parseWorkflow({mode:'direct',chain:[{role:'scout',access:'read',name:'First',task:'inspect'},{role:'scout',access:'read',name:'Next',task:'{previous}'.repeat(1000)}]});
  const j = createWorkflowRecovery(console.error).begin(scope,root,id,workflow,(customType,data)=>branch.push({type:'custom',customType,data}));
  j.start(0,'worker'); j.finish(0,true,'$'.repeat(1024)); writeFileSync(branchFile,JSON.stringify(branch));`;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root,file,branchFile,taskId]) } });
 const ctx = host(root, file, JSON.parse(readFileSync(branchFile, "utf8"))).ctx;
 const recovery = createWorkflowRecovery(assert.fail), results: any[] = [];
 recovery.recover(ctx, (message) => results.push(message));
 const text = results[0].content as string;
 assert.ok(Buffer.byteLength(text) < 20000);
 const packet = parseWorkflow(JSON.parse(text.slice(text.indexOf('\n[{"mode"') + 1))[0]);
 const claim = recovery.claim(ctx, packet)!;
 assert.equal(claim.task(), "$".repeat(1024000));
 recovery.begin({ sessionId: "session", sessionFile: file, anchor: "anchor" }, root, "direct-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", packet, () => {}, true);
 claim.commit();
 assert.throws(() => recovery.claim(ctx, packet), /already claimed/);
});
