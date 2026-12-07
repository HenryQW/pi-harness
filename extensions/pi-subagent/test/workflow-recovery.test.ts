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
function makeInterrupted(root: string, write: boolean, fullEvidence = false, id = taskId) {
 const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
 const script = `
 import {writeFileSync} from 'node:fs';
 import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
 import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
 import {corrected} from ${JSON.stringify(new URL("./fixtures/prerequisite-answers.ts", import.meta.url).href)};
 const [root,file,branchFile,id,write,fullEvidence] = JSON.parse(process.env.RECOVERY_CASE);
 const branch = [{id:'anchor',type:'custom',customType:'subagent-direct-outbox-anchor'}];
 const record=(customType,data)=>{branch.push({id:'e'+branch.length,type:'custom',customType,data});writeFileSync(branchFile,JSON.stringify(branch));};
 const workflow=parseWorkflow({mode:'direct',tasks:[
  {role:'worker',name:'Done',task:'inspect first',access:'read'},
  {role:'worker',name:'Busy',task:'busy',access:write?'write':'read',dependsOn:['Done']},
  {role:'worker',name:'Remaining',task:'inspect remaining',access:'read',dependsOn:fullEvidence?['Done','Multiplier']:['Done']},
  ...(fullEvidence?[{role:'worker',name:'Multiplier',task:'report multiplier',access:'read'}]:[])
 ]});
 const j=createWorkflowRecovery(console.error).begin({sessionId:'session',sessionFile:file,anchor:'anchor'},root,id,workflow,record,false,{maxTurns:1,maxTokens:53,maxSubagents:2,childMaxMs:30000,childIdleMs:10000,maxCorrections:0});
 if (fullEvidence) {
  const path=root+'/answer.md'; writeFileSync(path,corrected,{mode:0o400});
  j.start(0,'worker');j.finish(0,true,corrected,path);j.start(3,'worker');j.finish(3,true,'2');j.start(1,'worker');
 } else { j.start(0,'worker'); j.evidence(0,'worker','saved first answer'); j.finish(0,true,'saved first answer'); j.start(1,'worker'); }
 `;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, id, write, fullEvidence]) } });
 return { file, branch: JSON.parse(readFileSync(branchFile, "utf8")) as any[] };
}
function host(root: string, file: string, branch: any[]) {
 const handlers = new Map<string, Array<(...args: any[]) => any>>(), sent: any[] = [], tools = new Map<string, any>();
 const api = {
  getActiveTools: () => ["delegate_task"], events: createEventBus(), on(name: string, fn: (...args: any[]) => any) { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); },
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

// Keep dispatched reads pending while a test examines their exact preflight claims.
function capturePackets(recovery: ReturnType<typeof createWorkflowRecovery>, ctx: ExtensionContext) {
 const packets: any[] = [];
 void recovery.automatic(ctx, (packet) => { packets.push(packet); return new Promise<never>(() => {}); }, () => {}, () => {});
 return packets;
}

test("exact recovery packets reject changes, branch changes, and duplicate claims", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-packet-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const h = host(root, file, branch);
 const recovery = createWorkflowRecovery(assert.fail);
 const [packet] = capturePackets(recovery, h.ctx);
 assert.throws(() => recovery.claim(h.ctx, parseWorkflow({ ...packet, name: "Altered" })), /invalid or ineligible/i);
 const stale = recovery.claim(h.ctx, parseWorkflow(packet))!;
 const anchor = branch.shift();
 assert.throws(() => stale.commit(), /invalid or ineligible/i);
 branch.unshift(anchor);
 stale.commit();
 assert.throws(() => recovery.claim(h.ctx, parseWorkflow(packet)), /already claimed/);
});

