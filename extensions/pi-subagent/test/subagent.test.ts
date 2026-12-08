import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import test from "node:test";
import { Compile } from "typebox/compile";
import { createEventBus, createReadTool, DEFAULT_MAX_BYTES, type ExtensionAPI, type ExtensionContext, type ReadToolDetails } from "@earendil-works/pi-coding-agent";
import { PI_SUBAGENT_PROCESS_LEASE, ROLE_TOOL_POLICY_FLAG } from "@henryqw/pi-subagent";
import { registerCheckoutAdmission } from "../extensions/admission.ts";
import roleTools from "../extensions/role-tools.ts";
import subagentExtension from "../extensions/subagent.ts";
import { createDirectHerdr } from "../src/direct-herdr.ts";

type Tool = {
	name: string;
	description: string;
	parameters: unknown;
	exposure?: string;
	promptGuidelines?: string[];
	prepareArguments?: (args: unknown) => any;
	renderShell?: "default" | "self";
	renderCall?: (...args: any[]) => { render: (width: number) => string[] };
	renderResult?: (...args: any[]) => { render: (width: number) => string[] };
	execute: (...args: any[]) => Promise<any>;
};

type ToolCallHandler = (event: any) => unknown;

async function admissionHarness(t: { after: (callback: () => Promise<void>) => void }) {
	const checkout = await realpath(await mkdtemp(join(tmpdir(), "pi-subagent-admission-")));
	t.after(() => rm(checkout, { recursive: true, force: true }));
	const handlers = new Map<string, (...args: any[]) => any>();
	const app = {
		lookup: async () => {},
		execs: 0,
		hold: registerCheckoutAdmission({
			on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); },
			exec: async () => {
				app.execs++;
				await app.lookup();
				return { stdout: `${checkout}\n`, stderr: "", code: 0, killed: false };
			},
		} as unknown as ExtensionAPI, (input) => {
			const request = input as { mode?: string; readOnly?: boolean };
			return request.mode !== "isolated" && !request.readOnly;
		}),
		call: (toolCallId: string, toolName = "delegate_task", input: Record<string, unknown> = { mode: "direct" }, parentToolCallId?: string) =>
			handlers.get("tool_call")!({ toolCallId, toolName, input, parentToolCallId }, { cwd: checkout }),
		end: (toolCallId: string, event = "tool_result") => handlers.get(event)!({ toolCallId }),
		newSession: () => handlers.get("session_start")!({}),
	};
	return app;
}

function assertAdmissionBlocked(result: any, owner: string) {
	assert.equal(result.block, true);
	assert.ok(result.reason.includes(`(${owner})`), result.reason);
	assert.match(result.reason, /retry after it stops/);
}

test("Main edits, all Bash and nested writes run together; direct writers wait for each call", async (t) => {
	const app = await admissionHarness(t);
	await app.call("script", "codemode");
	for (const [id, tool, command] of [["edit-1", "edit", ""], ["edit-2", "edit", ""], ["read-bash", "bash", "git status"], ["write-bash", "bash", "touch file"], ["script/1", "write", ""]] as const) {
		assert.equal(await app.call(id, tool, { command }, id.includes("/") ? "script" : undefined), undefined);
	}
	assert.throws(() => app.hold("edit-1"), /not admitted as a checkout writer/);
	assertAdmissionBlocked(await app.call("direct"), "edit-1");
	app.end("edit-1", "tool_execution_end");
	app.end("edit-1");
	app.end("edit-1", "tool_execution_end");
	assertAdmissionBlocked(await app.call("direct"), "edit-2");
	app.end("edit-2");
	assertAdmissionBlocked(await app.call("direct"), "read-bash");
	app.end("read-bash");
	assertAdmissionBlocked(await app.call("direct"), "write-bash");
	app.end("write-bash");
	// Parent results do not release nested writes, and ended parents do not reject new nested writes.
	app.end("script");
	assertAdmissionBlocked(await app.call("direct"), "script/1");
	assert.equal(await app.call("script/2", "edit", undefined, "script"), undefined);
	app.end("script/1");
	assertAdmissionBlocked(await app.call("direct"), "script/2");
	app.end("script/2");
	assert.equal(await app.call("direct"), undefined);
});

test("direct ownership excludes other writers, permits reads and isolated calls, and survives held shutdown", async (t) => {
	const app = await admissionHarness(t);
	assert.throws(() => app.hold("unadmitted"), /not admitted as a checkout writer/);
	assert.equal(await app.call("direct"), undefined);
	const release = app.hold("direct");
	for (const event of ["tool_result", "tool_execution_end", "session_shutdown", "tool_result"]) app.end("direct", event);
	assertAdmissionBlocked(await app.call("other"), "direct");
	for (const tool of ["edit", "bash", "unknown-tool"]) assertAdmissionBlocked(await app.call(tool, tool), "direct");
	await app.call("script", "codemode");
	assertAdmissionBlocked(await app.call("script/1", "write", undefined, "script"), "direct");
	assertAdmissionBlocked(await app.call("direct/1", "edit", undefined, "direct"), "direct");
	for (const tool of ["read", "grep", "subagent_status"]) assert.equal(await app.call(tool, tool), undefined);
	assert.equal(await app.call("read-delegate", "delegate_task", { mode: "direct", readOnly: true }), undefined);
	assert.equal(await app.call("isolated", "delegate_task", { mode: "isolated" }), undefined);
	release();
	release();
	assert.equal(await app.call("other"), undefined);
	app.end("other");
	assert.equal(await app.call("main-edit", "edit"), undefined);
	app.end("main-edit");
	assert.equal(await app.call("direct-after-reads"), undefined);
});

test("shutdown releases unheld direct and Main admissions", async (t) => {
	const app = await admissionHarness(t);
	assert.equal(await app.call("unheld"), undefined);
	app.end("unheld", "session_shutdown");
	assert.equal(await app.call("main-1", "edit"), undefined);
	assert.equal(await app.call("main-2", "bash"), undefined);
	app.end("main-1", "session_shutdown");
	assert.equal(await app.call("next"), undefined);
});

test("concurrent checkout lookups check the current owner and Main calls when they resolve", async (t) => {
	const app = await admissionHarness(t);
	// A failed lookup is not cached; a successful one is shared until the next session.
	app.lookup = async () => { throw new Error("git unavailable"); };
	await assert.rejects(app.call("failed", "edit"), /git unavailable/);
	app.end("failed");
	app.newSession();
	app.execs = 0;
	let entered!: () => void;
	let resume!: () => void;
	const started = new Promise<void>((resolve) => { entered = resolve; });
	const paused = new Promise<void>((resolve) => { resume = resolve; });
	app.lookup = async () => { entered(); await paused; };
	const pending = [app.call("direct-1"), app.call("direct-2")];
	await started;
	resume();
	const results = await Promise.all(pending);
	assert.equal(app.execs, 1);
	const winner = results.findIndex((result) => result === undefined);
	assertAdmissionBlocked(results[1 - winner], `direct-${winner + 1}`);
	app.end(`direct-${winner + 1}`);
	for (const first of ["direct", "main"]) {
		let pause!: () => void;
		let start!: () => void;
		const reached = new Promise<void>((resolve) => { start = resolve; });
		const gate = new Promise<void>((resolve) => { pause = resolve; });
		app.lookup = async () => { start(); await gate; };
		const second = first === "direct" ? "main" : "direct";
		app.newSession();
		const waiting = app.call(second, second === "main" ? "edit" : "delegate_task");
		await reached;
		app.newSession();
		app.lookup = async () => {};
		assert.equal(await app.call(first, first === "main" ? "bash" : "delegate_task"), undefined);
		pause();
		assertAdmissionBlocked(await waiting, first);
		app.end(first);
	}
	// Shutdown during lookup must not create a new reservation after shutdown.
	let pause!: () => void;
	let start!: () => void;
	const reached = new Promise<void>((resolve) => { start = resolve; });
	const gate = new Promise<void>((resolve) => { pause = resolve; });
	app.lookup = async () => { start(); await gate; };
	app.newSession();
	const late = app.call("late");
	await reached;
	app.end("late", "session_shutdown");
	pause();
	assert.match((await late).reason, /already settled/);
	app.lookup = async () => {};
	assert.equal(await app.call("next"), undefined);
});

function loadRoleTools(processLease: string | undefined): { events: string[]; toolCall?: ToolCallHandler; childUmask: number } {
	const previousLease = process.env[PI_SUBAGENT_PROCESS_LEASE];
	const previousUmask = process.umask();
	if (processLease === undefined) delete process.env[PI_SUBAGENT_PROCESS_LEASE];
	else process.env[PI_SUBAGENT_PROCESS_LEASE] = processLease;
	const events: string[] = [];
	let toolCall: ToolCallHandler | undefined;
	try {
		roleTools({
			registerFlag() {},
			getFlag() {},
			on(event: string, handler: (...args: any[]) => unknown) {
				events.push(event);
				if (event === "tool_call") toolCall = handler;
			},
		} as unknown as ExtensionAPI);
		return { events, toolCall, childUmask: process.umask() };
	} finally {
		process.umask(previousUmask);
		if (previousLease === undefined) delete process.env[PI_SUBAGENT_PROCESS_LEASE];
		else process.env[PI_SUBAGENT_PROCESS_LEASE] = previousLease;
	}
}

test("process lease survives caller fd 9 reuse in descendants", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-subagent-lease-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const lease = join(dir, "lease");
	const callerLock = join(dir, "caller.lock");
	const probe = join(dir, "probe.mjs");
	await writeFile(lease, "");
	await chmod(lease, 0o600);
	await writeFile(probe, `import { fstatSync, readdirSync, statSync } from "node:fs";
const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino;
const lease = statSync(process.env.${PI_SUBAGENT_PROCESS_LEASE});
const callerLock = statSync(process.env.PI_SUBAGENT_CALLER_LOCK);
if (!sameFile(fstatSync(9), callerLock)) throw new Error("caller fd 9 was not preserved");
for (const entry of readdirSync("/dev/fd")) {
	const fd = Number(entry);
	if (!Number.isInteger(fd) || fd < 10) continue;
	try {
		if (sameFile(fstatSync(fd), lease)) process.exit(0);
	} catch (error) {
		if (error.code !== "EBADF") throw error;
	}
}
throw new Error("process lease descriptor was not inherited");
`);
	const parentUmask = process.umask(0o022);
	let extension: ReturnType<typeof loadRoleTools>;
	try {
		extension = loadRoleTools(lease);
		assert.equal(extension.childUmask, 0o022, "worker tools must preserve ordinary file creation permissions");
	} finally { process.umask(parentUmask); }
	assert.equal(extension.events.filter((event) => event === "tool_call").length, 1);
	assert.ok(extension.toolCall);
	const bash = {
		type: "tool_call",
		toolCallId: "bash",
		toolName: "bash",
		input: { command: 'exec 9>"$PI_SUBAGENT_CALLER_LOCK"\n"$PI_SUBAGENT_NODE" "$PI_SUBAGENT_LEASE_PROBE"' },
	};
	extension.toolCall(bash);
	execFileSync("/bin/bash", ["-c", bash.input.command], {
		env: {
			...process.env,
			[PI_SUBAGENT_PROCESS_LEASE]: lease,
			PI_SUBAGENT_CALLER_LOCK: callerLock,
			PI_SUBAGENT_LEASE_PROBE: probe,
			PI_SUBAGENT_NODE: process.execPath,
		},
	});
	const read = { type: "tool_call", toolCallId: "read", toolName: "read", input: { path: "file.txt" } };
	extension.toolCall(read);
	assert.deepEqual(read.input, { path: "file.txt" });
});

test("process lease absence leaves ordinary role-tools calls unchanged", () => {
	const extension = loadRoleTools(undefined);
	assert.equal(extension.events.includes("tool_call"), false);
});

