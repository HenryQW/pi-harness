import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import type { ConfigIssue, ConfigLoad } from "@henryqw/pi-config-store";
import { createHerdrToolsConfigStore, DEFAULT_CONFIG } from "../internal/config.ts";
import { isBtwPayload, type BtwPayload } from "../internal/core.ts";
import {
	MERGE_CUSTOM_TYPE,
	MERGE_PROTOCOL_VERSION,
	type MergeRequest,
} from "../internal/merge.ts";
import {
	registerBtwExtension,
	type ConfigStorePort,
	type ContextStorePort,
} from "../internal/btw.ts";
import { fixturePayload } from "./fixtures.ts";
import { shellProbe, withRexBlock } from "./helper.ts";

type Command = {
	getArgumentCompletions?: Parameters<ExtensionAPI["registerCommand"]>[1]["getArgumentCompletions"];
	handler: (args: string, ctx: any) => Promise<void>;
};

type EventHandler = (event: any, ctx: any) => any;

type ExecResult = {
	code: number;
	stdout: string;
	stderr: string;
	killed?: boolean;
};

const PANE_SPLIT_STDOUT = JSON.stringify({
	id: "cli:pane:split",
	result: { pane: { pane_id: "w1:p9", tab_id: "w1:t1", workspace_id: "w1" }, type: "pane_info" },
});
/** Herdr exec stub: pane split succeeds with a pane ID; agent start returns a ready agent. */
function herdrExec(agentStart?: ExecResult) {
	return async (_command: string, args: string[]): Promise<ExecResult> => {
		if (args[0] === "pane" && args[1] === "split") {
			return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
		}
		if (args[0] === "agent" && args[1] === "start") {
			if (agentStart) return agentStart;
			const paneIndex = args.indexOf("--pane");
			const paneId = paneIndex >= 0 ? args[paneIndex + 1] : undefined;
			return {
				code: 0,
				stdout: JSON.stringify({
					result: {
						type: "agent_started",
						agent: { name: args[2], pane_id: paneId, interactive_ready: true },
					},
				}),
				stderr: "",
			};
		}
		return { code: 0, stdout: "", stderr: "" };
	};
}

class FakeStore implements ContextStorePort {
	readonly payloadPath = "/tmp/pi-herdr-btw-test/launch-123/payload.json";
	readonly created: BtwPayload[] = [];
	readonly removed: string[] = [];
	staleRuns = 0;
	readonly operations: string[] = [];
	touchRuns = 0;
	readValue: BtwPayload = fixturePayload({ draftQuestion: "draft" });
	readError: Error | undefined;
	mergeReadError: Error | undefined;
	mergeRequest: unknown;
	retained = 0;

	async create(payload: BtwPayload): Promise<string> {
		this.created.push(payload);
		return this.payloadPath;
	}

	async read(_payloadPath: string): Promise<BtwPayload> {
		if (this.readError) throw this.readError;
		return this.readValue;
	}

	async remove(payloadPath: string): Promise<void> {
		this.removed.push(payloadPath);
		this.mergeRequest = undefined;
	}

	async touch(): Promise<void> {
		this.touchRuns += 1;
	}

	async removeStale(): Promise<void> {
		this.operations.push("removeStale");
		this.staleRuns += 1;
	}

	async listLaunchPayloadPaths(): Promise<string[]> {
		this.operations.push("listLaunchPayloadPaths");
		return [this.payloadPath];
	}

	async writeMergeRequest(_payloadPath: string, request: MergeRequest): Promise<void> {
		this.mergeRequest = request;
	}

	async readMergeRequest(_payloadPath: string): Promise<unknown> {
		if (this.mergeReadError) throw this.mergeReadError;
		return this.mergeRequest;
	}

	async removeIfNoPendingMerge(payloadPath: string): Promise<boolean> {
		if (this.mergeRequest !== undefined) {
			this.retained += 1;
			return false;
		}
		await this.remove(payloadPath);
		return true;
	}
}

type HerdrToolsConfig = Awaited<ReturnType<ConfigStorePort["update"]>>;

class FakeConfigStore implements ConfigStorePort {
	readonly extensionId = "pi-herdr-tools";
	readonly path = "/agent/config/pi-herdr-tools/config.json";
	config: HerdrToolsConfig = { runtimeMs: 600_000, outputBytes: 10_485_760, concurrency: 4, retainedJobs: 1000, pruneAfterDays: 7, btw: { ...DEFAULT_CONFIG } };
	issues: ConfigIssue[] = [];

	loadSync(): ConfigLoad<HerdrToolsConfig> {
		return { status: "ok", source: "file", value: structuredClone(this.config), issues: [...this.issues] };
	}

	async replaceIfUnchanged(_snapshot: ConfigLoad<unknown>, config: HerdrToolsConfig): Promise<void> {
		this.config = structuredClone(config);
		this.issues = [];
	}

	async update(mutator: (config: HerdrToolsConfig) => HerdrToolsConfig): Promise<HerdrToolsConfig> {
		this.config = mutator(structuredClone(this.config));
		return structuredClone(this.config);
	}
}

function createCommandContext() {
	const notifications: Array<{ message: string; type: string }> = [];
	const modelInfo = (provider: string, id: string) => ({
		provider,
		id,
		input: ["text"],
		reasoning: true,
		thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	});
	const entries: any[] = [
		{
			type: "message",
			id: "a1b2c3d4",
			parentId: null,
			timestamp: "2026-07-15T00:00:00.000Z",
			message: {
				role: "user",
				content: [{ type: "text", text: "parent question" }],
				timestamp: 1,
			},
		},
	];
	return {
		mode: "tui" as const,
		hasUI: true,
		cwd: "/tmp/project",
		model: { provider: "test-provider", id: "test-model" },
		isProjectTrusted: () => true,
		scopedModels: [],
		modelRegistry: {
			getAvailable: () => [
				modelInfo("test-provider", "test-model"),
				modelInfo("anthropic", "claude-haiku"),
				modelInfo("openai-codex", "gpt-5.6-luna"),
				modelInfo("anthropic", "claude-sonnet"),
			],
			getApiKeyAndHeaders: async () => ({ ok: true }),
		},
		isIdle: () => true,
		getSystemPrompt: () => "parent system prompt",
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => entries,
			getLeafId: () => "a1b2c3d4",
			getSessionId: () => "12345678-1234-1234-1234-123456789abc",
			getSessionFile: () => "/tmp/session.jsonl",
		},
		ui: {
			notify: (message: string, type: string) => notifications.push({ message, type }),
			editor: async (_title: string, prefill?: string) => prefill,
		},
		notifications,
		entries,
	} as any;
}

async function createHarness(
	store: FakeStore,
	execImpl: (command: string, args: string[]) => Promise<ExecResult>,
	configStore: ConfigStorePort = new FakeConfigStore(),
) {
	const commands = new Map<string, Command>();
	const handlers = new Map<string, EventHandler[]>();
	const execCalls: Array<{ command: string; args: string[] }> = [];
	const sentUserMessages: string[] = [];
	const sentMessages: Array<{ message: any; options: any }> = [];
	const timers: Array<ReturnType<typeof setInterval>> = [];
	const originalSetInterval = globalThis.setInterval;
	const pi = {
		events: { on: () => () => {}, emit() {} },
		registerFlag() {},
		registerCommand(name: string, command: Command) {
			commands.set(name, command);
		},
		on(name: string, handler: EventHandler) {
			const registered = handlers.get(name) ?? [];
			registered.push(handler);
			handlers.set(name, registered);
		},
		async exec(command: string, args: string[]) {
			execCalls.push({ command, args });
			// Every launch first proves the split pane is an idle shell reading input; tests script what follows.
			return shellProbe(args) ?? execImpl(command, args);
		},
		getThinkingLevel: () => "high",
		getActiveTools: () => ["read", "bash"],
		sendUserMessage: (message: string) => sentUserMessages.push(message),
		sendMessage: (message: any, options: any) => sentMessages.push({ message, options }),
	} as unknown as ExtensionAPI;

	// Capture timers created during registration/handlers so tests can clear them.
	(globalThis as any).setInterval = (...args: Parameters<typeof setInterval>) => {
		const timer = originalSetInterval(...args);
		timers.push(timer);
		return timer;
	};
	try {
		await registerBtwExtension(pi, { store, configStore });
	} finally {
		(globalThis as any).setInterval = originalSetInterval;
	}

	async function emit(name: string, event: any, ctx: any) {
		const results = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	}

	function cleanup() {
		for (const timer of timers) clearInterval(timer);
	}

	return { commands, handlers, execCalls, sentUserMessages, sentMessages, configStore, emit, cleanup, timers };
}