test("missing role or model reports one blocked result without claiming or launching", { timeout: 15000 }, async (t) => {
 for (const missing of ["role", "model"]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-config-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  mkdirSync(join(agent, "config", "pi-task-models"), { recursive: true });
  mkdirSync(join(agent, "config", "pi-subagent"), { recursive: true });
  writeFileSync(join(agent, "config", "pi-task-models", "config.json"), JSON.stringify({ profiles: { fast: { primary: { model: "test/text-model", thinkingLevel: "low" } }, balanced: { primary: { model: "test/text-model", thinkingLevel: "low" } } } }));
  if (missing === "model") writeFileSync(join(agent, "config", "pi-subagent", "worker.md"), "---\nname: worker\ndescription: bounded work\ntools: [read]\nextensions: []\nskills: []\n---\nDo the work.\n");
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agent;
  try {
   const { file, branch } = makeInterrupted(root, false), h = host(root, file, branch);
   await h.emit("session_start");
   const deadline = Date.now() + 5000;
   while (!h.sent.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
   assert.equal(h.sent.length, 1);
   assert.match(h.sent[0].message.content, missing === "role" ? /role.*worker/i : /model/i);
   assert.equal(h.sent[0].message.details.taskId, taskId);
   assert.equal(existsSync(join(`${file}.subagent-recovery`, `${taskId}.2.claimed`)), false);
   await h.emit("agent_settled"); await tick();
   assert.equal(h.sent.length, 1);
  } finally { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; }
 }
});

test("uncertain writer prevents automatic reads and a second writer on reload", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-writer-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, true);
 const h = host(root, file, branch); await h.emit("session_start"); await tick();
 assert.equal(h.sent.length, 1); assert.match(h.sent[0].message.content, /Remaining.*skipped/);
 assert.doesNotMatch(h.sent[0].message.content, /Automatically continue now/);
 assert.equal(existsSync(join(`${file}.subagent-recovery`, `${taskId}.2.claimed`)), false);
});