test("process lease rejects invalid paths, file types, owners, and modes", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-subagent-lease-invalid-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const regular = join(dir, "regular");
	await writeFile(regular, "");
	await chmod(regular, 0o600);
	const badMode = join(dir, "bad-mode");
	await writeFile(badMode, "");
	await chmod(badMode, 0o640);
	const link = join(dir, "link");
	await symlink(regular, link);
	for (const path of ["", "relative", `${dir}/newline\npath`, `${dir}/nul\0path`, join(dir, "missing"), dir, link, badMode]) {
		assert.throws(() => loadRoleTools(path), /PI_SUBAGENT_PROCESS_LEASE/);
	}
	const getuid = process.getuid;
	if (!getuid) return;
	const currentUid = getuid();
	process.getuid = () => currentUid === 0 ? 1 : 0;
	try {
		assert.throws(() => loadRoleTools(regular), /PI_SUBAGENT_PROCESS_LEASE/);
	} finally {
		process.getuid = getuid;
	}
});

async function environment(run: (agentDir: string) => Promise<void>): Promise<void> {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-subagent-test-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousActivePi = process.env.PI_CODING_AGENT;
	const previousScript = process.argv[1];
	const previousTitle = process.title;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_CODING_AGENT = "true";
	process.title = "pi";
	try {
		await mkdir(join(agentDir, "config", "pi-task-models"), { recursive: true });
		await writeFile(join(agentDir, "config", "pi-task-models", "config.json"), JSON.stringify({
			profiles: {
				fast: { primary: { model: "test/text-model", thinkingLevel: "low" } },
				balanced: { primary: { model: "test/text-model", thinkingLevel: "low" } },
			},
		}));
		const defaultRunner = join(agentDir, "fake-pi-default.mjs");
		await writeFile(defaultRunner, "");
		process.argv[1] = defaultRunner;
		await run(agentDir);
	} finally {
		process.argv[1] = previousScript;
		process.title = previousTitle;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousActivePi === undefined) delete process.env.PI_CODING_AGENT;
		else process.env.PI_CODING_AGENT = previousActivePi;
		await rm(agentDir, { recursive: true, force: true });
	}
}

const model = {
	provider: "test",
	id: "text-model",
	name: "Text Model",
	api: "openai-responses",
	baseUrl: "https://example.test",
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 10_000,
	reasoning: true,
	thinkingLevelMap: { off: "none", low: "low", high: "high" },
} as const;

function harness(options: {
	ui?: boolean;
	skills?: Array<{ name: string; path: string }>;
	onGetCommands?: () => void;
	onAppendEntry?: (customType: string, data: any) => void;
	trusted?: boolean;
	availableModels?: any[];
	currentModel?: any;
	scopedModels?: any[];
	cwd?: string;
	sendMessageError?: Error;
	lsof?: (args: string[]) => Promise<any>;
	unsaved?: boolean;
	herdr?: (args: string[], options?: { signal?: AbortSignal; timeout?: number }) => Promise<any>;
} = {}) {
	let tool: Tool | undefined;
	const tools = new Map<string, Tool>();
	let widget: { render: (width: number) => string[] } | undefined;
	let messageRenderer: ((...args: any[]) => { render: (width: number) => string[] }) | undefined;
	let renders = 0;
	const notifications: Array<{ message: string; type: string }> = [];
	const sentMessages: Array<{ message: any; options: any }> = [];
	let sessionEntries: any[] = [];
	let sessionId = "test-session";
	const sessionRoot = join(process.env.PI_CODING_AGENT_DIR ?? tmpdir(), randomUUID());
	const handlers = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, { handler: (...args: any[]) => any }>();
	const tui = { requestRender: () => { renders++; } };
	const theme = { fg: (_color: string, value: string) => value };
	const api = {
		events: createEventBus(),
		on(event: string, handler: (...args: any[]) => any) {
			const previous = handlers.get(event);
			handlers.set(event, (...args) => {
				const failed = (error: unknown) => {
					if (event !== "session_start") throw error;
					notifications.push({ message: String(error), type: "error" }); // Native Pi reports lifecycle errors and continues.
				};
				let result: any;
				try { result = previous?.(...args); } catch (error) { failed(error); }
				const next = (value: any) => value?.block || value?.cancel ? value : handler(...args);
				return result instanceof Promise ? result.then(next, (error) => { failed(error); return next(undefined); }) : next(result);
			});
		},
		exec(command: string, args: string[], execOptions?: { cwd?: string; signal?: AbortSignal; timeout?: number }) {
			if (command === "lsof" && options.lsof) return options.lsof(args);
			if (command === "herdr" && options.herdr) return options.herdr(args, execOptions);
			return new Promise((resolve) => {
				execFile(command, args, execOptions, (error, stdout, stderr) => resolve({
					stdout: String(stdout),
					stderr: String(stderr),
					code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
					killed: Boolean(error && "killed" in error && error.killed),
				}));
			});
		},
		registerTool(candidate: Tool) {
			if (candidate.name !== "delegate_task") {
				tools.set(candidate.name, candidate);
				return;
			}
			const directInput = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) && !("mode" in value)
				? { mode: "direct", ...value }
				: value;
			const wrapped: Tool = {
				...candidate,
				prepareArguments: candidate.prepareArguments
					? (value) => candidate.prepareArguments!(directInput(value))
					: undefined,
				execute: (toolCallId, params, ...rest) => candidate.execute(toolCallId, directInput(params), ...rest),
			};
			tools.set(candidate.name, wrapped);
			tool = wrapped;
		},
		registerMessageRenderer(customType: string, renderer: typeof messageRenderer) {
			if (customType === "subagent-direct-result") messageRenderer = renderer;
		},
		registerEntryRenderer() {},
		appendEntry(customType: string, data: unknown) {
			options.onAppendEntry?.(customType, data);
			sessionEntries.push({ id: `entry-${sessionEntries.length}`, type: "custom", customType, data });
		},
		sendMessage(message: any, deliveryOptions: any) {
			if (options.sendMessageError) throw options.sendMessageError;
			sentMessages.push({ message, options: deliveryOptions });
		},
		registerCommand(name: string, candidate: { handler: (...args: any[]) => any }) { commands.set(name, candidate); },
		getCommands() {
			options.onGetCommands?.();
			return (options.skills ?? []).map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.name,
				source: "skill" as const,
				sourceInfo: { path: skill.path, source: "test", scope: "user" as const, origin: "top-level" as const },
			}));
		},
	} as unknown as ExtensionAPI;
	subagentExtension(api);
	const ctx = {
		cwd: options.cwd ?? "/tmp",
		model: options.currentModel ?? model,
		thinkingLevel: "low",
		hasUI: options.ui ?? false,
		isProjectTrusted: () => options.trusted ?? true,
		modelRegistry: { getAvailable: () => options.availableModels ?? [model] },
		scopedModels: options.scopedModels ?? [],
		sessionManager: { getBranch: () => sessionEntries, getEntries: () => [{ type: "message", id: "user", message: { role: "user" } }, ...sessionEntries], getSessionId: () => sessionId, getSessionFile: () => options.unsaved ? undefined : `${sessionRoot}-${sessionId}.jsonl` },
		ui: {
			notify: (message: string, type: string) => notifications.push({ message, type }),
			setWidget: (key: string, content: any) => {
				if (key === "subagent-status") widget = typeof content === "function" ? content(tui, theme) : undefined;
			},
		},
	} as unknown as ExtensionContext;
	return {
		pendingResult(sessionId = ctx.sessionManager.getSessionId()) {
			const query = { sessionId, pending: false };
			api.events.emit("pi-subagent:pending-result", query);
			return query.pending;
		},
		get tool() { return tool!; },
		tools,
		get widget() { return widget; },
		get renders() { return renders; },
		renderMessage(message: any, expanded = false) {
			assert.ok(messageRenderer, "direct result renderer was not registered");
			return messageRenderer(message, { expanded, outputPad: 0 }, theme).render(120).join("\n");
		},
		notifications,
		sentMessages,
		get sessionEntries() { return sessionEntries; },
		switchBranch() { sessionEntries = []; },
		restoreBranch(entries: any[]) { sessionEntries = entries; },
		switchSession() { sessionId = "new-session"; sessionEntries = []; },
		ctx,
		handlers,
		commands,
	};
}

test("registered tools have object roots and preserve closed union validation", async () => {
	await environment(async () => {
		const app = harness();
		for (const tool of app.tools.values()) {
			const schema = tool.parameters as { type?: string; properties?: unknown; anyOf?: unknown; oneOf?: unknown };
			assert.equal(schema.type, "object", tool.name);
			assert.ok(schema.properties, tool.name);
			assert.equal(schema.anyOf, undefined, tool.name);
			assert.equal(schema.oneOf, undefined, tool.name);
		}
		const inputs = [
			["delegate_task", { mode: "direct", role: "worker", name: "Inspect", task: "Inspect the patch.", access: "read" }, "mode"],
		] as const;
		for (const [name, input, discriminant] of inputs) {
			const validator = Compile(JSON.parse(JSON.stringify(app.tools.get(name)!.parameters)));
			assert.ok(validator.Check(input), name);
			assert.equal(validator.Check({ ...input, extra: true }), false, name);
			assert.equal(validator.Check({ ...input, [discriminant]: "unknown" }), false, name);
			const missingDiscriminant: Record<string, unknown> = { ...input };
			delete missingDiscriminant[discriminant];
			assert.equal(validator.Check(missingDiscriminant), false, name);
		}
		const isolated = { mode: "isolated", id: "request-one", goal: "Inspect the change", tasks: [{
			id: "task-one", kind: "text", role: "scout", modelClass: "fast", requirements: "Inspect",
			deliverable: "Report", dependsOn: [], contextFrom: [],
		}] };
		assert.ok(!Compile(JSON.parse(JSON.stringify(app.tools.get("delegate_task")!.parameters))).Check(isolated));
		assert.equal(app.tools.get("delegate_task")!.exposure, "model-only");
		assert.throws(() => app.tools.get("delegate_task")!.prepareArguments!({ mode: "isolated", id: "request-one" }), /Isolated delegation is retired/);
	});
});

async function recoverDirect(app: ReturnType<typeof harness>, reference = ""): Promise<void> {
	let shown = false;
	app.ctx.hasUI = true;
	app.ctx.ui.select = async (_title: string, choices: string[]) => {
		if (shown) return undefined;
		shown = true;
		return choices.find((choice) => choice.startsWith("  ") && choice.includes(reference));
	};
	await app.commands.get("subagent")!.handler("", app.ctx);
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for test state.");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function writeWorkerRole(agentDir: string): Promise<void> {
	await mkdir(join(agentDir, "config", "pi-subagent"), { recursive: true });
	await writeFile(join(agentDir, "config", "pi-subagent", "worker.md"), `---
name: worker
description: Does bounded work
tools: [read, write]
extensions: []
skills: []
---
Do bounded work.
`);
}