async function writeTaskModelsConfig(config: object, agentDir: string): Promise<void> {
	const directory = join(agentDir, "config", "pi-task-models");
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
}

async function withParentEnvironment(run: (agentDir: string) => Promise<void>): Promise<void> {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-herdr-btw-task-models-"));
	await writeTaskModelsConfig({
		profiles: {
			fast: { primary: { model: "test-provider/test-model", thinkingLevel: "high" } },
		},
		tasks: {},
	}, agentDir);
	const previous = {
		agentDir: process.env.PI_CODING_AGENT_DIR,
		herdr: process.env.HERDR_ENV,
		pane: process.env.HERDR_PANE_ID,
		workspace: process.env.HERDR_WORKSPACE_ID,
		tab: process.env.HERDR_TAB_ID,
	};
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "w1:p1";
	process.env.HERDR_WORKSPACE_ID = "w1";
	process.env.HERDR_TAB_ID = "w1:t1";
	try {
		await run(agentDir);
	} finally {
		for (const [key, value] of Object.entries({
			PI_CODING_AGENT_DIR: previous.agentDir,
			HERDR_ENV: previous.herdr,
			HERDR_PANE_ID: previous.pane,
			HERDR_WORKSPACE_ID: previous.workspace,
			HERDR_TAB_ID: previous.tab,
		})) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(agentDir, { recursive: true, force: true });
	}
}

async function withChildEnvironment(payloadPath: string, run: () => Promise<void>): Promise<void> {
	const previousArgv = process.argv;
	process.argv = [...previousArgv, "--pi-herdr-btw-payload", payloadPath];
	try {
		await run();
	} finally {
		process.argv = previousArgv;
	}
}

test("payload validation accepts Pi 0.86 system transcript state and rejects malformed state", () => {
	const systemMessage = {
		role: "system" as const,
		content: [{ type: "text" as const, text: "base prompt" }],
		sections: { memory: "Remember this.", removed: null },
		toolsAdded: [{
			name: "read",
			description: "Read a file",
			parameters: { type: "object", properties: { path: { type: "string" } } },
		}],
		toolsRemoved: [{ name: "bash" }],
		timestamp: 0,
	};
	const payload = fixturePayload({ messages: [systemMessage] });
	assert.equal(isBtwPayload(payload), true);

	for (const malformed of [
		{ ...systemMessage, sections: { memory: 42 } },
		{ ...systemMessage, toolsAdded: [{ name: "read", parameters: {} }] },
		{ ...systemMessage, toolsAdded: [{ name: "read", description: "Read", parameters: { parse() {} } }] },
		{ ...systemMessage, content: [{ type: "image", data: "x", mimeType: "image/png" }] },
	]) {
		assert.equal(isBtwPayload(fixturePayload({ messages: [malformed as never] })), false);
	}
});

test("parent command captures native context and launches Herdr without leaking the question", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, herdrExec());
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("  secret question  ", ctx);
		harness.cleanup();

		assert.equal(store.staleRuns, 1);
		const payload = store.created[0];
		assert.equal(payload?.draftQuestion, "secret question");
		assert.equal(payload?.parentSessionId, "12345678-1234-1234-1234-123456789abc");
		assert.equal(payload?.parentPaneId, "w1:p1");
		assert.equal(payload?.parentSystemPrompt, "parent system prompt");
		assert.deepEqual(payload?.parentActiveTools, ["read", "bash"]);
		assert.equal(payload?.parentThinkingLevel, "high");
		assert.equal(payload?.messages.length, 1);
		assert.ok(payload?.launchId);
		assert.ok((payload?.capability.length ?? 0) >= 64);
		assert.deepEqual(store.removed, []);
		assert.equal(harness.execCalls.length, 5);
		const splitArgs = harness.execCalls[0]?.args ?? [];
		// startPiAgent proves the split pane is an idle shell reading input before typing the launch command.
		assert.deepEqual(harness.execCalls[1]?.args, ["pane", "process-info", "--pane", "w1:p9"]);
		assert.deepEqual(harness.execCalls[2]?.args.slice(0, 3), ["pane", "run", "w1:p9"]);
		assert.deepEqual(harness.execCalls[3]?.args.slice(0, 3), ["pane", "read", "w1:p9"]);
		const startArgs = harness.execCalls[4]?.args ?? [];
		assert.deepEqual(startArgs.slice(startArgs.indexOf("--model"), startArgs.indexOf("--model") + 2), [
			"--model",
			"test-provider/test-model",
		]);
		assert.deepEqual(startArgs.slice(startArgs.indexOf("--thinking"), startArgs.indexOf("--thinking") + 2), [
			"--thinking",
			"high",
		]);
		assert.equal(startArgs.includes("--approve"), true);
		const allArgs = [...splitArgs, ...startArgs];
		assert.deepEqual(splitArgs.slice(0, 2), ["pane", "split"]);
		assert.deepEqual(splitArgs.slice(splitArgs.indexOf("--pane"), splitArgs.indexOf("--pane") + 2), [
			"--pane",
			"w1:p1",
		]);
		assert.deepEqual(startArgs.slice(0, 2), ["agent", "start"]);
		// agent start targets the pane returned by pane split
		assert.deepEqual(startArgs.slice(startArgs.indexOf("--pane"), startArgs.indexOf("--pane") + 2), [
			"--pane",
			"w1:p9",
		]);
		assert.equal(allArgs.some((arg) => arg.includes("secret question")), false);
		assert.equal(allArgs.some((arg) => arg.includes(payload?.capability ?? "!")), false);
		assert.equal(splitArgs.includes("--env"), false);
		assert.deepEqual(startArgs.slice(startArgs.indexOf("--pi-herdr-btw-payload"), startArgs.indexOf("--pi-herdr-btw-payload") + 2), [
			"--pi-herdr-btw-payload",
			"/tmp/pi-herdr-btw-test/launch-123/payload.json",
		]);
		// tools inherit (default) passes the exact active parent tool set
		assert.deepEqual(startArgs.slice(-2), ["--tools", "read,bash"]);
	});
});

test("native argument completion preserves the entire nested prefix and follows side-thread grammar", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const h = await createHarness(store, herdrExec());
		try {
			const command = h.commands.get("btw")!;
			const provider = new CombinedAutocompleteProvider([{ name: "btw", ...command }], process.cwd());
			const line = "/btw config  tools re";
			const suggestions = await provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
			assert.ok(suggestions);
			assert.equal(suggestions.items.length, 1);
			assert.match(suggestions.items[0]!.description!, /read tools/);
			const applied = provider.applyCompletion([line], 0, line.length, suggestions.items[0]!, suggestions.prefix);
			assert.deepEqual(applied.lines, ["/btw config  tools read-only"]);
			await command.handler(applied.lines[0]!.slice(5), createCommandContext());
			const loaded = h.configStore.loadSync();
			assert.ok(loaded.status === "ok");
			assert.equal(loaded.value.btw.tools, "read-only");
			for (const prefix of ["ask a question", "merge a prompt", "config tools none ", "config unknown ", "constructor ", "__proto__ "]) {
				assert.deepEqual(await command.getArgumentCompletions!(prefix), []);
			}
			assert.equal((await command.getArgumentCompletions!("config auto-submit o"))?.length, 2);
		} finally { h.cleanup(); }
		await withChildEnvironment(store.payloadPath, async () => {
			const child = await createHarness(store, herdrExec());
			try {
				const complete = child.commands.get("btw")!.getArgumentCompletions!;
				assert.deepEqual((await complete(""))?.map(item => item.value), ["merge", "help"]);
				assert.deepEqual(await complete("config"), []);
				assert.deepEqual(await complete("--launch"), []);
			} finally { child.cleanup(); }
		});
	});
});