test("a saved worktree-writer workflow is never auto-dispatched after restart", async (t) => {
 for (const started of [true, false]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-worktree-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
  const script = `
  import {writeFileSync} from 'node:fs';
  import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
  import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
  const [root,file,branchFile,id,started] = JSON.parse(process.env.RECOVERY_CASE);
  const branch = [{id:'anchor',type:'custom',customType:'subagent-direct-outbox-anchor'}];
  const record=(customType,data)=>{branch.push({id:'e'+branch.length,type:'custom',customType,data});writeFileSync(branchFile,JSON.stringify(branch));};
  const workflow=parseWorkflow({mode:'direct',isolation:'worktree',tasks:[
   {role:'worker',name:'Writer',task:'change it',access:'write'},
   {role:'worker',name:'Reader',task:'inspect it',access:'read'},
  ]});
  const j=createWorkflowRecovery(console.error).begin({sessionId:'session',sessionFile:file,anchor:'anchor'},root,id,workflow,record,false,{maxTurns:1,maxTokens:53,maxSubagents:2,childMaxMs:30000,childIdleMs:10000,maxCorrections:0});
  if (started) { j.worktree(0,{path:root+'/.worktrees/subagent-writer',branch:'pi-subagent/subagent-writer',baseCommit:'a'.repeat(40)}); j.start(0,'worker'); }
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, taskId, started]) } });
  const branch = JSON.parse(readFileSync(branchFile, "utf8")) as any[];
  const h = host(root, file, branch); await h.emit("session_start"); await tick();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].message.details.entries.map((entry: any) => entry.status), [started ? "rejected" : "skipped", "skipped"], "neither the worktree writer nor its sibling read is dispatched");
  assert.match(h.sent[0].message.content, /Recovery requires inspection/);
  if (started) assert.match(h.sent[0].message.content, /Worktree retained: .*\/\.worktrees\/subagent-writer · branch pi-subagent\/subagent-writer/);
  assert.equal(readdirSync(`${file}.subagent-recovery`).some((name) => name.endsWith(".claimed")), false);
 }
});

test("process restart dispatches one read without a dispatch-only message", { timeout: 30000 }, async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-restart-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 execFileSync("git", ["init", "-q", root]);
 const agent = join(root, "agent");
 mkdirSync(join(agent, "config", "pi-task-models"), { recursive: true }); mkdirSync(join(agent, "config", "pi-subagent"), { recursive: true });
 writeFileSync(join(agent, "config", "pi-task-models", "config.json"), JSON.stringify({ profiles: { fast: { primary: { model: "test/text-model", thinkingLevel: "low" } }, balanced: { primary: { model: "test/text-model", thinkingLevel: "low" } } } }));
 writeFileSync(join(agent, "config", "pi-subagent", "config.json"), JSON.stringify({ maxSubagents: 2, maxTurns: 3, maxTokens: 100, timeout: { idleMinutes: 1, maxMinutes: 3 } }));
 writeFileSync(join(agent, "config", "pi-subagent", "worker.md"), "---\nname: worker\ndescription: bounded work\ntools: [read]\nextensions: []\nskills: []\n---\nDo the work.\n");
 const { branch } = makeInterrupted(root, false, true); writeFileSync(join(root, "branch.json"), JSON.stringify(branch));
 writeFileSync(join(root, "worker.mjs"), `import {appendFileSync} from 'node:fs';
const args=process.argv.slice(2), file=args[args.indexOf('--session')+1], prompt=args.at(-1);
appendFileSync(${JSON.stringify(join(root, "starts"))},'started\\n');
await new Promise(r=>setTimeout(r,200));
const budget=JSON.parse(process.env.PI_SUBAGENT_EXECUTION_BUDGET);
const {dependentAnswer}=await import(${JSON.stringify(new URL("./fixtures/prerequisite-answers.ts", import.meta.url).href)});
const answer=JSON.stringify({outcome:'succeeded',answer:dependentAnswer(prompt)+' with '+budget.maxTokens+' tokens'});
appendFileSync(file,JSON.stringify({type:'message',id:'u',parentId:null,message:{role:'user',content:[{type:'text',text:prompt}]}})+'\\n');
appendFileSync(file,JSON.stringify({type:'message',id:'a',parentId:'u',message:{role:'assistant',content:[{type:'text',text:answer}],stopReason:'stop'}})+'\\n');
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:answer}],stopReason:'stop'}}));`);
 const env = { ...process.env, RECOVERY_ROOT: root, RECOVERY_KIND: "read", RECOVERY_RESTART: "1", PI_CODING_AGENT_DIR: agent };
 const child = spawn(process.execPath, [join(import.meta.dirname, "fixtures/workflow-recovery-host.ts")], { env, stdio: ["ignore", "ignore", "pipe"] });
 let errors = ""; child.stderr.on("data", (data) => { errors += data; });
 const exit = new Promise<void>((resolve) => child.once("exit", () => resolve()));
 const deadline = Date.now() + 10000;
 while (!existsSync(join(root, "starts")) && child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
 assert.equal(existsSync(join(root, "starts")), true, errors);
 assert.equal(existsSync(join(root, "messages.jsonl")), false, "no Main message before the worker completes");
 while (!existsSync(join(root, "messages.jsonl")) && child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
 assert.equal(existsSync(join(root, "messages.jsonl")), true, errors);
 const messages = readFileSync(join(root, "messages.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
 assert.equal(messages.length, 1); assert.equal(messages[0].message.details.taskId, taskId);
 assert.match(messages[0].message.content, /Calculated 74 with 53 tokens/);
 assert.match(messages[0].message.content, /Interrupted worker/);
 assert.equal(readFileSync(join(root, "starts"), "utf8"), "started\n");
 child.kill("SIGKILL"); await exit;
 const again = spawn(process.execPath, [join(import.meta.dirname, "fixtures/workflow-recovery-host.ts")], { env, stdio: "ignore" });
 await new Promise<void>((resolve) => again.once("exit", () => resolve()));
 assert.equal(readFileSync(join(root, "starts"), "utf8"), "started\n");
 assert.equal(readFileSync(join(root, "messages.jsonl"), "utf8").trim().split("\n").length, 1);
});

test("a changed prerequisite file blocks a restarted dependent before launch", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-tamper-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false, true);
 const path = join(root, "answer.md");
 const original = readFileSync(path, "utf8");
 rmSync(path); writeFileSync(path, original.replace("Corrected value: 37", "Corrected value: 99"), { mode: 0o400 });
 const agent = join(root, "agent"); mkdirSync(join(agent, "config", "pi-subagent"), { recursive: true });
 writeFileSync(join(agent, "config", "pi-subagent", "worker.md"), "---\nname: worker\ndescription: bounded work\ntools: [read]\nextensions: []\nskills: []\n---\nRead the task.\n");
 const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agent;
 try {
  const h = host(root, file, branch); (h.ctx as any).mode = "json";
  await h.emit("session_start"); await tick();
  assert.equal(h.sent.length, 1); assert.match(h.sent[0].message.content, /digest mismatch/);
  assert.equal(existsSync(join(`${file}.subagent-recovery`, `${taskId}.2.claimed`)), false);
  assert.equal(branch.some((entry) => entry.customType === "subagent-direct-native"), false);
 } finally { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; }
});

test("concurrent restart and claimant crash never launch a claimed read twice", { timeout: 30000 }, async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-concurrent-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const agent = join(root, "agent");
 mkdirSync(join(agent, "config", "pi-task-models"), { recursive: true }); mkdirSync(join(agent, "config", "pi-subagent"), { recursive: true });
 writeFileSync(join(agent, "config", "pi-task-models", "config.json"), JSON.stringify({ profiles: { fast: { primary: { model: "test/text-model", thinkingLevel: "low" } }, balanced: { primary: { model: "test/text-model", thinkingLevel: "low" } } } }));
 writeFileSync(join(agent, "config", "pi-subagent", "worker.md"), "---\nname: worker\ndescription: bounded work\ntools: [read]\nextensions: []\nskills: []\n---\nDo the work.\n");
 const { file, branch } = makeInterrupted(root, false); writeFileSync(join(root, "branch.json"), JSON.stringify(branch));
 writeFileSync(join(root, "worker.mjs"), `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(join(root, "starts"))},process.pid+'\\n'); setInterval(()=>{},1000);`);
 const env = { ...process.env, RECOVERY_ROOT: root, RECOVERY_KIND: "read", RECOVERY_RESTART: "1", PI_CODING_AGENT_DIR: agent };
 const fixture = join(import.meta.dirname, "fixtures/workflow-recovery-host.ts");
 const first = spawn(process.execPath, [fixture], { env, stdio: "ignore" });
 const firstExit = new Promise<void>((resolve) => first.once("exit", () => resolve()));
 const deadline = Date.now() + 10000;
 while (!existsSync(join(root, "starts")) && first.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
 assert.equal(existsSync(join(root, "starts")), true);
 const workerPid = Number(readFileSync(join(root, "starts"), "utf8").trim());
 t.after(() => { try { process.kill(workerPid, "SIGKILL"); } catch {} });
 const second = spawn(process.execPath, [fixture], { env, stdio: "ignore" });
 await new Promise<void>((resolve) => second.once("exit", () => resolve()));
 assert.equal(readFileSync(join(root, "starts"), "utf8").trim().split("\n").length, 1);
 assert.equal(existsSync(join(root, "messages.jsonl")), false);
 first.kill("SIGKILL"); await firstExit;
 assert.equal(existsSync(join(`${file}.subagent-recovery`, `${taskId}.2.claimed`)), true);
 const third = spawn(process.execPath, [fixture], { env, stdio: "ignore" });
 await new Promise<void>((resolve) => third.once("exit", () => resolve()));
 assert.equal(readFileSync(join(root, "starts"), "utf8").trim().split("\n").length, 1);
 const messages = readFileSync(join(root, "messages.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
 assert.equal(messages.length, 1); assert.equal(messages[0].message.details.taskId, taskId);
 assert.match(messages[0].message.content, /termination is unproved/);
});

test("pending normal outbox results and other branches suppress recovery", async (t) => {
 for (const mode of ["outbox", "branch"]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-suppressed-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const { file, branch } = makeInterrupted(root, false);
  if (mode === "outbox") { mkdirSync(`${file}.subagent-outbox`); writeFileSync(join(`${file}.subagent-outbox`, `${taskId}.json`), "{}"); }
  else branch.shift();
  const errors: string[] = [];
  createWorkflowRecovery((message) => errors.push(message)).automatic(host(root, file, branch).ctx, () => assert.fail("unexpected dispatch"), () => assert.fail("unexpected recovery"), assert.fail);
  assert.deepEqual(errors, []);
 }
});

test("concurrent recovery claimants dispatch only once", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-claim-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false), ctx = host(root, file, branch).ctx;
 let launches = 0, finish!: () => void;
 const gate = new Promise<void>((resolve) => { finish = resolve; });
 const dispatch = async () => { launches++; await gate; return { id: "recovered", index: 0, name: "Remaining", role: "worker", status: "succeeded" as const, assistantOutput: "done" }; };
 const results: any[] = [];
 const record = (customType: string, data: unknown) => branch.push({ id: `e${branch.length}`, type: "custom", customType, data });
 createWorkflowRecovery(assert.fail).automatic(ctx, dispatch, (_scope, result) => results.push(result), record);
 createWorkflowRecovery(assert.fail).automatic(ctx, dispatch, (_scope, result) => results.push(result), record);
 assert.equal(launches, 1); finish(); await tick();
 assert.equal(results.length, 1); assert.equal(results[0].details.taskId, taskId);
});

test("recovery advances only eligible graph reads after partial dispatch failure", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-graph-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl"), branchFile = join(root, "branch.json");
 const script = `
 import {writeFileSync} from 'node:fs';
 import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
 import {parseWorkflow} from ${JSON.stringify(workflowUrl)};
 const [root,file,branchFile,id]=JSON.parse(process.env.RECOVERY_CASE);
 const branch=[{id:'anchor',type:'custom',customType:'subagent-direct-outbox-anchor'}];
 const workflow=parseWorkflow({mode:'direct',tasks:[
  {role:'worker',name:'Done',task:'done',access:'read'},
  {role:'worker',name:'Busy',task:'busy',access:'read',dependsOn:['Done']},
  {role:'worker',name:'A',task:'read A',access:'read',dependsOn:['Done']},
  {role:'worker',name:'B',task:'read B',access:'read',dependsOn:['Done']},
  {role:'worker',name:'C',task:'read C',access:'read',dependsOn:['A']},
  {role:'worker',name:'D',task:'read D',access:'read',dependsOn:['B']}
 ]});
 const journal=createWorkflowRecovery(console.error).begin({sessionId:'session',sessionFile:file,anchor:'anchor'},root,id,workflow,(customType,data)=>{branch.push({id:'e'+branch.length,type:'custom',customType,data});writeFileSync(branchFile,JSON.stringify(branch));});
 journal.start(0,'worker'); journal.finish(0,true,'first answer'); journal.start(1,'worker');`;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile, taskId]) } });
 const branch = JSON.parse(readFileSync(branchFile, "utf8")), ctx = host(root, file, branch).ctx;
 const recovery = createWorkflowRecovery(assert.fail), calls: string[] = [], results: any[] = [];
 await recovery.automatic(ctx, async (packet: any, options) => {
  calls.push(packet.name); assert.equal(options.requireSuccess, true); assert.equal(options.answerBytes, Math.floor(4096 / 6));
  if (packet.name === "C") assert.match(packet.task, /answer A/);
  recovery.claim(ctx, parseWorkflow(packet))!.commit();
  return { id: packet.name, index: 0, name: packet.name, role: "worker", status: packet.name === "B" ? "rejected" : "succeeded", ...(packet.name === "B" ? { failure: "B unavailable" } : { assistantOutput: `answer ${packet.name}` }) };
 }, (_scope, result) => results.push(result), (customType, data) => branch.push({ id: `e${branch.length}`, type: "custom", customType, data }));
 assert.deepEqual(calls, ["A", "B", "C"]); assert.equal(results.length, 1);
 assert.match(results[0].content, /answer A/); assert.match(results[0].content, /answer C/); assert.match(results[0].content, /B unavailable/);
 assert.equal(results[0].details.entries.find((entry: any) => entry.name === "D").status, "skipped");
 assert.equal(results[0].details.taskId, taskId);
});

test("branch changes retain completed recovery evidence without launching downstream reads", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-branch-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false), ctx = host(root, file, branch).ctx;
 const recovery = createWorkflowRecovery(assert.fail), results: any[] = [];
 let release!: () => void, calls = 0;
 const gate = new Promise<void>((resolve) => { release = resolve; });
 const running = recovery.automatic(ctx, async (packet) => {
  calls++; recovery.claim(ctx, parseWorkflow(packet))!.commit(); await gate;
  return { id: "one", index: 0, name: "Remaining", role: "worker", status: "succeeded", assistantOutput: "answer across branch switch" };
 }, (scope, result) => results.push({ scope, result }), (customType, data) => branch.push({ id: `e${branch.length}`, type: "custom", customType, data }));
 branch.shift(); release(); await running;
 assert.equal(calls, 1); assert.equal(results.length, 1); assert.equal(results[0].scope.anchor, "anchor");
 assert.match(results[0].result.content, /answer across branch switch/); assert.match(results[0].result.content, /branch changed/);
});

test("print and JSON sessions wait for recovery diagnostics", async (t) => {
 for (const mode of ["print", "json"]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-print-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const { file, branch } = makeInterrupted(root, false), h = host(root, file, branch);
  (h.ctx as any).mode = mode;
  await h.emit("session_start"); await tick();
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].message.details.taskId, taskId);
  assert.match(h.sent[0].message.content, /role.*worker/i);
 }
});

test("bounded intent retains worker, check, and correction evidence before the next effect", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-evidence-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const file = join(root, "session.jsonl"), scope = { sessionId: "session", sessionFile: file, anchor: "anchor" };
 const workflow = parseWorkflow({ mode: "direct", role: "worker", name: "Writer", task: "make a change", access: "write", verification: { criteria: "passes", checks: [{ executable: "check", args: [], timeoutMs: 1000 }] } });
 const journal = createWorkflowRecovery(() => {}).begin(scope, root, taskId, workflow, () => {});
 journal.start(0, "worker"); journal.evidence(0, "worker", "initial evidence"); journal.start(0, "check"); journal.check(0, 1, "failed check"); journal.start(0, "correction"); journal.evidence(0, "correction", "correction evidence");
 journal.finish(0, true, "x".repeat(5000), join(root, "full-answer.md"));
 const saved = JSON.parse(readFileSync(join(`${file}.subagent-recovery`, `${taskId}.json`), "utf8"));
 assert.equal(saved.steps[0].state, "succeeded");
 assert.equal(saved.steps[0].complete, false);
 assert.equal(saved.steps[0].answerFile, join(root, "full-answer.md"));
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
  createWorkflowRecovery(assert.fail).automatic(host(root, file, branch).ctx, () => assert.fail("unexpected dispatch"), (_scope, result) => results.push(result), assert.fail);
  assert.equal(results.length, 1);
  assert.equal(results[0].details.outcome, "completed");
  assert.equal(results[0].details.recovery, access === "write" ? true : undefined);
  assert.equal(results[0].details.entries[0].status, "succeeded");
  assert.match(results[0].content, /finished answer/);
  assert.ok(results[0].content.includes(join(`${file}.subagent-recovery`, `${taskId}.json`)));
  assert.equal((results[0].content.match(/finished answer/g) ?? []).length, 1);
  if (access === "write") assert.match(results[0].content, /writer admission may remain active/);
  else assert.doesNotMatch(results[0].content, /lease release/);
  assert.doesNotMatch(results[0].content, /Automatically continue now/);
 }
});

test("a sibling branch cannot resume a read with a newer start on another branch", async (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-sibling-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const h = host(root, file, branch.slice(0, -1));
 h.ctx.sessionManager.getEntries = () => branch;
 assert.deepEqual(capturePackets(createWorkflowRecovery(assert.fail), h.ctx), []);
 assert.equal(existsSync(join(`${file}.subagent-recovery`, `${taskId}.handoff`)), false);
});

test("recovery counts interrupted readers from other original workflows in this session", (t) => {
 const root = mkdtempSync(join(tmpdir(), "workflow-shared-limit-")); t.after(() => rmSync(root, { recursive: true, force: true }));
 const { file, branch } = makeInterrupted(root, false);
 const other = makeInterrupted(root, false, false, "direct-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
 const ctx = host(root, file, [...branch, ...other.branch]).ctx;
 const recovery = createWorkflowRecovery(assert.fail);
 const packets = capturePackets(recovery, ctx);
 assert.equal(packets.length, 2);
 for (const raw of packets) {
  const claim = recovery.claim(ctx, parseWorkflow(raw))!;
  assert.equal(claim.uncertainWorkers, 2); assert.equal(claim.policy?.maxSubagents, 2);
 }
});

test("older budgets and occupied worker slots prevent a recovered child launch", async (t) => {
 for (const guard of ["missing limits", "occupied slot"]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-limit-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const { file, branch } = makeInterrupted(root, false);
  const path = join(`${file}.subagent-recovery`, `${taskId}.json`);
  const { previous, ...journal } = JSON.parse(readFileSync(path, "utf8"));
  if (guard === "missing limits") delete journal.policy;
  else journal.policy.maxSubagents = 1;
  branch.at(-1).data.digest = createHash("sha256").update(JSON.stringify(journal)).digest("hex");
  writeFileSync(path, JSON.stringify({ ...journal, previous }));
  const agent = join(root, "agent"); mkdirSync(join(agent, "config", "pi-subagent"), { recursive: true });
  writeFileSync(join(agent, "config", "pi-subagent", "worker.md"), "---\nname: worker\ndescription: bounded work\ntools: [read]\nextensions: []\nskills: []\n---\nRead the task.\n");
  const previousDir = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agent;
  try {
   const h = host(root, file, branch); (h.ctx as any).mode = "json";
   await h.emit("session_start"); await tick();
   assert.match(h.sent[0].message.content, guard === "missing limits" ? /no saved execution limits/ : /occupy all available worker slots/);
   assert.equal(existsSync(join(`${file}.subagent-recovery`, `${taskId}.2.claimed`)), false);
  } finally { if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir; }
 }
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
  createWorkflowRecovery(assert.fail).automatic(host(root, file, branch).ctx, () => assert.fail("unexpected dispatch"), () => assert.fail("foreign host takeover"), assert.fail);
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
 const packets = capturePackets(recovery, ctx);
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
 createWorkflowRecovery(assert.fail).automatic(host(root, file, branch).ctx, () => assert.fail("unexpected dispatch"), (_scope, result) => results.push(result), assert.fail);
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
  const packets = capturePackets(recovery, ctx);
  if (interrupted === "start") {
   assert.equal(packets.length, 1);
   recovery.claim(ctx, parseWorkflow(packets[0]));
  } else assert.equal(packets.length, 0);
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
  const ctx={cwd:root,sessionManager:{getSessionFile:()=>file,getSessionId:()=> 'session',getBranch:()=>branch,getEntries:()=>branch}};
  createWorkflowRecovery(console.error).automatic(ctx,()=>{throw Error('unexpected dispatch')},()=>{},()=>{});
 `;
 const env = { ...process.env, RECOVERY_CASE: JSON.stringify([root, file, branchFile]) };
 assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", crashScript], { env }), (error: any) => error.status === 74);
 const racer = `
  import {readFileSync,writeFileSync,existsSync} from 'node:fs';
  import {createWorkflowRecovery} from ${JSON.stringify(recoveryUrl)};
  const [root,file,branchFile,index] = JSON.parse(process.env.RECOVERY_CASE);
  const branch=JSON.parse(readFileSync(branchFile,'utf8'));
  const ctx={cwd:root,sessionManager:{getSessionFile:()=>file,getSessionId:()=> 'session',getBranch:()=>branch,getEntries:()=>branch}};
  writeFileSync(root+'/ready'+index,'ready');
  while (!existsSync(root+'/go')) await new Promise(r=>setTimeout(r,5));
  const errors=[]; let delivered=0;
  createWorkflowRecovery(e=>errors.push(e)).automatic(ctx,()=>{delivered++;return new Promise(()=>{})},()=>{},()=>{});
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
 createWorkflowRecovery((error) => errors.push(error)).automatic(host(root, file, branch).ctx, () => assert.fail("unexpected dispatch"), () => assert.fail("older intent dispatched"), assert.fail);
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
 createWorkflowRecovery(assert.fail).automatic(host(root, file, branch).ctx, () => assert.fail("unexpected dispatch"), () => assert.fail("foreign successor takeover"), assert.fail);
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
  const path=root+'/full.md', text='$'.repeat(4192)+'tail'; writeFileSync(path,text,{mode:0o400});
  j.start(0,'worker'); j.finish(0,true,text,path); writeFileSync(branchFile,JSON.stringify(branch));`;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root,file,branchFile,taskId]) } });
 const ctx = host(root, file, JSON.parse(readFileSync(branchFile, "utf8"))).ctx;
 const recovery = createWorkflowRecovery(assert.fail);
 const [raw] = capturePackets(recovery, ctx);
 assert.ok(Buffer.byteLength(raw.task) < 20000);
 const packet = parseWorkflow(raw);
 const claim = recovery.claim(ctx, packet)!;
 const full = "$".repeat(4192) + "tail";
 assert.equal(claim.task(), full.repeat(1000));
 const path = join(root, "full.md");
 rmSync(path); writeFileSync(path, full.replace("tail", "fake"), { mode: 0o400 });
 assert.throws(() => claim.task(), /digest mismatch/);
 rmSync(path); writeFileSync(path, full, { mode: 0o400 });
 recovery.begin({ sessionId: "session", sessionFile: file, anchor: "anchor" }, root, "direct-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", packet, () => {}, true);
 claim.commit();
 assert.throws(() => recovery.claim(ctx, packet), /already claimed/);
});