async function nativeEnvironment(run: (agentDir: string) => Promise<void>) {
	const previous = process.env.HERDR_ENV;
	delete process.env.HERDR_ENV;
	try {
		await environment(async (agentDir) => {
			await writeWorkerRole(agentDir);
			await writeFile(process.argv[1]!, `import { appendFileSync, fstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { corrected, dependentAnswer } from ${JSON.stringify(new URL("./fixtures/prerequisite-answers.ts", import.meta.url).href)};
const args = process.argv.slice(2);
const file = args[args.indexOf("--session") + 1];
const prompt = args.at(-1);
const id = Math.random().toString(16).slice(2);
let answer = prompt.includes("large-answer") ? "x".repeat(6000) : prompt.includes("second-step") ? (prompt.includes("first-answer") ? "chain-ok" : "missing-previous") : "first-answer";
if (prompt.includes("report-budget")) { const { maxTurns, maxMs, maxTokens } = JSON.parse(process.env.PI_SUBAGENT_EXECUTION_BUDGET); answer = JSON.stringify({ maxTurns, maxMs, maxTokens }); }
if (prompt.includes("Return exactly one JSON object") && !prompt.includes("Declared access: write") && !prompt.includes("return a plain answer")) answer = JSON.stringify({ outcome: prompt.includes("graph-failure") ? "failed" : "succeeded", answer: prompt.includes("graph-dependent") ? (prompt.includes("first-answer") && prompt.includes("<prerequisite-evidence-json>") ? "evidence received" : "missing evidence") : "first-answer" });
if (prompt.startsWith("Task: establish preliminary")) answer = JSON.stringify({outcome:"succeeded",answer:corrected});
if (prompt.startsWith("Task: report multiplier")) answer = JSON.stringify({outcome:"succeeded",answer:"2"});
if (prompt.startsWith("Task: calculate final")) answer = JSON.stringify({outcome:"succeeded",answer:dependentAnswer(prompt)});
if (prompt.includes("Declared access: write")) answer = prompt.includes("bad-completion") ? "not JSON" : JSON.stringify({ outcome: prompt.includes("failed-completion") ? "failed" : prompt.includes("blocked-completion") ? "blocked" : "succeeded", answer: prompt.includes("null-in-answer") ? "result" + String.fromCharCode(0) : "writer done" });
if (prompt.includes("write-checkout")) { writeFileSync("owned.txt", "changed"); writeFileSync(file + ".lease-fd", String(fstatSync(3, { bigint: true }).ino)); }
if (prompt.includes("correct-marker") && prompt.includes("Correct the definite acceptance failure") && prompt.includes("marker missing")) writeFileSync("marker.txt", "corrected");
if (prompt.includes("show-events")) {
 console.log(JSON.stringify({ type: "message_update", usage: { input: 1200, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 1240, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }));
 console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "file" } }));
}

if (prompt.includes("span-log")) {
 // Barrier: each worker waits until three workers have started, so serial dispatch shows as start, end.
 const spans = ${JSON.stringify(join(agentDir, "spans.log"))};
 appendFileSync(spans, "start\\n");
 for (const deadline = Date.now() + 10000; Date.now() < deadline && readFileSync(spans, "utf8").split("start").length - 1 < 3;) await new Promise(resolve => setTimeout(resolve, 20));
}
if (prompt.includes("delay-worker")) await new Promise(resolve => setTimeout(resolve, 10000));
if (prompt.includes("short-delay")) await new Promise(resolve => setTimeout(resolve, 400));
if (prompt.includes("span-log")) appendFileSync(${JSON.stringify(join(agentDir, "spans.log"))}, "end\\n");
if (prompt.includes("ignored-file")) { writeFileSync(".gitignore", "deps/\\n"); mkdirSync("deps"); writeFileSync("deps/installed.txt", "ignored"); }
if (prompt.includes("commit-worktree") || prompt.includes("dirty-worktree")) writeFileSync("feature-" + id + ".txt", "changed");
if (prompt.includes("conflict-file")) writeFileSync("shared.txt", id);
if (prompt.includes("commit-worktree")) { execFileSync("git", ["add", "-A"]); execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "feat: worktree change"]); }
if (prompt.includes("leftover-worktree")) writeFileSync("leftover-" + id + ".txt", "uncommitted");
appendFileSync(file, JSON.stringify({ type: "message", id, parentId: null, message: { role: "user", content: [{ type: "text", text: prompt }] } }) + "\\n");
appendFileSync(file, JSON.stringify({ type: "message", id: id + "a", parentId: id, message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" } }) + "\\n");
const cacheRead = prompt.includes("correct-marker") ? 100 : 0;
const usage = { input: 11, output: 4, cacheRead, cacheWrite: 0, totalTokens: 15 + cacheRead, cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", usage, content: [{ type: "text", text: answer }], stopReason: "stop" } }));
console.log(JSON.stringify({ type: "agent_settled", aborted: prompt.includes("bad-protocol") ? null : false }));`);
			await run(agentDir);
		});
	} finally { if (previous === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = previous; }
}

test("native direct inline chain retains full answers and passes exact previous text", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const result = await app.tool.execute("native", { mode: "direct", chain: [
			{ role: "worker", name: "First", task: "first-step", access: "read" },
			{ role: "worker", name: "Second", task: "second-step {previous}", access: "read" },
		] }, undefined, undefined, app.ctx);
		assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["succeeded", "succeeded"]);
		assert.match(result.content[0].text, /chain-ok/);
		assert.equal(result.details.sessions.length, 2);
		assert.deepEqual(result.details.sessions.map((session: any) => session.ref), ["D1.1", "D1.2"]);
		assert.match(result.content[0].text, /Worker refs for continueFrom: D1\.1 First · D1\.2 Second/);
		assert.doesNotMatch(result.content[0].text, /session\.jsonl/, "session paths stay out of Main's text");
		const large = await app.tool.execute("large", { mode: "direct", role: "worker", name: "Large", task: "large-answer", access: "read" }, undefined, undefined, app.ctx);
		assert.equal((await readFile(large.details.entries[0].answerFile, "utf8")).length, 6000);
		assert.match(large.content[0].text, /Answer truncated/);
		for (const session of [...result.details.sessions, ...large.details.sessions]) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("new native workflows apply config limits changed after startup", async () => {
	await nativeEnvironment(async (agentDir) => {
		const app = harness();
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const path = join(agentDir, "config", "pi-subagent", "config.json");
		for (const turns of [3, 7]) {
			await writeFile(path, JSON.stringify({ maxSubagents: 1, maxTurns: turns, maxTokens: 100, timeout: { idleMinutes: 1, maxMinutes: turns } }));
			const result = await app.tool.execute(`limits-${turns}`, { role: "worker", name: "Budget", task: "report-budget", access: "read" }, undefined, undefined, app.ctx);
			assert.equal(result.details.entries[0].status, "succeeded");
			assert.deepEqual(JSON.parse(result.details.entries[0].summary), { maxTurns: turns, maxMs: turns * 60_000, maxTokens: 100 });
			await rm(dirname(result.details.sessions[0].sessionFile), { recursive: true, force: true });
		}
	});
});

test("native direct resumes matching Role only after lease scans", async () => {
	await nativeEnvironment(async () => {
		const app = harness({ lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const first = await app.tool.execute("one", { role: "worker", name: "One", task: "first-step", access: "read" }, undefined, undefined, app.ctx);
		const next = await app.tool.execute("two", { role: "worker", name: "Two", task: "second-step first-answer", access: "read", continueFrom: "D1.1" }, undefined, undefined, app.ctx);
		assert.equal(next.details.sessions[0].sessionFile, first.details.sessions[0].sessionFile);
		assert.equal(next.details.entries[0].status, "succeeded");
		await rm(dirname(first.details.sessions[0].sessionFile), { recursive: true, force: true });
	});
});

test("native writers hold competing admission, run serially, report changes, and release after lease proof", async (t) => {
	await nativeEnvironment(async () => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-writer-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		execFileSync("git", ["init", "-q", cwd]);
		let scans = 0;
		const app = harness({ cwd, lsof: async () => { scans++; return { code: 1, stdout: "", stderr: "", killed: false }; } });
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", tasks: [
			{ role: "worker", name: "First", task: "short-delay write-checkout", access: "write", paths: ["owned.txt"] },
			{ role: "worker", name: "Second", task: "second writer", access: "write" },
		] };
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "writers", toolName: "delegate_task", input: params }, app.ctx), undefined);
		await app.tool.execute("writers", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "writers" });
		await waitFor(() => app.sessionEntries.some(({ customType }) => customType === "subagent-direct-native"));
		assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "competing", toolName: "edit", input: {} }, app.ctx)).block, true);
		assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "competing-writer", toolName: "delegate_task", input: params }, app.ctx)).block, true);
		assert.equal(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-native").length, 1);
		const intent = app.sessionEntries.findIndex(({ customType, data }) => customType === "subagent-direct-admission" && data.resources?.some((item: any) => item.kind === "native-intent"));
		const saved = app.sessionEntries.findIndex(({ customType }) => customType === "subagent-direct-native");
		assert.ok(intent >= 0 && intent < saved, "writer intent is recorded before launch");
		await waitFor(() => app.sentMessages.length === 1);
		// Main's own release after a restart depends on the lease held from spawn and the saved worker PID.
		const resources = app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-admission").at(-1)!.data.resources;
		const first = resources.find((item: any) => item.kind === "native-intent");
		assert.equal(first.spawnLease, true);
		assert.ok(resources.some((item: any) => item.kind === "native-process" && item.entryId === first.entryId && item.leasePath === first.leasePath && Number.isSafeInteger(item.pid) && Number.isSafeInteger(item.spawnedAt)));
		assert.equal(await readFile(`${first.sessionFile}.lease-fd`, "utf8"), first.leaseIdentity.inode, "the worker holds its lease on descriptor 3 from spawn");
		const result = app.sentMessages[0]!.message.details;
		assert.deepEqual(result.entries.map((entry: any) => entry.status), ["succeeded", "succeeded"]);
		assert.deepEqual(result.entries[0].checkout.report.paths, [{ path: "owned.txt" }]);
		assert.ok(scans >= 8, "each exited worker must pass two scans before subsequent work and release");
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after", toolName: "edit", input: {} }, app.ctx), undefined);
		const receipt = app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-admission").at(-1)!.data;
		assert.equal(receipt.release, "proved");
		for (const session of result.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("a proved-stopped failed writer releases admission; an uncertain lease keeps it until guarded local cleanup", async () => {
	await nativeEnvironment(async () => {
		for (const failure of ["bad-completion", "failed-completion", "uncertain-lease", "bad-protocol"]) {
			let uncertain = failure === "uncertain-lease";
			const app = harness({ lsof: async () => uncertain ? { code: 2, stdout: "", stderr: "scan failed", killed: false } : { code: 1, stdout: "", stderr: "", killed: false } });
			await app.handlers.get("session_start")!({}, app.ctx);
			const params = { mode: "direct", tasks: [
				{ role: "worker", name: "First", task: failure, access: "write" },
				{ role: "worker", name: "Never", task: "must not launch", access: "write" },
			] };
			await app.handlers.get("tool_call")!({ toolCallId: "writer", toolName: "delegate_task", input: params }, app.ctx);
			await app.tool.execute("writer", params, undefined, undefined, app.ctx);
			app.handlers.get("tool_result")!({ toolCallId: "writer" });
			await waitFor(() => app.sentMessages.length === 1);
			assert.deepEqual(app.sentMessages[0]!.message.details.entries.map((entry: any) => entry.status), ["rejected", "skipped"]);
			const details = app.sentMessages[0]!.message.details;
			assert.equal(details.entries[0].tokens, 15);
			assert.equal(details.entries[0].cost, 0.03);
			assert.equal(details.cost, 0.03);
			assert.equal(details.entries[1].tokens, undefined);
			assert.equal(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-native").length, 1);
			if (!uncertain) {
				assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "released", toolName: "edit", input: {} }, app.ctx), undefined, `${failure}: a proved-stopped failed writer must not keep the checkout`);
				assert.equal(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-admission").at(-1)!.data.release, "proved");
				assert.doesNotMatch(app.sentMessages[0]!.message.content, /termination unproved/);
				for (const session of details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
				continue;
			}
			const held = await app.handlers.get("tool_call")!({ toolCallId: "blocked", toolName: "edit", input: {} }, app.ctx);
			assert.equal(held.block, true);
			assert.match(held.reason, /whatever path or project its input names/, "the block must state that it covers every Main tool, not only the named checkout");
			const original = app.ctx.sessionManager.getBranch;
			const cancel = { mode: "cancel", id: app.sentMessages[0]!.message.details.taskId };
			app.ctx.sessionManager.getBranch = () => [];
			app.handlers.get("session_tree")!({}, app.ctx);
			await assert.rejects(app.tool.execute("foreign", cancel, undefined, undefined, app.ctx), /locally owned workflow/);
			app.ctx.sessionManager.getBranch = original;
			app.handlers.get("session_tree")!({}, app.ctx);
			let menu = 0;
			app.ctx.hasUI = true;
			app.ctx.ui.select = async (_title, choices) => menu++ === 0 ? choices.find((choice) => choice.startsWith("  "))
				: menu === 2 ? choices.find((choice) => choice.startsWith("Close/cancel")) : undefined;
			await app.commands.get("subagent")!.handler("", app.ctx);
			assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "still-blocked", toolName: "edit", input: {} }, app.ctx)).block, true);
			uncertain = false; menu = 0;
			await app.commands.get("subagent")!.handler("", app.ctx);
			assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "released", toolName: "edit", input: {} }, app.ctx), undefined);
			for (const session of app.sentMessages[0]!.message.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
		}
	});
});