test("parent command routes ask, help, and unknown words by exact first word", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, herdrExec());
		const ctx = createCommandContext();
		const command = harness.commands.get("btw");

		await command?.handler("help", ctx);
		assert.match(ctx.notifications.at(-1)?.message ?? "", /\/btw ask/);
		assert.equal(store.created.length, 0);

		await command?.handler("ask merge sort", ctx);
		assert.equal(store.created.at(-1)?.draftQuestion, "merge sort");

		await command?.handler("configuration options?", ctx);
		assert.equal(store.created.at(-1)?.draftQuestion, "configuration options?");
		harness.cleanup();
	});
});

test("config routes before Herdr and model launch checks", async () => {
	const previous = { herdr: process.env.HERDR_ENV };
	delete process.env.HERDR_ENV; // not inside Herdr at all
	try {
		const store = new FakeStore();
		const configStore = new FakeConfigStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }), configStore);
		const ctx = createCommandContext();
		ctx.model = undefined; // and no model either
		await harness.commands.get("btw")?.handler("config auto-submit on", ctx);
		harness.cleanup();

		assert.equal(configStore.config.btw.autoSubmit, true);
		assert.equal(ctx.notifications.at(-1)?.type, "info");
		assert.equal(harness.execCalls.length, 0);
	} finally {
		if (previous.herdr !== undefined) process.env.HERDR_ENV = previous.herdr;
	}
});

test("config show, updates, and reset use nested btw and preserve command policy", async () => {
	await withParentEnvironment(async (agentDir) => {
		const configStore = createHerdrToolsConfigStore(agentDir);
		const policy = { runtimeMs: 1000, outputBytes: 2048, concurrency: 1, retainedJobs: 10, pruneAfterDays: 3 };
		await configStore.save({ ...policy, btw: { autoSubmit: true, tools: "none", split: "down" } });
		const harness = await createHarness(new FakeStore(), herdrExec(), configStore);
		const ctx = createCommandContext();
		const command = harness.commands.get("btw")!;
		try {
			await command.handler("config show", ctx);
			assert.match(ctx.notifications.at(-1).message, /auto-submit: on · tools: none · split: down/);
			await Promise.all([
				command.handler("config auto-submit off", ctx),
				command.handler("config tools read-only", ctx),
			]);
			assert.deepEqual(JSON.parse(await readFile(configStore.path, "utf8")), {
				...policy, btw: { autoSubmit: false, tools: "read-only", split: "down" },
			});
			await command.handler("config reset", ctx);
			assert.deepEqual(JSON.parse(await readFile(configStore.path, "utf8")), { ...policy, btw: DEFAULT_CONFIG });
			assert.equal(ctx.notifications.every(({ type }: { type: string }) => type === "info"), true);
		} finally { harness.cleanup(); }
	});
});

test("config reset repairs only btw issues and refuses malformed files or sibling issues", async () => {
	await withParentEnvironment(async (agentDir) => {
		const configStore = createHerdrToolsConfigStore(agentDir);
		await mkdir(dirname(configStore.path), { recursive: true });
		const harness = await createHarness(new FakeStore(), herdrExec(), configStore);
		const command = harness.commands.get("btw")!;
		const policy = { runtimeMs: 1000, outputBytes: 2048, concurrency: 1, retainedJobs: 10, pruneAfterDays: 3 };
		try {
			for (const btw of [null, { autoSubmit: true, split: "left", "extra-key": 3 }]) {
				const before = JSON.stringify({ ...policy, btw });
				await writeFile(configStore.path, before);
				const ctx = createCommandContext();
				await command.handler("config tools none", ctx);
				assert.equal(ctx.notifications.at(-1).type, "error");
				assert.equal(await readFile(configStore.path, "utf8"), before);
				await command.handler("config reset", ctx);
				assert.equal(ctx.notifications.at(-1).type, "info");
				assert.deepEqual(JSON.parse(await readFile(configStore.path, "utf8")), { ...policy, btw: DEFAULT_CONFIG });
			}
			for (const before of ["{ broken", "null", JSON.stringify({ ...policy, concurrency: 0, btw: { split: "left" } }), JSON.stringify({ ...policy, extra: 1 })]) {
				await writeFile(configStore.path, before);
				const ctx = createCommandContext();
				await command.handler("config reset", ctx);
				assert.equal(ctx.notifications.at(-1).type, "error");
				assert.match(ctx.notifications.at(-1).message, /repair file or non-btw issues first/);
				assert.equal(await readFile(configStore.path, "utf8"), before);
				assert.ok(ctx.notifications.some(({ type }: { type: string }) => type === "warning"));
			}
		} finally { harness.cleanup(); }
	});
});

test("config reset refuses a repair when another writer changes command policy", async () => {
	await withParentEnvironment(async (agentDir) => {
		const configStore = createHerdrToolsConfigStore(agentDir);
		await mkdir(dirname(configStore.path), { recursive: true });
		await writeFile(configStore.path, JSON.stringify({ concurrency: 1, btw: { split: "left" } }));
		const replacement = JSON.stringify({ concurrency: 2, btw: { split: "left" } });
		const replace = configStore.replaceIfUnchanged.bind(configStore);
		configStore.replaceIfUnchanged = async (snapshot, value) => {
			await writeFile(configStore.path, replacement);
			await replace(snapshot, value);
		};
		const harness = await createHarness(new FakeStore(), herdrExec(), configStore);
		const ctx = createCommandContext();
		try {
			await harness.commands.get("btw")!.handler("config reset", ctx);
			assert.equal(ctx.notifications.at(-1).type, "error");
			assert.match(ctx.notifications.at(-1).message, /changed since it was read/);
			assert.equal(await readFile(configStore.path, "utf8"), replacement);
		} finally { harness.cleanup(); }
	});
});

test("/btw reports a missing shared task-model config", async () => {
	await withParentEnvironment(async (agentDir) => {
		await rm(join(agentDir, "config", "pi-task-models"), { recursive: true, force: true });
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		const ctx = createCommandContext();

		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.equal(harness.execCalls.length, 0);
		assert.equal(store.created.length, 0);
		assert.deepEqual(ctx.notifications, [{
			message: "/btw failed: Task model config is missing. Run /task-models to configure task routes.",
			type: "error",
		}]);
	});
});

test("unreadable task-model config does not block startup merge recovery", async () => {
	await withParentEnvironment(async (agentDir) => {
		await writeFile(join(agentDir, "config", "pi-task-models", "config.json"), "{ not json\n");
		const store = new FakeStore();
		const payload = store.readValue;
		store.mergeRequest = {
			protocolVersion: MERGE_PROTOCOL_VERSION,
			requestId: "req-unreadable-config",
			launchId: payload.launchId,
			parentSessionId: payload.parentSessionId,
			capability: payload.capability,
			createdAt: "2026-07-15T00:05:00.000Z",
			summary: "startup recovery summary",
			prompt: "recover pending merge",
		} satisfies MergeRequest;
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		const ctx = createCommandContext();

		await harness.emit("session_start", { reason: "startup" }, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		harness.cleanup();
		assert.equal(harness.sentMessages.length, 1);
		assert.deepEqual(harness.sentUserMessages, ["recover pending merge"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
	});
});

test("parent retries agent start on the transient pane-busy error", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		let startCalls = 0;
		const busy = JSON.stringify({ error: { code: "agent_pane_busy", message: "pane is busy" } });
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			}
			if (args[0] !== "agent" || args[1] !== "start") return { code: 0, stdout: "", stderr: "" };
			startCalls += 1;
			return startCalls === 1
				? { code: 1, stdout: "", stderr: busy }
				: {
						code: 0,
						stdout: JSON.stringify({
							result: {
								type: "agent_started",
								agent: { name: args[2], pane_id: args[args.indexOf("--pane") + 1], interactive_ready: true },
							},
						}),
						stderr: "",
					};
		});
		await harness.commands.get("btw")?.handler("question", createCommandContext());
		harness.cleanup();

		assert.equal(startCalls, 2);
		assert.deepEqual(store.removed, []);
	});
});