for (const suffix of ["", "x"]) test(`recovered chain enforces the expanded byte limit with ${suffix.length} extra byte`, (t) => {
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
  const workflow = parseWorkflow({mode:'direct',chain:[{role:'scout',access:'read',name:'First',task:'inspect'},{role:'scout',access:'read',name:'Next',task:'{previous}'.repeat(2048) + ${JSON.stringify(suffix)}}]});
  const j = createWorkflowRecovery(console.error).begin(scope,root,id,workflow,(customType,data)=>branch.push({type:'custom',customType,data}));
  const path=root+'/full.md', text='é'.repeat(4096); writeFileSync(path,text,{mode:0o400});
  j.start(0,'worker'); j.finish(0,true,text,path); writeFileSync(branchFile,JSON.stringify(branch));`;
 execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RECOVERY_CASE: JSON.stringify([root,file,branchFile,taskId]) } });
 const ctx = host(root, file, JSON.parse(readFileSync(branchFile, "utf8"))).ctx;
 const recovery = createWorkflowRecovery(assert.fail);
 const [raw] = capturePackets(recovery, ctx);
 assert.ok(Buffer.byteLength(raw.task) < 22000);
 const packet = parseWorkflow(raw);
 const claim = recovery.claim(ctx, packet)!;
 if (suffix) assert.throws(() => claim.task(), /Expanded chain input exceeds/);
 else assert.equal(Buffer.byteLength(claim.task()), 16 * 1024 * 1024);
});