test("native last writer that reports blocked completes and releases admission after lease proof", async () => {
	await nativeEnvironment(async () => {
		const app = harness({ lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", tasks: [
			{ role: "worker", name: "First", task: "first write", access: "write" },
			{ role: "worker", name: "Second", task: "blocked-completion", access: "write" },
		] };
		await app.handlers.get("tool_call")!({ toolCallId: "writer", toolName: "delegate_task", input: params }, app.ctx);
		await app.tool.execute("writer", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "writer" });
		await waitFor(() => app.sentMessages.length === 1);
		assert.deepEqual(app.sentMessages[0]!.message.details.entries.map((entry: any) => entry.status), ["succeeded", "rejected"]);
		assert.match(app.sentMessages[0]!.message.content, /reported blocked/);
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after", toolName: "edit", input: {} }, app.ctx), undefined, "a proved-stopped blocked writer must not keep the checkout");
		for (const session of app.sentMessages[0]!.message.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("a write request with a read-only Role is refused before admission", async () => {
	await nativeEnvironment(async (agentDir) => {
		await writeFile(join(agentDir, "config", "pi-subagent", "looker.md"), "---\nname: looker\ndescription: Looks only\ntools: [read, grep]\nextensions: []\nskills: []\n---\nLook.\n");
		const app = harness();
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "looker", name: "Look", task: "change a file", access: "write" };
		await assert.rejects(app.tool.execute("writer", params, undefined, undefined, app.ctx), /only read tools .*cannot use access "write"/);
		assert.equal(app.sentMessages.length, 0);
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "edit", toolName: "edit", input: {} }, app.ctx), undefined);
	});
});

test("native cleanup keeps admission when the session scope changes during lease inspection", async () => {
	await nativeEnvironment(async () => {
		let app: ReturnType<typeof harness>;
		let changed = false;
		app = harness({ lsof: async () => {
			if (!changed) { changed = true; await app.handlers.get("session_tree")!({}, app.ctx); }
			return { code: 1, stdout: "", stderr: "", killed: false };
		} });
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "worker", name: "Scope", task: "failed-completion", access: "write" };
		await app.handlers.get("tool_call")!({ toolCallId: "scope", toolName: "delegate_task", input: params }, app.ctx);
		await app.tool.execute("scope", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "scope" });
		await waitFor(() => app.sentMessages.length === 1);
		assert.equal(changed, true, "the automatic release inspected the lease");
		assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "blocked", toolName: "edit", input: {} }, app.ctx)).block, true);
		assert.notEqual(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-admission").at(-1)!.data.state, "released");
		for (const session of app.sentMessages[0]!.message.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("native local cleanup terminates an exact live lease holder before release", { timeout: 30_000 }, async (t) => {
	await nativeEnvironment(async () => {
		const app = harness();
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "worker", name: "Holder", task: "short-delay", access: "write" };
		await app.handlers.get("tool_call")!({ toolCallId: "holder", toolName: "delegate_task", input: params }, app.ctx);
		await app.tool.execute("holder", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "holder" });
		await waitFor(() => app.sessionEntries.some(({ customType }) => customType === "subagent-direct-native"));
		const session = app.sessionEntries.find(({ customType }) => customType === "subagent-direct-native")!.data;
		const child = spawn(process.execPath, ["-e", 'require("node:fs").openSync(process.argv[1], "r"); console.log("ready"); setInterval(() => {}, 1000)', session.leasePath], { stdio: ["ignore", "pipe", "pipe"] });
		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; await rm(dirname(session.sessionFile), { recursive: true, force: true }); });
		await new Promise<void>((resolve, reject) => { child.once("error", reject); child.stdout.once("data", () => resolve()); });
		await waitFor(() => app.sentMessages.length === 1);
		assert.equal(app.sentMessages[0]!.message.details.entries[0].status, "rejected");
		assert.match(app.sentMessages[0]!.message.content, /lease still has process holders/);
		assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "blocked", toolName: "edit", input: {} }, app.ctx)).block, true);
		let menu = 0;
		app.ctx.hasUI = true;
		app.ctx.ui.select = async (_title, choices) => menu++ === 0 ? choices.find((choice) => choice.startsWith("  "))
			: menu === 2 ? choices.find((choice) => choice.startsWith("Close/cancel")) : undefined;
		await app.commands.get("subagent")!.handler("", app.ctx);
		await exited;
		assert.equal(child.signalCode, "SIGTERM");
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after", toolName: "edit", input: {} }, app.ctx), undefined);
	});
});