test("parent stops pane-busy retries when its session shuts down during backoff", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		let startCalls = 0;
		let startResolve: (() => void) | undefined;
		const startCalled = new Promise<void>((resolve) => (startResolve = resolve));
		const busy = JSON.stringify({ error: { code: "agent_pane_busy", message: "pane is busy" } });
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			}
			if (args[0] === "agent" && args[1] === "start") {
				startCalls += 1;
				startResolve?.();
				return { code: 1, stdout: "", stderr: busy };
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		const ctx = createCommandContext();
		await harness.emit("session_start", { reason: "startup" }, ctx);

		const launch = harness.commands.get("btw")?.handler("question", ctx);
		await startCalled;
		await new Promise((resolve) => setTimeout(resolve, 20));
		await harness.emit("session_shutdown", { reason: "quit" }, {});
		await launch;
		harness.cleanup();

		assert.equal(startCalls, 1);
		assert.deepEqual(harness.execCalls.at(-1)?.args, ["pane", "close", "w1:p9"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
	});
});

test("parent uses authenticated task-profile fallback when primary authentication fails", async () => {
	await withParentEnvironment(async (agentDir) => {
		await writeTaskModelsConfig({
			profiles: {
				frontier: {
					primary: { model: "test-provider/test-model", thinkingLevel: "high" },
					fallback: { model: "anthropic/claude-haiku", thinkingLevel: "low" },
				},
			},
			tasks: { "pi-herdr-tools/btw": "frontier" },
		}, agentDir);
		const store = new FakeStore();
		const harness = await createHarness(store, herdrExec());
		const ctx = createCommandContext();
		const authenticated: string[] = [];
		ctx.modelRegistry.getApiKeyAndHeaders = async (model: { provider: string; id: string }) => {
			authenticated.push(`${model.provider}/${model.id}`);
			return { ok: model.id === "claude-haiku" };
		};
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.deepEqual(authenticated, ["test-provider/test-model", "anthropic/claude-haiku"]);
		const startArgs = harness.execCalls[4]?.args ?? [];
		assert.deepEqual(startArgs.slice(startArgs.indexOf("--model"), startArgs.indexOf("--model") + 2), [
			"--model",
			"anthropic/claude-haiku",
		]);
		assert.deepEqual(startArgs.slice(startArgs.indexOf("--thinking"), startArgs.indexOf("--thinking") + 2), [
			"--thinking",
			"low",
		]);
	});
});

test("parent rejects unavailable or unauthenticated task-profile routes before splitting", async () => {
	await withParentEnvironment(async (agentDir) => {
		await writeTaskModelsConfig({
			profiles: { frontier: { primary: { model: "missing/model", thinkingLevel: "high" } } },
			tasks: { "pi-herdr-tools/btw": "frontier" },
		}, agentDir);
		const unavailableStore = new FakeStore();
		const unavailableHarness = await createHarness(unavailableStore, herdrExec());
		const unavailableCtx = createCommandContext();
		await unavailableHarness.commands.get("btw")?.handler("question", unavailableCtx);
		unavailableHarness.cleanup();
		assert.equal(unavailableHarness.execCalls.length, 0);
		assert.equal(unavailableStore.created.length, 0);
		assert.match(unavailableCtx.notifications.at(-1)?.message ?? "", /no available route/);

		await writeTaskModelsConfig({
			profiles: { fast: { primary: { model: "test-provider/test-model", thinkingLevel: "high" } } },
			tasks: {},
		}, agentDir);
		const authStore = new FakeStore();
		const authHarness = await createHarness(authStore, herdrExec());
		const authCtx = createCommandContext();
		authCtx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false });
		await authHarness.commands.get("btw")?.handler("question", authCtx);
		authHarness.cleanup();
		assert.equal(authHarness.execCalls.length, 0);
		assert.equal(authStore.created.length, 0);
		assert.match(authCtx.notifications.at(-1)?.message ?? "", /No authenticated BTW task model route/);
	});
});

test("parent cancels a launch when its session changes during model authentication", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, herdrExec());
		const ctx = createCommandContext();
		let resolveAuth: ((value: { ok: boolean }) => void) | undefined;
		let authStartedResolve: (() => void) | undefined;
		const authStarted = new Promise<void>((resolve) => (authStartedResolve = resolve));
		ctx.modelRegistry.getApiKeyAndHeaders = () => {
			authStartedResolve?.();
			return new Promise((resolve) => (resolveAuth = resolve));
		};
		await harness.emit("session_start", { reason: "startup" }, ctx);

		const launch = harness.commands.get("btw")?.handler("question", ctx);
		await authStarted;
		await harness.emit("session_shutdown", { reason: "quit" }, {});
		resolveAuth?.({ ok: true });
		await launch;
		harness.cleanup();

		assert.equal(store.created.length, 0);
		assert.equal(harness.execCalls.length, 0);
	});
});

test("parent retains payload when session cancellation cannot close its known pane", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		let resolveStart: ((result: ExecResult) => void) | undefined;
		let startCalledResolve: (() => void) | undefined;
		const startCalled = new Promise<void>((resolve) => (startCalledResolve = resolve));
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			if (args[0] === "agent" && args[1] === "start") {
				startCalledResolve?.();
				return new Promise((resolve) => (resolveStart = resolve));
			}
			return { code: 1, stdout: "", stderr: "close failed" };
		});
		const ctx = createCommandContext();
		await harness.emit("session_start", { reason: "startup" }, ctx);

		const launch = harness.commands.get("btw")?.handler("question", ctx);
		await startCalled;
		await harness.emit("session_shutdown", { reason: "quit" }, {});
		resolveStart?.({ code: 0, stdout: "", stderr: "" });
		await launch;
		harness.cleanup();

		assert.deepEqual(harness.execCalls.at(-1)?.args, ["pane", "close", "w1:p9"]);
		assert.deepEqual(store.removed, []);
		assert.equal(ctx.notifications.at(-1)?.type, "warning");
		assert.match(ctx.notifications.at(-1)?.message ?? "", /cancellation could not close.*cleanup is deferred/);
	});
});

test("parent command removes sensitive payload after a definite nonzero split failure", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({
			code: 1,
			stdout: "",
			stderr: "no server",
		}));
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.equal(harness.execCalls.length, 1);
		assert.deepEqual(store.removed, [store.payloadPath]);
		assert.deepEqual(ctx.notifications.at(-1), {
			message: "/btw failed: no server",
			type: "error",
		});
	});
});

test("parent command closes the split pane and removes payload when agent start fails", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(
			store,
			herdrExec({ code: 1, stdout: "", stderr: "pi not found" }),
		);
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.equal(harness.execCalls.length, 6);
		assert.deepEqual(harness.execCalls[5]?.args, ["pane", "close", "w1:p9"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
		assert.deepEqual(ctx.notifications.at(-1), {
			message: "/btw failed: pi not found",
			type: "error",
		});
	});
});

test("parent retains payload and warns when failed agent cleanup cannot close its pane", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			if (args[0] === "agent" && args[1] === "start") return { code: 1, stdout: "", stderr: "pi not found" };
			return { code: 1, stdout: "", stderr: "close failed" };
		});
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.deepEqual(harness.execCalls.at(-1)?.args, ["pane", "close", "w1:p9"]);
		assert.deepEqual(store.removed, []);
		assert.equal(ctx.notifications.at(-1)?.type, "warning");
		assert.match(ctx.notifications.at(-1)?.message ?? "", /could not be closed.*cleanup is deferred/);
	});
});

test("parent closes split pane when agent start throws", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			if (args[0] === "pane" && args[1] === "close") return { code: 0, stdout: "", stderr: "" };
			throw new Error("spawn failed");
		});
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.equal(harness.execCalls.length, 6);
		assert.deepEqual(harness.execCalls[0]?.args.slice(0, 2), ["pane", "split"]);
		assert.deepEqual(harness.execCalls[4]?.args.slice(0, 2), ["agent", "start"]);
		assert.deepEqual(harness.execCalls[5]?.args, ["pane", "close", "w1:p9"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
		assert.match(ctx.notifications.at(-1)?.message ?? "", /spawn failed/);
	});
});

test("parent does not guess pane ownership after a timed-out split", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({
			code: 1,
			stdout: "",
			stderr: "timeout",
			killed: true,
		}));
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.deepEqual(harness.execCalls.map(({ args }) => args), [
			["pane", "split", "--pane", "w1:p1", "--direction", "right", "--cwd", "/tmp/project", "--focus"],
		]);
		assert.deepEqual(store.removed, [store.payloadPath]);
		assert.equal(ctx.notifications.at(-1)?.type, "error");
		assert.match(ctx.notifications.at(-1)?.message ?? "", /timeout/);
	});
});