test("standalone native Pi performs an authorized write and releases its journal", { timeout: 30_000 }, async (t) => {
	await nativeEnvironment(async (agentDir) => {
		await writeFile(join(agentDir, "config", "pi-subagent", "worker.md"), `---\nname: worker\ndescription: Writer\ntools: [bash]\nextensions: []\nskills: []\n---\nExecute the authorized command.\n`);
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-real-writer-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		execFileSync("git", ["init", "-q", cwd]);
		const requests: any[] = [];
		const server = createServer(async (request, response) => {
			let body = "";
			for await (const chunk of request) body += chunk;
			const input = JSON.parse(body); requests.push(input);
			const used = input.messages.some((message: any) => message.role === "tool");
			const delta = used ? { content: JSON.stringify({ outcome: "succeeded", answer: "Wrote owned.txt." }) }
				: { tool_calls: [{ index: 0, id: "write", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf owned > owned.txt" }) } }] };
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 0, model: model.id, choices: [{ index: 0, delta, finish_reason: used ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const address = server.address() as { port: number };
		const nativeModel = { ...model, api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1` };
		await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { test: { api: nativeModel.api, baseUrl: nativeModel.baseUrl, apiKey: "test", models: [{ id: model.id }] } } }));
		process.argv[1] = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
		const app = harness({ cwd, availableModels: [nativeModel], currentModel: nativeModel });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "worker", name: "Write", task: "Write owned.txt", access: "write", paths: ["owned.txt"] };
		await app.handlers.get("tool_call")!({ toolCallId: "real-writer", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("real-writer", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "real-writer" });
		assert.equal(result.details.outcome, "completed", result.content[0].text);
		assert.equal(result.details.recovery, undefined, result.content[0].text);
		assert.equal(await readFile(join(cwd, "owned.txt"), "utf8"), "owned");
		assert.deepEqual(result.details.entries[0].checkout.report.paths, [{ path: "owned.txt" }]);
		assert.match(await readFile(result.details.sessions[0].sessionFile, "utf8"), /"role":"toolResult"/);
		assert.equal(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-admission").at(-1)!.data.release, "proved");
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after", toolName: "edit", input: {} }, app.ctx), undefined);
		assert.equal(requests.length, 2);
		await rm(dirname(result.details.sessions[0].sessionFile), { recursive: true, force: true });
	});
});

async function committedRepository(t: { after: (fn: () => Promise<void>) => void }) {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-worktree-")));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
	git("init", "-q");
	// Pi's own commits (leftovers, cherry-picks) use the repository identity.
	for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) git("config", key!, value!);
	await writeFile(join(cwd, "base.txt"), "base");
	git("add", "base.txt");
	git("commit", "-qm", "base");
	return { cwd, git, head: git("rev-parse", "HEAD") };
}

test("worktree writers run in parallel, commit leftovers, and integrate into Main's checkout", { timeout: 30_000 }, async (t) => {
	await nativeEnvironment(async (agentDir) => {
		const { cwd, git, head } = await committedRepository(t);
		const app = harness({ cwd, lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", isolation: "worktree", tasks: [
			{ role: "worker", name: "One", task: "commit-worktree span-log ignored-file", access: "write" },
			{ role: "worker", name: "Two", task: "commit-worktree span-log", access: "write" },
			{ role: "worker", name: "Reader", task: "span-log", access: "read" },
			{ role: "worker", name: "Dirty", task: "dirty-worktree", access: "write" },
			{ role: "worker", name: "Leftover", task: "commit-worktree leftover-worktree", access: "write" },
			{ role: "worker", name: "Next", task: "commit-worktree", access: "write", dependsOn: ["One"] },
			{ role: "worker", name: "Idle", task: "no change", access: "write" },
		] };
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "worktrees", toolName: "delegate_task", input: params }, app.ctx), undefined);
		const result = await app.tool.execute("worktrees", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "worktrees" });
		const text = result.content[0].text;
		const entries = result.details.entries;
		assert.deepEqual(entries.map((entry: any) => entry.status), ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "rejected"], text);
		const spans = (await readFile(join(agentDir, "spans.log"), "utf8")).trim().split("\n");
		assert.deepEqual(spans.slice(0, 3), ["start", "start", "start"], "both worktree writers and the reader overlap");
		for (const entry of [entries[0], entries[1], entries[3], entries[4], entries[5]]) {
			assert.equal(entry.worktree.integration.integrated, true, text);
			assert.equal(existsSync(entry.worktree.path), false, "an integrated worktree is removed");
			assert.equal(git("branch", "--list", entry.worktree.branch), "", "an integrated branch is deleted");
		}
		assert.ok(text.includes("Integrated 1 commit(s) into Main's checkout"), text);
		assert.ok(text.includes("Worktree and branch removed."), text);
		assert.match(entries[3].worktree.autoCommit, /^[0-9a-f]{40}$/, "Pi commits a writer's uncommitted changes");
		assert.equal(entries[4].worktree.commits, 2, "leftovers become a second commit");
		assert.equal(git("rev-list", "--count", `${head}..HEAD`), "6", "Main receives every succeeded writer's commits");
		assert.match(git("log", "--format=%s", `${head}..HEAD`), /chore\(subagent\): commit remaining work for dirty/);
		assert.equal(git("status", "--porcelain", "--untracked-files=all"), "", "Main's checkout stays clean");
		const next = entries[5].worktree;
		assert.equal(git("rev-list", "--count", `${head}..${next.baseCommit}`), "1", "a dependent writer starts from its prerequisite writer's branch");
		const idle = entries[6];
		assert.ok(text.includes(`Worktree writer made no change in ${idle.worktree.path} (branch ${idle.worktree.branch})`), text);
		assert.ok(existsSync(join(idle.worktree.path, ".git")), "a rejected worktree is retained");
		assert.equal(app.sessionEntries.some(({ customType }) => customType === "subagent-direct-admission"), false, "worktree writers hold no checkout admission");
		const records = app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-native").map(({ data }) => data);
		assert.match(await readFile(records.find((record) => record.worktree)!.sessionFile, "utf8"), /Worktree writer: you work in a fresh Git worktree/);
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after", toolName: "edit", input: {} }, app.ctx), undefined);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("a conflicting worktree branch is aborted and left for Main", { timeout: 30_000 }, async (t) => {
	await nativeEnvironment(async () => {
		const { cwd, git, head } = await committedRepository(t);
		const app = harness({ cwd, lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", isolation: "worktree", tasks: [
			{ role: "worker", name: "First", task: "commit-worktree conflict-file", access: "write" },
			{ role: "worker", name: "Second", task: "commit-worktree conflict-file", access: "write" },
		] };
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "conflict", toolName: "delegate_task", input: params }, app.ctx), undefined);
		const result = await app.tool.execute("conflict", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "conflict" });
		const text = result.content[0].text;
		const integrations = result.details.entries.map((entry: any) => entry.worktree.integration);
		assert.deepEqual(integrations.map((item: any) => item.integrated).sort(), [false, true], text);
		const kept = result.details.entries.find((entry: any) => !entry.worktree.integration.integrated).worktree;
		assert.match(kept.integration.reason, /cherry-pick conflicted in shared\.txt; aborted/);
		assert.ok(text.includes(`Integrate: git cherry-pick ${kept.baseCommit}..${kept.branch}`), text);
		assert.ok(existsSync(join(kept.path, ".git")), "the conflicting worktree is retained");
		assert.equal(git("rev-list", "--count", `${head}..HEAD`), "1");
		assert.equal(git("status", "--porcelain", "--untracked-files=all"), "", "the aborted cherry-pick leaves Main clean");
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("a running worktree writer does not refuse a checkout writer request", { timeout: 30_000 }, async (t) => {
	await nativeEnvironment(async () => {
		const { cwd, head } = await committedRepository(t);
		const app = harness({ cwd, lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", isolation: "worktree", role: "worker", name: "Slow", task: "commit-worktree short-delay", access: "write" };
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "worktree", toolName: "delegate_task", input: params }, app.ctx), undefined);
		const started = await app.tool.execute("worktree", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "worktree" });
		assert.match(started.content[0].text, /Native direct worktree write started/);
		await waitFor(() => app.sessionEntries.some(({ customType }) => customType === "subagent-direct-native"));
		const checkoutWriter = { mode: "direct", role: "worker", name: "Checkout", task: "write here", access: "write" };
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "checkout", toolName: "delegate_task", input: checkoutWriter }, app.ctx), undefined);
		app.handlers.get("tool_result")!({ toolCallId: "checkout" });
		assert.equal(app.sentMessages.length, 0, "the worktree writer is still running");
		await waitFor(() => app.sentMessages.length === 1);
		const details = app.sentMessages[0]!.message.details;
		assert.equal(details.entries[0].status, "succeeded", app.sentMessages[0]!.message.content);
		assert.equal(details.entries[0].worktree.baseCommit, head);
		for (const session of details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("native direct sends one session-bound follow-up and cancels on shutdown", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		await app.handlers.get("session_start")!({}, app.ctx);
		const started = await app.tool.execute("async", { role: "worker", name: "Inspect", task: "first-step", access: "read" }, undefined, undefined, app.ctx);
		assert.match(started.content[0].text, /Native direct read started/);
		await waitFor(() => app.sentMessages.length === 1);
		assert.match(app.sentMessages[0].message.content, /first-answer/);
		assert.match(app.renderMessage(app.sentMessages[0].message), /Inspect worker sessions with \/subagent/);
		const sessions = app.sentMessages[0].message.details.sessions;
		await app.tool.execute("cancel", { role: "worker", name: "Wait", task: "delay-worker", access: "read" }, undefined, undefined, app.ctx);
		await waitFor(() => app.sessionEntries.some((entry) => entry.customType === "subagent-direct-native" && entry.data.taskId !== started.details.taskId));
		await app.handlers.get("session_shutdown")!({}, app.ctx);
		assert.equal(app.sentMessages.length, 1);
		for (const entry of app.sessionEntries.filter((item) => item.customType === "subagent-direct-native")) await rm(dirname(entry.data.sessionFile), { recursive: true, force: true });
		assert.equal(sessions.length, 1);
	});
});

test("native independent requests batch terminal results while a sibling remains live", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		app.ctx.mode = "rpc";
		await app.handlers.get("session_start")!({}, app.ctx);
		app.handlers.get("turn_start")!({}, app.ctx);
		const requests = [
			{ name: "Complete", task: "first-step" },
			{ name: "Failure", task: "bad-protocol" },
			{ name: "Still running", task: "delay-worker" },
		];
		for (const [index, request] of requests.entries()) await app.tool.execute(`batch-${index}`, { role: "worker", ...request, access: "read" }, undefined, undefined, app.ctx);
		const directory = `${app.ctx.sessionManager.getSessionFile()}.subagent-outbox`;
		await waitFor(() => { try { return readdirSync(directory).filter((file) => file.endsWith(".json")).length === 2; } catch { return false; } });
		assert.equal(app.sentMessages.length, 0);
		assert.equal(app.pendingResult(), true);
		app.handlers.get("turn_end")!({}, app.ctx);
		assert.equal(app.sentMessages.length, 1);
		const message = app.sentMessages[0]!.message;
		assert.deepEqual(message.details.completions.map((item: any) => [item.details.entries[0].name, item.details.outcome]).sort(), [["Complete", "completed"], ["Failure", "failed"]]);
		assert.match(app.renderMessage(message), /Complete/);
		assert.match(app.renderMessage(message), /Failure/);
		assert.match(app.renderMessage(message, true), /first-answer/);
		app.sessionEntries.push({ id: "batch-receipt", type: "custom_message", customType: "subagent-direct-result", details: message.details });
		let seen: string[] = [];
		app.ctx.hasUI = true;
		app.ctx.ui.select = async (_title, choices) => { seen.push(...choices); return choices.find((choice) => choice.includes("Completed / history")); };
		await app.commands.get("subagent")!.handler("", app.ctx);
		assert.ok(seen.some((choice) => choice.includes("D1")));
		assert.ok(seen.some((choice) => choice.includes("D2")));
		await app.handlers.get("session_shutdown")!({}, app.ctx);
		for (const entry of app.sessionEntries.filter((item) => item.customType === "subagent-direct-native")) await rm(dirname(entry.data.sessionFile), { recursive: true, force: true });
	});
});

test("native direct runs real Pi against a local model and persists exact session evidence", { timeout: 30_000 }, async (t) => {
	await nativeEnvironment(async (agentDir) => {
		const requests: any[] = [];
		const server = createServer(async (request, response) => {
			let body = "";
			for await (const chunk of request) body += chunk;
			requests.push(JSON.parse(body));
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 0, model: model.id, choices: [{ index: 0, delta: { content: "native exact answer" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const address = server.address() as { port: number };
		const nativeModel = { ...model, api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1` };
		await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { test: { api: nativeModel.api, baseUrl: nativeModel.baseUrl, apiKey: "test", models: [{ id: model.id }] } } }));
		process.argv[1] = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
		const app = harness({ availableModels: [nativeModel], currentModel: nativeModel,
			lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const result = await app.tool.execute("real", { role: "worker", name: "Real Pi", task: "Return a short answer", access: "read" }, undefined, undefined, app.ctx);
		assert.equal(result.details.outcome, "completed", result.content[0].text);
		assert.match(result.content[0].text, /native exact answer/);
		assert.match(await readFile(result.details.sessions[0].sessionFile, "utf8"), /native exact answer/);
		assert.equal(requests.length, 1);
		assert.match(JSON.stringify(requests[0].messages), /Declared access: read/);
		const continued = await app.tool.execute("real-followup", { role: "worker", name: "Follow up", task: "Continue the earlier answer", access: "read", continueFrom: "D1.1" }, undefined, undefined, app.ctx);
		assert.equal(continued.details.outcome, "completed", continued.content[0].text);
		assert.equal(continued.details.sessions[0].sessionFile, result.details.sessions[0].sessionFile);
		assert.match(JSON.stringify(requests[1].messages), /native exact answer/);
		await rm(dirname(result.details.sessions[0].sessionFile), { recursive: true, force: true });
	});
});

test("native parallel preserves order and rejects continuation while a lease is held", async () => {
	await nativeEnvironment(async () => {
		let held = false;
		const app = harness({ lsof: async () => held ? { code: 0, stdout: "p123\nf10\n", stderr: "", killed: false } : { code: 1, stdout: "", stderr: "", killed: false } });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const result = await app.tool.execute("parallel", { mode: "direct", tasks: [
			{ role: "worker", name: "One", task: "first-step", access: "read" },
			{ role: "worker", name: "Two", task: "first-step", access: "read" },
		] }, undefined, undefined, app.ctx);
		assert.deepEqual(result.details.entries.map((entry: any) => [entry.name, entry.status]), [["One", "succeeded"], ["Two", "succeeded"]]);
		held = true;
		const blocked = await app.tool.execute("held", { role: "worker", name: "Again", task: "more", access: "read", continueFrom: "D1.1" }, undefined, undefined, app.ctx);
		assert.equal(blocked.details.outcome, "failed");
		assert.match(blocked.content[0].text, /lease still has process holders/);
		assert.equal(blocked.details.sessions.length, 0);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("native direct suppresses an old branch follow-up", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		await app.handlers.get("session_start")!({}, app.ctx);
		await app.tool.execute("old", { role: "worker", name: "Old", task: "short-delay", access: "read" }, undefined, undefined, app.ctx);
		await waitFor(() => app.sessionEntries.some((entry) => entry.customType === "subagent-direct-native"));
		const session = app.sessionEntries.find((entry) => entry.customType === "subagent-direct-native")!.data.sessionFile;
		app.switchBranch();
		app.handlers.get("session_tree")!({}, app.ctx);
		await waitFor(() => { try { return readFileSync(session, "utf8").includes("first-answer"); } catch { return false; } });
		await app.handlers.get("session_shutdown")!({}, app.ctx);
		assert.equal(app.sentMessages.length, 0);
		await rm(dirname(session), { recursive: true, force: true });
	});
});

test("native completion returns to its branch without launching another worker", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		await app.handlers.get("session_start")!({}, app.ctx);
		await app.tool.execute("return", { role: "worker", name: "Return", task: "short-delay", access: "read" }, undefined, undefined, app.ctx);
		await waitFor(() => app.sessionEntries.some((entry) => entry.customType === "subagent-direct-native"));
		const original = app.sessionEntries;
		const session = original.find((entry) => entry.customType === "subagent-direct-native")!.data.sessionFile;
		app.switchBranch();
		app.handlers.get("session_tree")!({}, app.ctx);
		const directory = `${app.ctx.sessionManager.getSessionFile()}.subagent-outbox`;
		await waitFor(() => { try { return readdirSync(directory).some((file) => file.endsWith(".json")); } catch { return false; } });
		assert.equal(app.sentMessages.length, 0);
		app.restoreBranch(original);
		app.handlers.get("session_tree")!({}, app.ctx);
		await waitFor(() => app.sentMessages.length === 1);
		assert.match(app.sentMessages[0]!.message.content, /first-answer/);
		assert.equal(app.sessionEntries.filter((entry) => entry.customType === "subagent-direct-native").length, 1);
		await app.handlers.get("session_shutdown")!({}, app.ctx);
		await rm(dirname(session), { recursive: true, force: true });
	});
});

test("native direct can be cancelled from the subagent menu", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		await app.handlers.get("session_start")!({}, app.ctx);
		await app.tool.execute("menu", { role: "worker", name: "Wait", task: "delay-worker", access: "read" }, undefined, undefined, app.ctx);
		await waitFor(() => app.sessionEntries.some((entry) => entry.customType === "subagent-direct-native"));
		const session = app.sessionEntries.find((entry) => entry.customType === "subagent-direct-native")!.data.sessionFile;
		let menu = 0;
		app.ctx.hasUI = true;
		app.ctx.ui.select = async (_title, choices) => menu++ === 0 ? choices.find((choice) => choice.startsWith("  "))
			: menu === 2 ? choices.find((choice) => choice.startsWith("Close/cancel")) : undefined;
		await app.commands.get("subagent")!.handler("", app.ctx);
		assert.equal(app.pendingResult(), false);
		assert.equal(app.sentMessages.filter(({ message }) => message.customType === "subagent-direct-result").length, 0);
		await rm(dirname(session), { recursive: true, force: true });
	});
});

test("a blocked native read cannot launch its dependent writer", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", chain: [
			{ role: "worker", name: "Read", task: "return a plain answer", access: "read" },
			{ role: "worker", name: "Write", task: "act on {previous}", access: "write" },
		] };
		await app.handlers.get("tool_call")!({ toolCallId: "mixed", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("mixed", params, undefined, undefined, app.ctx);
		assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["rejected", "skipped"]);
		assert.match(result.content[0].text, /JSON completion/);
		assert.equal(result.details.sessions.length, 1);
		assert.match(await readFile(result.details.sessions[0].sessionFile, "utf8"), /Declared access: read/);
		await rm(dirname(result.details.sessions[0].sessionFile), { recursive: true, force: true });
	});
});

test("a writer recovers evidence after a pre-launch append failure and releases without cancel", async () => {
	await nativeEnvironment(async () => {
		let fail = true;
		const app = harness({ onAppendEntry: (kind) => {
			if (kind === "subagent-direct-native" && fail) { fail = false; throw new Error("record unavailable"); }
		} });
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "worker", name: "Check", task: "write", access: "write" };
		await app.handlers.get("tool_call")!({ toolCallId: "writer", toolName: "delegate_task", input: params }, app.ctx);
		const started = await app.tool.execute("writer", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "writer" });
		await waitFor(() => app.sentMessages.length === 1);
		assert.ok(app.sessionEntries.some((entry) => entry.customType === "subagent-direct-native" && entry.data.taskId === started.details.taskId), "the release saves the pending evidence");
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "edit-after", toolName: "edit", input: {} }, app.ctx), undefined);
		for (const entry of app.sessionEntries.filter((item) => item.customType === "subagent-direct-native")) await rm(dirname(entry.data.sessionFile), { recursive: true, force: true });
	});
});

test("a writer releases admission after confirmed process creation failure", async (t) => {
	await nativeEnvironment(async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "subagent-spawn-")));
		t.after(() => rm(root, { recursive: true, force: true }));
		const cwd = join(root, "checkout");
		await mkdir(cwd);
		const app = harness({ cwd, onAppendEntry: (kind) => {
			if (kind === "subagent-direct-native") renameSync(cwd, join(root, "moved"));
		}, lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "worker", name: "Spawn", task: "write", access: "write" };
		await app.handlers.get("tool_call")!({ toolCallId: "spawn", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("spawn", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "spawn" });
		await waitFor(() => app.sentMessages.length === 1);
		assert.equal(app.sentMessages[0].message.details.outcome, "failed");
		assert.match(app.sentMessages[0].message.content, /ENOENT/);
		await mkdir(cwd);
		await assert.rejects(app.tool.execute("close", { mode: "cancel", id: result.details.taskId }, undefined, undefined, app.ctx), /locally owned workflow/, "nothing is left to cancel");
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "edit-after", toolName: "edit", input: {} }, app.ctx), undefined);
		for (const entry of app.sessionEntries.filter((item) => item.customType === "subagent-direct-native")) await rm(dirname(entry.data.sessionFile), { recursive: true, force: true });
	});
});


test("a chain releases admission when the preceding answer cannot enter the next process argument", async () => {
	await nativeEnvironment(async () => {
		const app = harness({ lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", chain: [
			{ role: "worker", name: "First", task: "null-in-answer", access: "write" },
			{ role: "worker", name: "Second", task: "inspect {previous}", access: "write" },
		] };
		await app.handlers.get("tool_call")!({ toolCallId: "chain", toolName: "delegate_task", input: params }, app.ctx);
		const started = await app.tool.execute("chain", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "chain" });
		await waitFor(() => app.sentMessages.length === 1);
		const { details } = app.sentMessages[0].message;
		assert.deepEqual(details.entries.map((entry: any) => entry.status), ["succeeded", "rejected"]);
		assert.match(app.sentMessages[0].message.content, /NUL bytes/);
		assert.equal(started.details.taskId, details.taskId);
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "edit-after", toolName: "edit", input: {} }, app.ctx), undefined);
		for (const session of details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("Herdr direct launches use native Pi in print, JSON, RPC, and quiet sessions", async () => {
	await nativeEnvironment(async () => {
		process.env.HERDR_ENV = "1";
		let herdrCalls = 0;
		try {
			for (const mode of ["print", "json", "rpc", undefined] as const) {
				const app = harness({ herdr: async () => { herdrCalls++; throw new Error("unexpected Herdr call"); } });
				app.ctx.mode = mode as ExtensionContext["mode"];
				await app.handlers.get("session_start")!({}, app.ctx);
				const result = await app.tool.execute(`mode-${mode}`, { role: "worker", name: "Read", task: "first-step", access: "read", wait: true }, undefined, undefined, app.ctx);
				assert.equal(result.details.entries[0].status, "succeeded");
				assert.match(result.content[0].text, /Worker refs for continueFrom: D1\.1 Read/);
				assert.equal(app.widget, undefined);
				await rm(dirname(result.details.sessions[0].sessionFile), { recursive: true, force: true });
				await app.handlers.get("session_shutdown")!({}, app.ctx);
			}
			assert.equal(herdrCalls, 0);
		} finally { delete process.env.HERDR_ENV; }
	});
});

test("native widget displays event metrics and remains width bounded", async () => {
	await nativeEnvironment(async () => {
		const app = harness({ ui: true });
		app.ctx.mode = "tui";
		await app.handlers.get("session_start")!({}, app.ctx);
		await app.tool.execute("widget", { role: "worker", name: "A long task name for display", task: "show-events delay-worker", access: "read" }, undefined, undefined, app.ctx);
		await waitFor(() => app.widget?.render(150).join(" ").includes("pending read") === true);
		const full = app.widget!.render(150).join(" ");
		assert.match(full, /D1\.1.*\[W\].*1\.2k.*pending read/);
		for (const width of [1, 8, 20, 40, 80]) for (const line of app.widget!.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
		const session = app.sessionEntries.find((entry) => entry.customType === "subagent-direct-native")!.data.sessionFile;
		await app.handlers.get("session_shutdown")!({}, app.ctx);
		await rm(dirname(session), { recursive: true, force: true });
	});
});

test("native menu stops one parallel reader and preserves its sibling and saved history", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		app.ctx.mode = "rpc";
		await app.handlers.get("session_start")!({}, app.ctx);
		await app.tool.execute("parallel-stop", { tasks: [
			{ role: "worker", name: "Stop me", task: "delay-worker", access: "read" },
			{ role: "worker", name: "Keep me", task: "short-delay", access: "read" },
		] }, undefined, undefined, app.ctx);
		await waitFor(() => app.sessionEntries.filter((entry) => entry.customType === "subagent-direct-native").length === 2);
		let step = 0;
		app.ctx.hasUI = true;
		app.ctx.ui.select = async (_title, choices) => {
			step++;
			if (step === 1) return choices.find((choice) => choice.includes("D1 · 2 workers"));
			if (step === 2) return choices.find((choice) => choice.includes("Stop this worker: D1.1"));
			return undefined;
		};
		await app.commands.get("subagent")!.handler("", app.ctx);
		await waitFor(() => app.sentMessages.some(({ message }) => message.customType === "subagent-direct-result"));
		const details = app.sentMessages.find(({ message }) => message.customType === "subagent-direct-result")!.message.details;
		assert.deepEqual(details.entries.map((entry: any) => entry.status), ["rejected", "succeeded"]);
		assert.equal(details.sessions.length, 2);
		app.sessionEntries.push({ id: "result", type: "custom_message", customType: "subagent-direct-result", details });
		let menu = 0;
		app.ctx.ui.select = async (_title, choices) => ++menu === 1 ? choices.find((choice) => choice.includes("Completed / history")) : menu === 2 ? choices.find((choice) => choice.includes("D1 · 2 workers")) : undefined;
		await app.commands.get("subagent")!.handler("", app.ctx);
		assert.ok(app.notifications.some(({ message }) => message.includes(details.sessions[0].sessionFile) && message.includes(details.sessions[1].sessionFile)));
		for (const session of details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
		await app.handlers.get("session_shutdown")!({}, app.ctx);
	});
});

test("actual session switch cancels a native worker, carries its identity, and suppresses its result", async () => {
	await nativeEnvironment(async () => {
		const app = harness({ ui: true });
		app.ctx.mode = "tui";
		await app.handlers.get("session_start")!({}, app.ctx);
		await app.tool.execute("switch", { role: "worker", name: "Old", task: "delay-worker", access: "read" }, undefined, undefined, app.ctx);
		await waitFor(() => app.sessionEntries.some((entry) => entry.customType === "subagent-direct-native"));
		const saved = app.sessionEntries.find((entry) => entry.customType === "subagent-direct-native")!.data;
		app.switchSession();
		await app.handlers.get("session_start")!({}, app.ctx);
		assert.equal(app.sessionEntries.filter((entry) => entry.customType === "subagent-direct-native").length, 1);
		assert.equal(app.sessionEntries.find((entry) => entry.customType === "subagent-direct-native")!.data.sessionFile, saved.sessionFile);
		assert.equal(app.sentMessages.length, 0);
		assert.deepEqual(app.widget!.render(100), []);
		await app.handlers.get("session_shutdown")!({}, app.ctx);
		await rm(dirname(saved.sessionFile), { recursive: true, force: true });
	});
});

test("manual collection still checks saved legacy Herdr tab records", async () => {
	await nativeEnvironment(async () => {
		const previous = { env: process.env.HERDR_ENV, workspace: process.env.HERDR_WORKSPACE_ID, pane: process.env.HERDR_PANE_ID };
		Object.assign(process.env, { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "legacy-workspace", HERDR_PANE_ID: "caller" });
		try {
			const cwd = await realpath("/tmp");
			const calls: string[][] = [];
			const app = harness({ cwd, herdr: async (args) => {
				calls.push(args);
				return { code: 1, stdout: "", stderr: JSON.stringify({ error: { code: "tab_not_found" } }), killed: false };
			} });
			await app.handlers.get("session_start")!({}, app.ctx);
			app.sessionEntries.push({ id: "old-tab", type: "custom", customType: "subagent-direct-tab", data: {
				taskId: "old", entryId: "worker", name: "worker", tabId: "old-tab", paneId: "old-pane", turn: "old-turn",
				workspaceId: "legacy-workspace", cwd, sessionFile: "/tmp/old-session", leasePath: "/tmp/old-lease",
			} });
			await app.commands.get("subagent")!.handler("prune", app.ctx);
			assert.ok(calls.some((args) => args[0] === "tab" && args[1] === "get" && args[2] === "old-tab"));
			assert.ok(calls.every((args) => args[1] !== "close"));
			await app.handlers.get("session_shutdown")!({}, app.ctx);
		} finally {
			for (const [key, value] of [["HERDR_ENV", previous.env], ["HERDR_WORKSPACE_ID", previous.workspace], ["HERDR_PANE_ID", previous.pane]] as const) {
				if (value === undefined) delete process.env[key]; else process.env[key] = value;
			}
		}
	});
});


test("native dependency graphs validate before launch and deliver evidence and blocked results", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const item = (name: string, task: string, dependsOn?: string[]) => ({ role: "worker", name, task, access: "read", ...(dependsOn ? { dependsOn } : {}) });
		await assert.rejects(app.tool.execute("invalid", { tasks: [item("One", "work", ["missing"])] }, undefined, undefined, app.ctx), /Unknown dependency/);
		assert.equal(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-native").length, 0);
		const result = await app.tool.execute("graph", { tasks: [
			item("Dependent", "graph-dependent", ["First"]), item("Blocked", "must not launch", ["Failed"]),
			item("First", "first-step"), item("Failed", "graph-failure"), item("Other", "unrelated"),
		] }, undefined, undefined, app.ctx);
		assert.equal(result.details.outcome, "failed");
		assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["succeeded", "blocked", "succeeded", "rejected", "succeeded"]);
		assert.match(result.details.entries[0].summary, /evidence received/);
		assert.match(result.details.entries[1].summary, /Blocked by failed prerequisite\(s\): Failed/);
		assert.equal(result.details.sessions.length, 4);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("live dependent calculates from the saved correction beyond its excerpt", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const result = await app.tool.execute("evidence", { tasks: [
			{ role: "worker", access: "read", name: "Value", task: "establish preliminary and corrected value" },
			{ role: "worker", access: "read", name: "Multiplier", task: "report multiplier" },
			{ role: "worker", access: "read", name: "Calculate", task: "calculate final", dependsOn: ["Value", "Multiplier"] },
		] }, undefined, undefined, app.ctx);
		try { assert.equal(result.details.entries[2].summary, "Calculated 74", result.content[0].text); }
		finally { for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true }); }
	});
});