test("parent rejects a malformed successful agent start response", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			}
			if (args[0] === "agent" && args[1] === "start") {
				return { code: 0, stdout: "not json", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.deepEqual(harness.execCalls.at(-1)?.args, ["pane", "close", "w1:p9"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
		assert.equal(ctx.notifications.at(-1)?.type, "error");
		assert.match(ctx.notifications.at(-1)?.message ?? "", /invalid or non-interactive/);
	});
});

test("parent does not guess pane ownership when split output has no pane ID", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "not json", stderr: "" }));
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.equal(harness.execCalls.length, 1);
		assert.deepEqual(harness.execCalls[0]?.args.slice(0, 2), ["pane", "split"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
		assert.equal(ctx.notifications.at(-1)?.type, "error");
		assert.match(ctx.notifications.at(-1)?.message ?? "", /pane ID/);
	});
});

test("parent does not retry killed pane contention and reconciles an agent in its exact pane", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			}
			if (args[0] === "agent" && args[1] === "start") {
				return { code: 1, stdout: "", stderr: JSON.stringify({ error: { code: "agent_pane_busy" } }), killed: true };
			}
			if (args[0] === "agent" && args[1] === "wait") {
				return {
					code: 0,
					stdout: JSON.stringify({
						result: { type: "agent_info", agent: { pane_id: "w1:p9", agent_status: "idle" } },
					}),
					stderr: "",
				};
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		const startCalls = harness.execCalls.filter(({ args }) => args[0] === "agent" && args[1] === "start");
		const startArgs = startCalls[0]?.args;
		const waitArgs = harness.execCalls.find(({ args }) => args[0] === "agent" && args[1] === "wait")?.args;
		assert.equal(startCalls.length, 1);
		assert.deepEqual(waitArgs, [
			"agent",
			"wait",
			startArgs?.[2],
			"--until",
			"idle",
			"--until",
			"working",
			"--until",
			"blocked",
			"--until",
			"done",
			"--timeout",
			"5000",
		]);
		assert.deepEqual(store.removed, []);
		assert.equal(harness.execCalls.some(({ args }) => args[0] === "pane" && args[1] === "close"), false);
	});
});

test("parent closes its known pane when reconciliation finds the named agent elsewhere", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			}
			if (args[0] === "agent" && args[1] === "start") {
				return { code: 1, stdout: "", stderr: "timeout", killed: true };
			}
			if (args[0] === "agent" && args[1] === "wait") {
				return {
					code: 0,
					stdout: JSON.stringify({
						result: { type: "agent_info", agent: { pane_id: "w1:p77", agent_status: "idle" } },
					}),
					stderr: "",
				};
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		await harness.commands.get("btw")?.handler("question", createCommandContext());
		harness.cleanup();

		assert.deepEqual(harness.execCalls.at(-1)?.args, ["pane", "close", "w1:p9"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
	});
});

test("parent cleans up its known pane when ambiguous agent start reconciliation finds no agent", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			}
			if (args[0] === "agent" && args[1] === "start") {
				return { code: 1, stdout: "", stderr: "timeout", killed: true };
			}
			if (args[0] === "agent" && args[1] === "wait") {
				return {
					code: 1,
					stdout: "",
					stderr: JSON.stringify({ error: { code: "agent_not_found", message: "not found" } }),
				};
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.deepEqual(harness.execCalls.at(-1)?.args, ["pane", "close", "w1:p9"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
		assert.equal(ctx.notifications.at(-1)?.type, "error");
	});
});

test("parent retains payload when killed reconciliation reports partial not-found output", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async (_command, args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return { code: 0, stdout: PANE_SPLIT_STDOUT, stderr: "" };
			}
			if (args[0] === "agent" && args[1] === "start") {
				return { code: 1, stdout: "", stderr: "timeout", killed: true };
			}
			if (args[0] === "agent" && args[1] === "wait") {
				return {
					code: 1,
					stdout: "",
					stderr: JSON.stringify({ error: { code: "agent_not_found", message: "not found" } }),
					killed: true,
				};
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.deepEqual(store.removed, []);
		assert.equal(ctx.notifications.at(-1)?.type, "warning");
		assert.match(ctx.notifications.at(-1)?.message ?? "", /cleanup is deferred/);
	});
});

test("parent command applies configured tools, split, and auto-submit", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const configStore = new FakeConfigStore();
		configStore.config.btw = { autoSubmit: true, tools: "none", split: "down" };
		const harness = await createHarness(store, herdrExec(), configStore);
		await harness.commands.get("btw")?.handler("question", createCommandContext());
		harness.cleanup();

		assert.deepEqual(store.created[0]?.config, configStore.config.btw);
		const splitArgs = harness.execCalls[0]?.args ?? [];
		const args = harness.execCalls[4]?.args ?? [];
		assert.deepEqual(
			splitArgs.slice(splitArgs.indexOf("--direction"), splitArgs.indexOf("--direction") + 2),
			["--direction", "down"],
		);
		assert.equal(args.at(-1), "/btw --launch-draft");
		assert.equal(args.at(-2), "--no-tools");
		assert.equal([...splitArgs, ...args].some((arg) => arg.includes("question")), false);
	});
});

test("parent uses task profile without a current model", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, herdrExec());
		const ctx = createCommandContext();
		ctx.model = undefined;
		await harness.commands.get("btw")?.handler("question", ctx);
		harness.cleanup();

		assert.equal(store.created[0]?.metadata.model, null);
		const args = harness.execCalls[4]?.args ?? [];
		assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), [
			"--model",
			"test-provider/test-model",
		]);
		assert.deepEqual(args.slice(args.indexOf("--thinking"), args.indexOf("--thinking") + 2), [
			"--thinking",
			"high",
		]);
	});
});

test("parent launches with defaults and warns once when config has issues", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const configStore = new FakeConfigStore();
		configStore.issues = [{ kind: "invalid-value", key: "btw.split", message: "must be one of right, down" }];
		const harness = await createHarness(store, herdrExec(), configStore);
		const ctx = createCommandContext();
		await harness.commands.get("btw")?.handler("question", ctx);
		await harness.commands.get("btw")?.handler("config show", ctx);
		harness.cleanup();

		assert.equal(store.created.length, 1);
		assert.deepEqual(ctx.notifications.filter(({ type }: { type: string }) => type === "warning"), [{
			message: "pi-herdr-tools config issues (/agent/config/pi-herdr-tools/config.json): btw.split: must be one of right, down; defaults replace invalid settings.",
			type: "warning",
		}]);
	});
});

test("parent omits the launch-draft sentinel when auto-submit is off or there is no draft", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const configStore = new FakeConfigStore();
		const harness = await createHarness(store, herdrExec(), configStore);
		const command = harness.commands.get("btw");

		// auto-submit off (default) with a question -> no sentinel
		await command?.handler("question", createCommandContext());
		assert.equal(
			(harness.execCalls[4]?.args ?? []).some((arg) => arg.includes("--launch-draft")),
			false,
		);

		// auto-submit on but no draft question -> no sentinel
		configStore.config.btw = { ...DEFAULT_CONFIG, autoSubmit: true };
		await command?.handler("", createCommandContext());
		harness.cleanup();
		assert.equal(
			(harness.execCalls[9]?.args ?? []).some((arg) => arg.includes("--launch-draft")),
			false,
		);
	});
});

test("parent merge scan appends the transcript passively and auto-submits the prompt", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const payload = store.readValue;
		store.mergeRequest = {
			protocolVersion: MERGE_PROTOCOL_VERSION,
			requestId: "req-42",
			launchId: payload.launchId,
			parentSessionId: payload.parentSessionId,
			capability: payload.capability,
			createdAt: "2026-07-15T00:05:00.000Z",
			summary: "packaged transcript from the side thread",
			prompt: "apply the side-thread findings",
		} satisfies MergeRequest;
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		const ctx = createCommandContext();

		await harness.commands.get("btw")?.handler("merge", ctx);
		harness.cleanup();

		assert.equal(harness.sentMessages.length, 1);
		const sent = harness.sentMessages[0];
		assert.equal(sent?.message.customType, MERGE_CUSTOM_TYPE);
		assert.equal(sent?.message.display, true);
		assert.match(sent?.message.content ?? "", /<btw-merge>\npackaged transcript from the side thread\n<\/btw-merge>/);
		assert.deepEqual(sent?.options, { triggerTurn: false });
		// The transcript itself never triggers a turn; the prompt does.
		assert.deepEqual(harness.sentUserMessages, ["apply the side-thread findings"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
		assert.match(ctx.notifications.at(-1)?.message ?? "", /delivered 1/);
	});
});