test("native graph continues an unrelated branch after a proved failure and then releases admission", async () => {
	await nativeEnvironment(async () => {
		const app = harness({ lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", tasks: [
			{ role: "worker", name: "Dependent", task: "never", access: "write", dependsOn: ["Failed"] },
			{ role: "worker", name: "Failed", task: "failed-completion", access: "write" },
			{ role: "worker", name: "Other", task: "write", access: "write" },
		] };
		await app.handlers.get("tool_call")!({ toolCallId: "graph-writer", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("graph-writer", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "graph-writer" });
		assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["blocked", "rejected", "succeeded"]);
		assert.equal(result.details.sessions.length, 2);
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "released", toolName: "edit", input: {} }, app.ctx), undefined);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("native graph stops dispatch when a failed worker cannot prove termination", async () => {
	await nativeEnvironment(async () => {
		const app = harness({ lsof: async () => ({ code: 2, stdout: "", stderr: "scan failed", killed: false }) });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", tasks: [
			{ role: "worker", name: "Failed", task: "failed-completion", access: "write", dependsOn: [] },
			{ role: "worker", name: "Dependent", task: "never", access: "read", dependsOn: ["Failed"] },
			{ role: "worker", name: "Other", task: "never", access: "write", dependsOn: [] },
		] };
		await app.handlers.get("tool_call")!({ toolCallId: "unsafe-graph", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("unsafe-graph", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "unsafe-graph" });
		assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["rejected", "blocked", "skipped"]);
		assert.equal(result.details.sessions.length, 1);
		assert.match(result.content[0].text, /termination unproved/);
		assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "blocked", toolName: "edit", input: {} }, app.ctx)).block, true);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});


test("native acceptance runs real checks and retains distinct correction evidence", { timeout: 60000 }, async (t) => {
	await nativeEnvironment(async () => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-acceptance-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		const app = harness({ cwd });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const check = { executable: process.execPath, args: ["-e", "const fs=require('fs'); fs.fstatSync(3); if (!fs.existsSync('marker.txt')) { console.error('marker missing'); process.exit(7) } if (fs.readFileSync('marker.txt','utf8') !== 'corrected') process.exit(8)"], timeoutMs: 5000 };
		const params = { mode: "direct", role: "worker", name: "Verified", task: "correct-marker", access: "write", verification: { criteria: "marker contains corrected", checks: [check] } };
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "verified", toolName: "delegate_task", input: params }, app.ctx), undefined);
		const result = await app.tool.execute("verified", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "verified" });
		assert.equal(result.details.entries[0].status, "succeeded");
		assert.equal(await readFile(join(cwd, "marker.txt"), "utf8"), "corrected");
		assert.equal(result.details.entries[0].tokens, 230);
		assert.equal(result.details.sessions.length, 2);
		assert.notEqual(result.details.sessions[0].entryId, result.details.sessions[1].entryId);
		assert.notEqual(result.details.sessions[0].sessionFile, result.details.sessions[1].sessionFile);
		const journals = app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-admission");
		assert.equal(journals.at(-1).data.release, "proved");
		assert.deepEqual(journals.at(-1).data.resources.filter((resource: any) => resource.kind === "native-intent").map((resource: any) => resource.entryId), result.details.sessions.map((session: any) => session.entryId));
		await app.handlers.get("session_start")!({}, app.ctx);
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after", toolName: "edit", input: {} }, app.ctx), undefined);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("a zero correction limit rejects the writer and releases admission after proof", async (t) => {
	await nativeEnvironment(async (agentDir) => {
		await writeFile(join(agentDir, "config", "pi-subagent", "config.json"), JSON.stringify({ maxCorrections: 0 }));
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-no-correction-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		const app = harness({ cwd });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "worker", name: "Verify", task: "correct-marker", access: "write", verification: { criteria: "marker exists", checks: [{ executable: process.execPath, args: ["-e", "console.error('marker missing'); process.exit(7)"], timeoutMs: 5000 }] } };
		await app.handlers.get("tool_call")!({ toolCallId: "zero", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("zero", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "zero" });
		assert.equal(result.details.entries[0].status, "rejected");
		assert.match(result.content[0].text, /correction limit reached/);
		assert.equal(result.details.sessions.length, 1);
		assert.equal(result.details.entries[0].tokens, 115);
		await assert.rejects(readFile(join(cwd, "marker.txt")), { code: "ENOENT" });
		assert.equal(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-admission").at(-1).data.release, "proved");
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after-check", toolName: "edit", input: {} }, app.ctx), undefined);
		await rm(dirname(result.details.sessions[0].sessionFile), { recursive: true, force: true });
	});
});

test("two writers share the workflow correction allowance", async (t) => {
	await nativeEnvironment(async () => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-shared-correction-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		const app = harness({ cwd });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const writer = (name: string, command: string) => ({ name, role: "worker", task: "correct-marker", access: "write", verification: { criteria: "marker check", checks: [{ executable: process.execPath, args: ["-e", command], timeoutMs: 5000 }] } });
		const params = { mode: "direct", tasks: [writer("First", "if (!require('fs').existsSync('marker.txt')) { console.error('marker missing'); process.exit(7) }"), writer("Second", "process.exit(9)")] };
		await app.handlers.get("tool_call")!({ toolCallId: "shared", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("shared", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "shared" });
		assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["succeeded", "rejected"]);
		assert.match(result.content[0].text, /correction limit reached/);
		assert.equal(result.details.sessions.length, 3);
		assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after-shared", toolName: "edit", input: {} }, app.ctx), undefined);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("native acceptance never retries twice-failed or uncertain checks", { timeout: 60000 }, async (t) => {
	await nativeEnvironment(async () => {
		for (const uncertainty of ["none", "spawn", "signal"] as const) {
			const uncertain = uncertainty !== "none";
			const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-reject-")));
			t.after(() => rm(cwd, { recursive: true, force: true }));
			const app = harness({ cwd });
			app.ctx.mode = "print";
			await app.handlers.get("session_start")!({}, app.ctx);
			const check = uncertainty === "spawn" ? { executable: join(cwd, "absent"), args: [], timeoutMs: 1000 } : { executable: process.execPath, args: ["-e", uncertainty === "signal" ? "process.kill(process.pid, 'SIGTERM')" : "console.error('still broken');process.exit(9)"], timeoutMs: 5000 };
			const params = { mode: "direct", tasks: [
				{ role: "worker", name: "Reject", task: "do work", access: "write", dependsOn: [], verification: { criteria: "check passes", checks: [check] } },
				{ role: "worker", name: "Other", task: "write-checkout", access: "write", dependsOn: [] },
			] };
			await app.handlers.get("tool_call")!({ toolCallId: "reject", toolName: "delegate_task", input: params }, app.ctx);
			const result = await app.tool.execute("reject", params, undefined, undefined, app.ctx);
			app.handlers.get("tool_result")!({ toolCallId: "reject" });
			assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["rejected", "skipped"]);
			assert.equal(result.details.sessions.length, uncertain ? 1 : 2);
			// An uncertain check outcome permits no correction, but proved process quiescence still releases the checkout.
			assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "after-check", toolName: "edit", input: {} }, app.ctx), undefined, uncertainty);
			if (!uncertain) assert.match(result.content[0].text, /Acceptance failed after one correction/);
			for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
		}
	});
});

test("acceptance timeout and cancellation do not start correction", { timeout: 60000 }, async (t) => {
	await nativeEnvironment(async () => {
		for (const cancel of [false, true]) {
			const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-interrupt-")));
			t.after(() => rm(cwd, { recursive: true, force: true }));
			const app = harness({ cwd });
			app.ctx.mode = "print";
			await app.handlers.get("session_start")!({}, app.ctx);
			const params = { mode: "direct", role: "worker", name: "Interrupt", task: "work", access: "write", verification: {
				criteria: "complete check", checks: [{ executable: process.execPath, args: ["-e", "require('fs').writeFileSync('started','yes');setInterval(()=>{},1000)"], timeoutMs: cancel ? 10000 : 400 }],
			} };
			await app.handlers.get("tool_call")!({ toolCallId: "interrupt", toolName: "delegate_task", input: params }, app.ctx);
			const controller = new AbortController();
			const pending = app.tool.execute("interrupt", params, controller.signal, undefined, app.ctx);
			if (cancel) {
				await waitFor(() => { try { return readFileSync(join(cwd, "started"), "utf8") === "yes"; } catch { return false; } });
				assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "during-check", toolName: "edit", input: {} }, app.ctx)).block, true);
				controller.abort();
				await assert.rejects(pending);
			} else {
				const result = await pending;
				assert.equal(result.details.entries[0].status, "rejected");
				assert.match(result.content[0].text, /timed out/);
			}
			app.handlers.get("tool_result")!({ toolCallId: "interrupt" });
			assert.equal(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-native").length, 1);
			const after = await app.handlers.get("tool_call")!({ toolCallId: "blocked", toolName: "edit", input: {} }, app.ctx);
			if (cancel) assert.equal(after.block, true, "cancellation keeps admission for explicit cleanup");
			else assert.equal(after, undefined, "a timed-out check releases after proved quiescence");
			for (const entry of app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-native")) await rm(dirname(entry.data.sessionFile), { recursive: true, force: true });
		}
	});
});

test("public cancellation retains admission until the acceptance witness proves quiescence", { timeout: 60000, skip: process.platform !== "darwin" && process.platform !== "linux" }, async (t) => {
	await nativeEnvironment(async () => {
		for (const loseProof of [false, true]) {
			const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-witness-")));
			t.after(async () => {
				await writeFile(join(cwd, "release"), "").catch(() => {});
				try {
					readFileSync(join(cwd, "started"));
					await waitFor(() => { try { return readFileSync(join(cwd, "finished"), "utf8") === "yes"; } catch { return false; } }, 5000);
				} catch { /* The helper may already have terminated. */ }
				await rm(cwd, { recursive: true, force: true });
			});
			const app = harness({ cwd });
			await app.handlers.get("session_start")!({}, app.ctx);
			// Kill the group leader, then keep its orphan in the group until the test releases it.
			const helper = `const fs=require('node:fs');process.kill(Number(process.argv[1]),'SIGKILL');fs.writeFileSync('started',String(process.pid));const timer=setInterval(()=>{if(fs.existsSync('release')){clearInterval(timer);fs.writeFileSync('finished','yes')}},20)`;
			const parent = '"$1" -e "$2" "$PPID" </dev/null >/dev/null 2>&1 &';
			const params = { mode: "direct", role: "worker", name: "Witness", task: "work", access: "write", verification: {
				criteria: "group finishes", checks: [{ executable: "/bin/sh", args: ["-c", parent, "check", process.execPath, helper], timeoutMs: 10000 }],
			} };
			await app.handlers.get("tool_call")!({ toolCallId: "witness", toolName: "delegate_task", input: params }, app.ctx);
			const started = await app.tool.execute("witness", params, undefined, undefined, app.ctx);
			app.handlers.get("tool_result")!({ toolCallId: "witness" });
			await waitFor(() => { try { return Boolean(readFileSync(join(cwd, "started"), "utf8")); } catch { return false; } }, 30000);
			const helperPid = Number(await readFile(join(cwd, "started"), "utf8"));
			const session = app.sessionEntries.find(({ customType }) => customType === "subagent-direct-native")!.data;
			t.after(() => rm(dirname(session.sessionFile), { recursive: true, force: true }));
			const cancel = { mode: "cancel", id: started.details.taskId };
			await assert.rejects(app.tool.execute("cancel", cancel, undefined, undefined, app.ctx), /quiescence is not yet proved/);
			await app.handlers.get("agent_settled")!({}, app.ctx);
			assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "blocked", toolName: "edit", input: {} }, app.ctx)).block, true);
			const output = execFileSync("lsof", ["-w", "-nP", "-a", "-F", "p", "--", session.leasePath], { encoding: "utf8" });
			const witnessPids = output.split("\n").filter((line) => /^p[0-9]+$/.test(line)).map((line) => Number(line.slice(1)));
			assert.equal(witnessPids.length, 1);
			assert.notEqual(witnessPids[0], helperPid);
			if (loseProof) process.kill(witnessPids[0]!, "SIGKILL");
			await writeFile(join(cwd, "release"), "");
			await waitFor(() => { try { return readFileSync(join(cwd, "finished"), "utf8") === "yes"; } catch { return false; } }, 30000);
			let outcome: any;
			const deadline = Date.now() + 30000;
			while (true) {
				try { outcome = await app.tool.execute("retry", cancel, undefined, undefined, app.ctx); break; }
				catch (error) {
					if (/proof was lost/.test(String(error))) { outcome = error; break; }
					if (!/not yet proved/.test(String(error)) || Date.now() >= deadline) throw error;
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
			}
			if (loseProof) {
				assert.match(String(outcome), /proof was lost/);
				assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "still-blocked", toolName: "edit", input: {} }, app.ctx)).block, true);
			} else {
				assert.equal(outcome.details.outcome, "cancelled");
				assert.equal(await app.handlers.get("tool_call")!({ toolCallId: "released", toolName: "edit", input: {} }, app.ctx), undefined);
			}
		}
	});
});