test("parent does not reuse auth for a model selected during authentication", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const payload = store.readValue;
		store.mergeRequest = {
			protocolVersion: MERGE_PROTOCOL_VERSION,
			requestId: "req-auth-race",
			launchId: payload.launchId,
			parentSessionId: payload.parentSessionId,
			capability: payload.capability,
			createdAt: "2026-07-15T00:05:00.000Z",
			summary: "auth race summary",
			prompt: "auth race prompt",
		} satisfies MergeRequest;
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		const ctx = createCommandContext();
		let resolveAuth: ((value: { ok: boolean }) => void) | undefined;
		let resolveAuthStarted: (() => void) | undefined;
		const authStarted = new Promise<void>((resolve) => (resolveAuthStarted = resolve));
		ctx.modelRegistry.getApiKeyAndHeaders = () => {
			resolveAuthStarted?.();
			return new Promise<{ ok: boolean }>((resolve) => {
				resolveAuth = resolve;
			});
		};
		await harness.emit("session_start", { reason: "startup" }, ctx);
		await harness.emit("session_shutdown", { reason: "test" }, {});

		const scan = harness.commands.get("btw")?.handler("merge", ctx);
		await authStarted;
		ctx.model = { provider: "other-provider", id: "other-model" };
		resolveAuth?.({ ok: true });
		await scan;
		harness.cleanup();

		assert.ok(store.mergeRequest);
		assert.deepEqual(store.removed, []);
		assert.equal(harness.sentMessages.length, 0);
		assert.equal(harness.sentUserMessages.length, 0);
	});
});

test("parent cancels an in-flight merge scan on session shutdown", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const payload = store.readValue;
		store.mergeRequest = {
			protocolVersion: MERGE_PROTOCOL_VERSION,
			requestId: "req-shutdown-race",
			launchId: payload.launchId,
			parentSessionId: payload.parentSessionId,
			capability: payload.capability,
			createdAt: "2026-07-15T00:05:00.000Z",
			summary: "shutdown race summary",
			prompt: "shutdown race prompt",
		} satisfies MergeRequest;
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		const ctx = createCommandContext();
		let resolveAuth: ((value: { ok: boolean }) => void) | undefined;
		let resolveAuthStarted: (() => void) | undefined;
		const authStarted = new Promise<void>((resolve) => (resolveAuthStarted = resolve));
		ctx.modelRegistry.getApiKeyAndHeaders = () => {
			resolveAuthStarted?.();
			return new Promise<{ ok: boolean }>((resolve) => {
				resolveAuth = resolve;
			});
		};
		await harness.emit("session_start", { reason: "startup" }, ctx);

		const scan = harness.commands.get("btw")?.handler("merge", ctx);
		await authStarted;
		await harness.emit("session_shutdown", { reason: "quit" }, {});
		resolveAuth?.({ ok: true });
		await scan;
		harness.cleanup();

		assert.ok(store.mergeRequest);
		assert.deepEqual(store.removed, []);
		assert.equal(harness.sentMessages.length, 0);
		assert.equal(harness.sentUserMessages.length, 0);
	});
});

test("parent defers startup merge recovery until after initial rendering", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const payload = store.readValue;
		store.mergeRequest = {
			protocolVersion: MERGE_PROTOCOL_VERSION,
			requestId: "req-startup",
			launchId: payload.launchId,
			parentSessionId: payload.parentSessionId,
			capability: payload.capability,
			createdAt: "2026-07-15T00:05:00.000Z",
			summary: "startup summary",
			prompt: "startup prompt",
		} satisfies MergeRequest;
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		const ctx = createCommandContext();

		await harness.emit("session_start", { reason: "startup" }, ctx);
		assert.equal(harness.sentMessages.length, 0);
		assert.deepEqual(harness.sentUserMessages, []);

		await new Promise<void>((resolve) => setImmediate(resolve));
		harness.cleanup();
		assert.deepEqual(store.operations.slice(0, 2), ["removeStale", "listLaunchPayloadPaths"]);
		assert.equal(harness.sentMessages.length, 1);
		assert.deepEqual(harness.sentUserMessages, ["startup prompt"]);
	});
});

test("parent defers merge delivery while busy and delivers on agent_settled", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const payload = store.readValue;
		store.mergeRequest = {
			protocolVersion: MERGE_PROTOCOL_VERSION,
			requestId: "req-busy",
			launchId: payload.launchId,
			parentSessionId: payload.parentSessionId,
			capability: payload.capability,
			createdAt: "2026-07-15T00:05:00.000Z",
			summary: "deferred summary",
			prompt: "deferred prompt",
		} satisfies MergeRequest;
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		const ctx = createCommandContext();
		let idle = false;
		ctx.isIdle = () => idle;

		await harness.commands.get("btw")?.handler("merge", ctx);
		assert.equal(harness.sentMessages.length, 0);
		assert.deepEqual(harness.sentUserMessages, []);
		assert.ok(store.mergeRequest);
		assert.deepEqual(store.removed, []);
		assert.match(ctx.notifications.at(-1)?.message ?? "", /pending/);

		idle = true;
		await harness.emit("agent_settled", {}, ctx);
		harness.cleanup();
		assert.equal(harness.sentMessages.length, 1);
		assert.deepEqual(harness.sentUserMessages, ["deferred prompt"]);
		assert.deepEqual(store.removed, [store.payloadPath]);
	});
});

test("parent rejects merges that fail capability validation", async () => {
	await withParentEnvironment(async () => {
		const store = new FakeStore();
		const payload = store.readValue;
		store.mergeRequest = {
			protocolVersion: MERGE_PROTOCOL_VERSION,
			requestId: "req-forged",
			launchId: payload.launchId,
			parentSessionId: payload.parentSessionId,
			capability: "f".repeat(64),
			createdAt: "2026-07-15T00:05:00.000Z",
			summary: "forged summary",
			prompt: "forged prompt",
		} satisfies MergeRequest;
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		const ctx = createCommandContext();

		await harness.commands.get("btw")?.handler("merge", ctx);
		harness.cleanup();

		assert.equal(harness.sentMessages.length, 0);
		assert.deepEqual(harness.sentUserMessages, []);
		assert.deepEqual(store.removed, [store.payloadPath]);
	});
});

test("child mode blocks prompts when the private payload cannot be read", async () => {
	await withChildEnvironment("/tmp/missing/payload.json", async () => {
		const store = new FakeStore();
		store.readError = new Error("payload missing");
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const notifications: Array<{ message: string; type: string }> = [];
		const result = await harness.handlers.get("input")?.[0]?.(
			{ text: "question", source: "interactive" },
			{ ui: { notify: (message: string, type: string) => notifications.push({ message, type }) } },
		);
		assert.deepEqual(result, { action: "handled" });
		assert.deepEqual(notifications, [{ message: "/btw is blocked: payload missing", type: "error" }]);
	});
});

test("child quit keeps the launch directory while a merge is pending", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();

		await harness.emit("session_shutdown", { reason: "reload" }, {});
		assert.deepEqual(store.removed, []);

		store.mergeRequest = { requestId: "req-1" };
		await harness.emit("session_shutdown", { reason: "quit" }, {});
		assert.deepEqual(store.removed, []);
		assert.equal(store.retained, 1);
	});
});

function createChildStartContext() {
	const editorText: string[] = [];
	const widgets: string[][] = [];
	const notifications: Array<{ message: string; type: string }> = [];
	return {
		ctx: {
			mode: "tui",
			ui: {
				setTitle: () => undefined,
				setWidget: (_name: string, lines: string[]) => widgets.push(lines),
				setEditorText: (text: string) => editorText.push(text),
				notify: (message: string, type: string) => notifications.push({ message, type }),
				theme: { fg: (_color: string, text: string) => text },
			},
		},
		editorText,
		notifications,
		widgets,
	};
}

test("child rearms its heartbeat after a session reload", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		assert.equal(harness.timers.length, 1);
		await Promise.resolve();
		const initialTouches = store.touchRuns;

		await harness.emit("session_shutdown", { reason: "reload" }, {});
		await harness.emit("session_start", { reason: "reload" }, { mode: "rpc" });
		harness.cleanup();

		assert.equal(harness.timers.length, 1);
		assert.equal(store.touchRuns, initialTouches + 1);
	});
});

test("child submits the auto-submit draft via the launch-draft sentinel, not session_start", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		store.readValue = fixturePayload({
			draftQuestion: "submit this",
			config: { ...DEFAULT_CONFIG, autoSubmit: true, tools: "none" },
		});
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const { ctx, editorText, widgets } = createChildStartContext();
		await harness.emit("session_start", { reason: "startup" }, ctx);

		// session_start must not send the draft: a message sent there lands in
		// the session entries before renderInitialMessages() and paints twice.
		assert.deepEqual(harness.sentUserMessages, []);
		assert.deepEqual(editorText, []);
		assert.match(widgets[0]?.join("\n") ?? "", /tool-free/);
		assert.equal(widgets[0]?.length, 1);

		// The sentinel (pi's initial message, processed after initial render)
		// performs the one-shot submit.
		const notifications: Array<{ message: string; type: string }> = [];
		const commandCtx = {
			sessionManager: { getEntries: () => [], getLeafId: () => null },
			ui: { notify: (message: string, type: string) => notifications.push({ message, type }) },
		};
		await harness.commands.get("btw")?.handler("--launch-draft", commandCtx);
		assert.deepEqual(harness.sentUserMessages, ["submit this"]);
		assert.deepEqual(notifications, []);

		// One-shot: a replay must not re-submit the draft.
		await harness.commands.get("btw")?.handler("--launch-draft", commandCtx);
		assert.deepEqual(harness.sentUserMessages, ["submit this"]);
	});
});

test("child prefills the editor for non-auto-submit drafts and ignores a stray sentinel", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		store.readValue = fixturePayload({ draftQuestion: "/foo behavior" });
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const { ctx, editorText } = createChildStartContext();
		await harness.emit("session_start", { reason: "startup" }, ctx);

		assert.equal(editorText[0]?.startsWith("\u200b/foo behavior"), true);
		assert.deepEqual(harness.sentUserMessages, []);
		assert.deepEqual(
			await harness.emit("input", { text: "\u200b/foo behavior", source: "interactive" }, {}),
			[{ action: "transform", text: "/foo behavior", images: undefined }],
		);

		// A sentinel against a non-auto-submit payload submits nothing.
		const notifications: Array<{ message: string; type: string }> = [];
		await harness.commands.get("btw")?.handler("--launch-draft", {
			sessionManager: { getEntries: () => [], getLeafId: () => null },
			ui: { notify: (message: string, type: string) => notifications.push({ message, type }) },
		});
		assert.deepEqual(harness.sentUserMessages, []);
	});
});

test("child uses the native prefix when model, tools, and thinking match the parent", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		const leadingSystem = {
			role: "system" as const,
			content: "parent system prompt",
			toolsAdded: [{ name: "read", description: "Read", parameters: { type: "object" } }],
			timestamp: 0,
		};
		const systemUpdate = {
			role: "system" as const,
			content: "",
			sections: { memory: "Remember this." },
			timestamp: 2,
		};
		store.readValue = fixturePayload({
			messages: [leadingSystem, ...store.readValue.messages, systemUpdate],
		});
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const ctx = { model: { provider: "test-provider", id: "test-model" } };

		const [startResult] = await harness.emit(
			"before_agent_start",
			{ systemPrompt: "child default prompt" },
			ctx,
		);
		assert.deepEqual(startResult, { systemPrompt: "parent system prompt" });

		const [contextResult] = await harness.emit(
			"context_with_system",
			{ messages: [
				{ role: "system", content: "child prompt", toolsAdded: [{ name: "read", description: "Read", parameters: { type: "object" } }], timestamp: 0 },
				{ role: "user", content: [{ type: "text", text: "side question" }], timestamp: 9 },
			] },
			ctx,
		);
		const messages = contextResult?.messages ?? [];
		// The parent transcript remains an exact prefix, including system deltas.
		// Pi's forced-prompt projection then collapses those deltas to the exact
		// parent prompt without recording or duplicating a child prompt.
		assert.deepEqual(messages.slice(0, 3), store.readValue.messages);
		assert.equal(messages.filter((message: { role?: string }) => message.role === "system").length, 2);
		assert.match(messages[3]?.content?.[0]?.text ?? "", /read-only snapshot of the parent session/);
		assert.match(messages[3]?.content?.[0]?.text ?? "", /side pane/);
		assert.equal(messages.at(-1)?.content?.[0]?.text, "side question");
	});
});

test("child retains Pi's system head when the parent snapshot has no system message", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const ctx = { model: { provider: "test-provider", id: "test-model" } };
		await harness.emit("before_agent_start", { systemPrompt: "child default prompt" }, ctx);
		const head = { role: "system", content: "parent system prompt", toolsAdded: [{ name: "read", description: "Read", parameters: { type: "object" } }], timestamp: 0 };
		const [result] = await harness.emit("context_with_system", {
			messages: [head, { role: "user", content: [{ type: "text", text: "side question" }], timestamp: 9 }],
		}, ctx);
		assert.deepEqual(result?.messages?.[0], head);
		assert.deepEqual(result?.messages?.[1], store.readValue.messages[0]);
		assert.equal(result?.messages?.at(-1)?.content?.[0]?.text, "side question");
	});
});

test("child falls back to the portable document when the prefix cannot match", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		store.readValue = fixturePayload({ config: { ...DEFAULT_CONFIG, tools: "read-only" } });
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const ctx = { model: { provider: "test-provider", id: "test-model" } };

		const [startResult] = await harness.emit(
			"before_agent_start",
			{ systemPrompt: "child default prompt" },
			ctx,
		);
		assert.match(startResult?.systemPrompt ?? "", /^child default prompt/);
		assert.match(startResult?.systemPrompt ?? "", /side pane/);

		const head = { role: "system", content: "child prompt", toolsAdded: [{ name: "read", description: "Read", parameters: { type: "object" } }], timestamp: 0 };
		const [contextResult] = await harness.emit(
			"context_with_system",
			{ messages: [head, { role: "user", content: [{ type: "text", text: "side question" }], timestamp: 9 }] },
			ctx,
		);
		const messages = contextResult?.messages ?? [];
		assert.equal(messages.length, 3);
		assert.deepEqual(messages[0], head);
		assert.match(messages[1]?.content?.[0]?.text ?? "", /read-only snapshot/);
		assert.match(messages[1]?.content?.[0]?.text ?? "", /<parent-conversation>/);
	});
});

function createChildMergeContext(options: { editor?: (title: string, prefill?: string) => Promise<string | undefined> } = {}) {
	const notifications: Array<{ message: string; type: string }> = [];
	const entries = [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-07-15T00:00:00.000Z",
			message: {
				role: "user",
				content: [{ type: "text", text: "side question" }],
				timestamp: 1,
			},
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-07-15T00:00:01.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "the finding" }],
				timestamp: 2,
			},
		},
	];
	const ctx = {
		mode: "tui" as const,
		hasUI: true,
		sessionManager: { getEntries: () => entries, getLeafId: () => "m2" },
		ui: {
			notify: (message: string, type: string) => notifications.push({ message, type }),
			editor:
				options.editor ??
				(async () => {
					throw new Error("editor must not open when a prompt is supplied");
				}),
		},
	};
	return { ctx, notifications };
}

async function withChildPaneId(paneId: string | undefined, run: () => Promise<void>): Promise<void> {
	const previous = process.env.HERDR_PANE_ID;
	if (paneId === undefined) delete process.env.HERDR_PANE_ID;
	else process.env.HERDR_PANE_ID = paneId;
	try {
		await run();
	} finally {
		if (previous === undefined) delete process.env.HERDR_PANE_ID;
		else process.env.HERDR_PANE_ID = previous;
	}
}