test("uncertain writer termination prevents acceptance launch", { timeout: 30000 }, async (t) => {
	await nativeEnvironment(async () => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-unproved-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		const app = harness({ cwd, lsof: async () => ({ code: 2, stderr: "unavailable", stdout: "", killed: false }) });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "worker", name: "Unproved", task: "work", access: "write", verification: { criteria: "check", checks: [{ executable: process.execPath, args: ["-e", "require('fs').writeFileSync('ran','yes')"], timeoutMs: 1000 }] } };
		await app.handlers.get("tool_call")!({ toolCallId: "unproved", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("unproved", params, undefined, undefined, app.ctx);
		assert.equal(result.details.entries[0].status, "rejected");
		await assert.rejects(readFile(join(cwd, "ran")), { code: "ENOENT" });
		assert.equal(result.details.sessions.length, 1);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("writer checks may exceed ten seconds and respect the configured worker deadline", { timeout: 45000 }, async (t) => {
	await nativeEnvironment(async (agentDir) => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-check-deadline-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		const app = harness({ cwd });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		for (const allowed of [true, false]) {
			await writeFile(join(agentDir, "config", "pi-subagent", "config.json"), JSON.stringify({ timeout: { idleMinutes: 0.04, maxMinutes: allowed ? 0.5 : 0.05 } }));
			const id = `deadline-${allowed}`;
			const params = { mode: "direct", role: "worker", name: "Verify", task: "work", access: "write", verification: {
				criteria: "process exits successfully", checks: [{ executable: process.execPath, args: ["-e", "setTimeout(() => {}, 10500)"], timeoutMs: 60000 }],
			} };
			await app.handlers.get("tool_call")!({ toolCallId: id, toolName: "delegate_task", input: params }, app.ctx);
			const result = await app.tool.execute(id, params, undefined, undefined, app.ctx);
			app.handlers.get("tool_result")!({ toolCallId: id });
			for (const session of result.details.sessions) t.after(() => rm(dirname(session.sessionFile), { recursive: true, force: true }));
			assert.equal(result.details.outcome, allowed ? "completed" : "failed", result.content[0].text);
			if (!allowed) assert.match(result.content[0].text, /Verification timed out/i);
		}
	});
});

test("real native writer corrects an observed acceptance failure", { timeout: 60000 }, async (t) => {
	await nativeEnvironment(async (agentDir) => {
		await writeFile(join(agentDir, "config", "pi-subagent", "worker.md"), `---\nname: worker\ndescription: Writer\ntools: [bash]\nextensions: []\nskills: []\n---\nExecute the authorized command.\n`);
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-real-correction-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		const requests: any[] = [];
		const server = createServer(async (request, response) => {
			let body = "";
			for await (const chunk of request) body += chunk;
			const input = JSON.parse(body); requests.push(input);
			const correction = JSON.stringify(input.messages).includes("marker missing");
			const used = input.messages.some((message: any) => message.role === "tool");
			const delta = correction && !used
				? { tool_calls: [{ index: 0, id: "correct", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf corrected > marker.txt" }) } }] }
				: { content: JSON.stringify({ outcome: "succeeded", answer: correction ? "Corrected marker." : "Initial work complete." }) };
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 0, model: model.id, choices: [{ index: 0, delta, finish_reason: correction && !used ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const address = server.address() as { port: number };
		const nativeModel = { ...model, api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1` };
		await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { test: { api: nativeModel.api, baseUrl: nativeModel.baseUrl, apiKey: "test", models: [{ id: model.id }] } } }));
		process.argv[1] = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
		const app = harness({ cwd, availableModels: [nativeModel], currentModel: nativeModel });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", role: "worker", name: "Correct", task: "Create the marker", access: "write", verification: { criteria: "marker contains corrected", checks: [{ executable: process.execPath, args: ["-e", "const fs=require('fs');if(!fs.existsSync('marker.txt')){console.error('marker missing');process.exit(3)};if(fs.readFileSync('marker.txt','utf8')!=='corrected')process.exit(4)"], timeoutMs: 5000 }] } };
		await app.handlers.get("tool_call")!({ toolCallId: "real-correction", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("real-correction", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "real-correction" });
		assert.equal(result.details.outcome, "completed", result.content[0].text);
		assert.equal(await readFile(join(cwd, "marker.txt"), "utf8"), "corrected");
		assert.equal(result.details.sessions.length, 2);
		assert.match(JSON.stringify(requests[1].messages), /marker missing/);
		assert.match(await readFile(result.details.sessions[1].sessionFile, "utf8"), /"role":"toolResult"/);
		assert.equal(app.sessionEntries.filter(({ customType }) => customType === "subagent-direct-admission").at(-1)!.data.release, "proved");
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("unsaved interactive sessions return native results inline", async () => {
	await nativeEnvironment(async () => {
		const app = harness({ unsaved: true });
		app.ctx.mode = "tui";
		await app.handlers.get("session_start")!({}, app.ctx);
		const result = await app.tool.execute("unsaved", { role: "worker", name: "Inspect", task: "first-step", access: "read" }, undefined, undefined, app.ctx);
		assert.equal(result.details.outcome, "completed");
		assert.match(result.content[0].text, /first-answer/);
		assert.equal(app.sentMessages.length, 0);
		const write = { role: "worker", name: "Write", task: "work", access: "write" };
		await app.handlers.get("tool_call")!({ toolCallId: "unsaved-write", toolName: "delegate_task", input: write }, app.ctx);
		await assert.rejects(app.tool.execute("unsaved-write", write, undefined, undefined, app.ctx), /in-memory sessions cannot persist admission/);
		app.handlers.get("tool_result")!({ toolCallId: "unsaved-write" });
		await rm(dirname(result.details.sessions[0].sessionFile), { recursive: true, force: true });
	});
});

test("pending read follows its owning branch when navigating away and back", async () => {
	await nativeEnvironment(async () => {
		const app = harness();
		await app.handlers.get("session_start")!({}, app.ctx);
		await app.tool.execute("branch-pending", { role: "worker", name: "Read", task: "short-delay", access: "read" }, undefined, undefined, app.ctx);
		await waitFor(() => app.sessionEntries.some((entry) => entry.customType === "subagent-direct-native"));
		const original = app.sessionEntries;
		const session = original.find((entry) => entry.customType === "subagent-direct-native")!.data.sessionFile;
		assert.equal(app.pendingResult(), true);
		app.switchBranch(); app.handlers.get("session_tree")!({}, app.ctx);
		assert.equal(app.pendingResult(), false);
		app.restoreBranch(original); app.handlers.get("session_tree")!({}, app.ctx);
		assert.equal(app.pendingResult(), true);
		await waitFor(() => app.sentMessages.length === 1);
		assert.equal(app.pendingResult(), false);
		await rm(dirname(session), { recursive: true, force: true });
	});
});

test("graph does not dispatch another writer when correction lease remains held", { timeout: 30000 }, async (t) => {
	await nativeEnvironment(async () => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-correction-held-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		let correctionLease = "";
		const app = harness({ cwd, onAppendEntry: (type, data) => { if (type === "subagent-direct-native" && data.entryId.endsWith(":correction")) correctionLease = data.leasePath; },
			lsof: async (args) => args.at(-1) === correctionLease ? { code: 0, stdout: "p123\nf3\n", stderr: "", killed: false } : { code: 1, stdout: "", stderr: "", killed: false } });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { mode: "direct", tasks: [
			{ role: "worker", name: "First", task: "work", access: "write", dependsOn: [], verification: { criteria: "passes", checks: [{ executable: process.execPath, args: ["-e", "process.exit(1)"], timeoutMs: 5000 }] } },
			{ role: "worker", name: "Other", task: "write-checkout", access: "write", dependsOn: [] },
		] };
		await app.handlers.get("tool_call")!({ toolCallId: "correction-held", toolName: "delegate_task", input: params }, app.ctx);
		const result = await app.tool.execute("correction-held", params, undefined, undefined, app.ctx);
		app.handlers.get("tool_result")!({ toolCallId: "correction-held" });
		assert.ok(correctionLease);
		assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["rejected", "skipped"]);
		assert.equal(result.details.sessions.length, 2);
		await assert.rejects(readFile(join(cwd, "owned.txt")), { code: "ENOENT" });
		assert.equal((await app.handlers.get("tool_call")!({ toolCallId: "blocked", toolName: "edit", input: {} }, app.ctx)).block, true);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});

test("tree navigation stops an active acceptance check", { timeout: 30000 }, async (t) => {
	await nativeEnvironment(async () => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-check-tree-")));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		const app = harness({ cwd, lsof: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) });
		app.ctx.mode = "print";
		await app.handlers.get("session_start")!({}, app.ctx);
		const params = { role: "worker", name: "Check", task: "work", access: "write", verification: { criteria: "check", checks: [{ executable: process.execPath, args: ["-e", "const fs=require('fs');fs.writeFileSync('pid',String(process.pid));setTimeout(()=>fs.writeFileSync('late','bad'),1500)"], timeoutMs: 10000 }] } };
		await app.handlers.get("tool_call")!({ toolCallId: "tree-check", toolName: "delegate_task", input: params }, app.ctx);
		const pending = app.tool.execute("tree-check", params, undefined, undefined, app.ctx);
		await waitFor(() => { try { return !!readFileSync(join(cwd, "pid"), "utf8"); } catch { return false; } });
		const pid = Number(await readFile(join(cwd, "pid"), "utf8"));
		app.switchBranch(); app.handlers.get("session_tree")!({}, app.ctx);
		await assert.rejects(pending, /previous session/);
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		await new Promise((resolve) => setTimeout(resolve, 1600));
		await assert.rejects(readFile(join(cwd, "late")), { code: "ENOENT" });
		app.handlers.get("tool_result")!({ toolCallId: "tree-check" });
	});
});

test("cancelled graph replay reports failure when only succeeded and skipped entries remain", async () => {
	await nativeEnvironment(async () => {
		let cancelling = false;
		let cancel: Promise<any> | undefined;
		const app = harness({ onAppendEntry: (type, data) => {
			if (type !== "subagent-workflow-recovery" || cancelling) return;
			const journal = JSON.parse(readFileSync(join(`${app.ctx.sessionManager.getSessionFile()}.subagent-recovery`, `${data.taskId}.json`), "utf8"));
			if (journal.steps[0].state !== "succeeded") return;
			cancelling = true;
			cancel = app.tool.execute("cancel-graph", { mode: "cancel", id: data.taskId }, undefined, undefined, app.ctx);
		} });
		await app.handlers.get("session_start")!({}, app.ctx);
		const started = await app.tool.execute("read-graph", { tasks: [
			{ role: "worker", name: "First", task: "work", access: "read", dependsOn: [] },
			{ role: "worker", name: "Later", task: "work", access: "read", dependsOn: ["First"] },
		] }, undefined, undefined, app.ctx);
		await waitFor(() => cancel !== undefined);
		await cancel;
		assert.equal(app.sentMessages.length, 0);
		app.handlers.get("session_tree")!({}, app.ctx);
		await waitFor(() => app.sentMessages.length === 1);
		const result = app.sentMessages[0]!.message;
		assert.equal(result.details.taskId, started.details.taskId);
		assert.equal(result.details.outcome, "failed");
		assert.deepEqual(result.details.entries.map((entry: any) => entry.status), ["succeeded", "skipped"]);
		assert.match(result.content, /delegation failed/i);
		for (const session of result.details.sessions) await rm(dirname(session.sessionFile), { recursive: true, force: true });
	});
});