test("child merge packages the transcript with the prompt, refocuses the parent, and closes its pane", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		await withChildPaneId("w1:p9", async () => {
			const store = new FakeStore();
			const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
			harness.cleanup();
			const { ctx } = createChildMergeContext();

			await harness.commands.get("btw")?.handler("merge apply the findings", ctx);

			const request = store.mergeRequest as MergeRequest;
			assert.equal(request.prompt, "apply the findings");
			assert.match(request.summary, /User:\nside question/);
			assert.match(request.summary, /Assistant:\nthe finding/);
			assert.equal(request.launchId, store.readValue.launchId);
			assert.equal(request.capability, store.readValue.capability);
			assert.equal(request.parentSessionId, store.readValue.parentSessionId);
			// Close the loop: focus the parent pane, then close this one.
			assert.deepEqual(harness.execCalls, [
				{ command: "herdr", args: ["agent", "focus", "w1:p1"] },
				{ command: "herdr", args: ["pane", "close", "w1:p9"] },
			]);
		});
	});
});

test("child merge reports completed handoff when no Herdr pane can close", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		await withChildPaneId(undefined, async () => {
			const store = new FakeStore();
			const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
			harness.cleanup();
			const { ctx, notifications } = createChildMergeContext();

			await harness.commands.get("btw")?.handler("merge apply the findings", ctx);

			assert.ok(store.mergeRequest);
			assert.deepEqual(harness.execCalls, []);
			assert.match(notifications.at(-1)?.message ?? "", /Merge sent/);
		});
	});
});

test("child merge with no prompt composes one in the editor; cancellation writes nothing", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const editorCalls: Array<{ title: string; prefill?: string }> = [];
		const { ctx, notifications } = createChildMergeContext({
			editor: async (title: string, prefill?: string) => {
				editorCalls.push({ title, prefill });
				return undefined;
			},
		});
		await harness.commands.get("btw")?.handler("merge", ctx);
		assert.match(editorCalls[0]?.title ?? "", /Prompt for the parent/);
		assert.equal(store.mergeRequest, undefined);
		assert.match(notifications.at(-1)?.message ?? "", /cancelled/);
	});
});

test("child merge refuses bare merge without UI", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		let editorOpened = false;
		const { ctx, notifications } = createChildMergeContext({
			editor: async () => {
				editorOpened = true;
				return "prompt";
			},
		});
		ctx.hasUI = false;

		await harness.commands.get("btw")?.handler("merge", ctx);

		assert.equal(editorOpened, false);
		assert.equal(store.mergeRequest, undefined);
		assert.match(notifications.at(-1)?.message ?? "", /interactive UI/);
	});
});

test("child merge refuses an empty side thread", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const notifications: Array<{ message: string; type: string }> = [];
		const ctx = {
			sessionManager: { getEntries: () => [], getLeafId: () => null },
			ui: {
				notify: (message: string, type: string) => notifications.push({ message, type }),
			},
		};
		await harness.commands.get("btw")?.handler("merge apply the findings", ctx);
		assert.equal(store.mergeRequest, undefined);
		assert.deepEqual(harness.execCalls, []);
		assert.match(notifications.at(-1)?.message ?? "", /no conversation yet/);
	});
});

test("child merge fails closed when pending-delivery lookup fails", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		store.mergeReadError = new Error("mailbox unavailable");
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const { ctx, notifications } = createChildMergeContext();

		await harness.commands.get("btw")?.handler("merge another prompt", ctx);

		assert.equal(store.mergeRequest, undefined);
		assert.deepEqual(harness.execCalls, []);
		assert.equal(notifications.at(-1)?.type, "error");
		assert.match(notifications.at(-1)?.message ?? "", /could not check pending delivery: mailbox unavailable/);
	});
});

test("child merge refuses to stack a second request on a pending one", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		const store = new FakeStore();
		store.mergeRequest = { requestId: "req-1" };
		const harness = await createHarness(store, async () => ({ code: 0, stdout: "", stderr: "" }));
		harness.cleanup();
		const notifications: Array<{ message: string; type: string }> = [];
		const ctx = {
			sessionManager: { getEntries: () => [], getLeafId: () => null },
			ui: {
				notify: (message: string, type: string) => notifications.push({ message, type }),
				editor: async () => "should not be reached",
			},
		};
		await harness.commands.get("btw")?.handler("merge another prompt", ctx);
		assert.deepEqual(store.mergeRequest, { requestId: "req-1" });
		assert.match(notifications.at(-1)?.message ?? "", /already sent/);
	});
});


/** Rex exec stub: the caller's block belongs to session:s; a split returns block:new. */
async function rexExec(_command: string, args: string[]): Promise<ExecResult> {
	if (args[0] === "block" && args[1] === "inspect") {
		return { code: 0, stdout: JSON.stringify({ session_id: "session:s", block: { block_id: args[2], window_id: "window:w" } }), stderr: "" };
	}
	if (args[0] === "split") return { code: 0, stdout: JSON.stringify({ block_ids: ["block:new"] }), stderr: "" };
	return { code: 0, stdout: "", stderr: "" };
}

test("parent command in a Rex pane starts Pi directly in a new split without leaking the question", async () => {
	await withParentEnvironment(async () => {
		await withRexBlock("block:parent", async () => {
			const store = new FakeStore();
			const harness = await createHarness(store, rexExec);
			const ctx = createCommandContext();
			await harness.commands.get("btw")?.handler("  secret question  ", ctx);
			harness.cleanup();

			const payload = store.created[0];
			assert.equal(payload?.parentPaneId, "block:parent");
			assert.deepEqual(store.removed, []);
			assert.deepEqual(harness.execCalls.map(({ args }) => args.slice(0, 2)), [["block", "inspect"], ["split", "-b"]]);
			const split = harness.execCalls[1]!.args;
			assert.deepEqual(split.slice(0, split.indexOf("--") + 2), [
				"split", "-b", "block:parent", "--split", "right", "-s", "session:s", "-c", ctx.cwd,
				"--label", split[split.indexOf("--label") + 1]!, "--focus=true", "--json", "--", "pi",
			]);
			assert.deepEqual(split.slice(split.indexOf("--pi-herdr-btw-payload"), split.indexOf("--pi-herdr-btw-payload") + 2), [
				"--pi-herdr-btw-payload", store.payloadPath,
			]);
			assert.equal(split.some((arg) => arg.includes("secret question")), false);
		});
	});
});

test("parent command in a Rex pane removes the payload when the split fails", async () => {
	await withParentEnvironment(async () => {
		await withRexBlock("block:parent", async () => {
			const store = new FakeStore();
			const harness = await createHarness(store, async (command, args) => args[0] === "split"
				? { code: 1, stdout: "", stderr: "Error: anchor block not found" }
				: await rexExec(command, args));
			const ctx = createCommandContext();
			await harness.commands.get("btw")?.handler("question", ctx);
			harness.cleanup();
			assert.deepEqual(store.removed, [store.payloadPath]);
		});
	});
});

test("parent command in a Rex pane keeps the payload when the split outcome is unknown", async () => {
	await withParentEnvironment(async () => {
		await withRexBlock("block:parent", async () => {
			const store = new FakeStore();
			const harness = await createHarness(store, async (command, args) => args[0] === "split"
				? { code: 1, stdout: "", stderr: "", killed: true }
				: await rexExec(command, args));
			const ctx = createCommandContext();
			await harness.commands.get("btw")?.handler("question", ctx);
			harness.cleanup();
			assert.deepEqual(store.removed, []);
		});
	});
});

test("child merge in a Rex pane refocuses the parent block and closes its own block", async () => {
	await withChildEnvironment("/tmp/pi-herdr-btw-test/launch-123/payload.json", async () => {
		await withRexBlock("block:child", async () => {
			const store = new FakeStore();
			const harness = await createHarness(store, rexExec);
			harness.cleanup();
			const { ctx, notifications } = createChildMergeContext();

			await harness.commands.get("btw")?.handler("merge apply the findings", ctx);

			assert.ok(store.mergeRequest);
			const parent = store.created[0]?.parentPaneId ?? fixturePayload().parentPaneId;
			assert.deepEqual(harness.execCalls.map(({ args }) => args), [
				["block", "inspect", "block:child", "--json"],
				["block", "focus", "-s", "session:s", parent],
				["block", "close", "-s", "session:s", "block:child"],
			]);
			assert.deepEqual(notifications, []);
		});
	});
});
