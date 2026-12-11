import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigIssue } from "@henryqw/pi-config-store";
import { spawnBounded, type Exec as BoundedExec } from "@henryqw/pi-process";
import { PullRequestCommentSweep, StaleSweepStart } from "../extensions/pr-comment-sweep.ts";
import { PullRequestBranchUpdater } from "../extensions/pr-update-branch.ts";
import { PullRequestCiFixer, StaleCiCollect } from "../extensions/pr-ci.ts";
import { PullRequestWorkPublisher } from "../extensions/pr-publish-work.ts";
import { DEFAULT_PR_POLICY, type PrPolicy } from "../extensions/pr-run.ts";
import type {
	AgentBeforeSettleEventResult,
	ExecOptions,
	ExecResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import type { PrCommandHandler } from "../extensions/pr-command.ts";
import {
	GitHubRateLimitError,
	GitHubRepositoryLookupError,
	PullRequestLoadError,
	pullRequestObservation,
	type CurrentPullRequest,
	type CurrentPullRequestDiscovery,
	type NamedPullRequest,
	type PullRequestLoadContext,
} from "../extensions/pr-github.ts";
import pullRequestExtension, { discoveryExec } from "../extensions/pr.ts";
import { canonicalWorktree } from "../extensions/pr-execution.ts";

type Loader = (
	pi: Pick<ExtensionAPI, "exec">,
	context: PullRequestLoadContext,
	inspectedLocal?: unknown,
	observation?: unknown,
) => Promise<CurrentPullRequest | CurrentPullRequestDiscovery | null>;
type EventHandler = (event: unknown, context: ExtensionContext) => Promise<AgentBeforeSettleEventResult | void> | AgentBeforeSettleEventResult | void;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type ExtensionDependencies = NonNullable<Parameters<typeof pullRequestExtension>[1]>;
type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(reason?: unknown): void;
};
type Exec = (
	command: string,
	args: string[],
	options?: ExecOptions,
) => Promise<ExecResult> | ExecResult;

const plain = (text: string) => text.replace(/\x1b\]8;;.*?\x1b\\/g, "");
const widgetLine = (text: string): string[] => [text];
const routeRunId = "11111111-1111-4111-8111-111111111111";
const routingWidgetLine = widgetLine("⠋ Checking pull request…");
const multiplexerVariables = ["HERDR_ENV", "HERDR_WORKSPACE_ID", "HERDR_PANE_ID", "REX_BLOCK", "REX_BIN_DIR"] as const;
const inheritedHerdrEnvironment = Object.fromEntries(multiplexerVariables.map((key) => [key, process.env[key]]));

before(() => {
	for (const key of multiplexerVariables) delete process.env[key];
});

after(() => {
	for (const [key, value] of Object.entries(inheritedHerdrEnvironment)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

function waitForAbort(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

function currentPullRequest(overrides: {
	conditions?: Partial<CurrentPullRequest["conditions"]>;
	lifecycle?: CurrentPullRequest["lifecycle"];
	approved?: boolean;
	provenance?: CurrentPullRequest["target"]["provenance"];
} = {}): CurrentPullRequest {
	return {
		id: "PR_kwDOExample",
		number: 42,
		url: new URL("https://github.com/acme/project/pull/42"),
		host: "github.com",
		approved: overrides.approved ?? false,
		lifecycle: overrides.lifecycle ?? "open",
		conditions: {
			draft: false,
			baseUpdateRequired: false,
			conflict: false,
			changesRequested: false,
			unresolvedThreads: 0,
			ci: "none",
			review: "ready",
			policy: "ready", mergeability: "known",
			...overrides.conditions,
		},
		local: { worktree: "clean", head: "equal" },
		base: { repository: "acme/project", ref: "main", oid: "a".repeat(40) },
		head: { repository: "acme/project", ref: "feature/pr", oid: "b".repeat(40) },
		headFetchSource: "git@github.com:acme/project.git",
		target: {
			provenance: overrides.provenance ?? "configured",
			branch: "feature/pr",
			remote: "origin",
			ref: "feature/pr",
			repository: "acme/project",
			host: "github.com",
			fetchSource: "git@github.com:acme/project.git",
			remoteOid: "b".repeat(40),
		},
	};
}

function noPullRequest(ahead = 0): CurrentPullRequestDiscovery {
	return {
		kind: "none",
		creationTarget: {
			provenance: "inferred",
			branch: "feature/pr",
			remote: "origin",
			ref: "feature/pr",
			repository: "acme/project",
			host: "github.com",
			fetchSource: "git@github.com:acme/project.git",
			remoteOid: null,
		},
		branch: { ahead, worktree: "clean", relation: "distinct-ref" },
	};
}

function flush(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function execResult(stdout = "", code = 0, stderr = "", killed = false): ExecResult {
	return { stdout, stderr, code, killed, truncated: false };
}

async function withHerdrEnvironment(
	herdrEnv: string | undefined,
	workspaceId: string | undefined,
	run: () => Promise<void>,
): Promise<void> {
	const previous = {
		HERDR_ENV: process.env.HERDR_ENV,
		HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID,
	};
	if (herdrEnv === undefined) delete process.env.HERDR_ENV;
	else process.env.HERDR_ENV = herdrEnv;
	if (workspaceId === undefined) delete process.env.HERDR_WORKSPACE_ID;
	else process.env.HERDR_WORKSPACE_ID = workspaceId;
	try {
		await run();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function harness(options: {
	load: Loader;
	commandHandler?: PrCommandHandler;
	useDefaultCommandHandler?: boolean;
	useDefaultDiscovery?: boolean;
	theme?: (color: string, text: string) => string;
	exec?: Exec;
	sessionEntries?: unknown[];
	canonicalWorktree?: ExtensionDependencies["canonicalWorktree"];
	newRunId?: ExtensionDependencies["newRunId"];
	now?: ExtensionDependencies["now"];
	createBranchUpdater?: ExtensionDependencies["createBranchUpdater"];
	createPullRequestCreator?: ExtensionDependencies["createPullRequestCreator"];
	createCommentSweep?: ExtensionDependencies["createCommentSweep"];
	inspectSweepRecovery?: ExtensionDependencies["inspectSweepRecovery"];
	inspectBranchRecovery?: ExtensionDependencies["inspectBranchRecovery"];
	createCiFixer?: ExtensionDependencies["createCiFixer"];
	createWorkPublisher?: ExtensionDependencies["createWorkPublisher"];
	syncLocalHead?: ExtensionDependencies["syncLocalHead"];
	loadNamedPullRequest?: ExtensionDependencies["loadNamedPullRequest"];
	readRulesetBypass?: ExtensionDependencies["readRulesetBypass"];
	policy?: Partial<PrPolicy>;
	policyIssues?: ConfigIssue[];
	isIdle?: () => boolean;
	skillPath?: string;
}) {
	let sessionStart: EventHandler | undefined;
	let sessionShutdown: EventHandler | undefined;
	let agentSettled: EventHandler | undefined;
	let agentBeforeSettle: EventHandler | undefined;
	let turnStart: EventHandler | undefined;
	let toolResult: EventHandler | undefined;
	let command: Command | undefined;
	const tools: Tool[] = [];
	const messages: string[] = [];
	const statuses: Array<string | undefined> = [];
	const widgets: unknown[] = [];
	const notifications: Array<{ message: string; type: string | undefined }> = [];
	const execCalls: Array<{ command: string; args: string[]; options?: ExecOptions }> = [];
	const appended: Array<{ customType: string; data: unknown }> = [];
	const ui = {
		setStatus(_key: string, value: string | undefined) { statuses.push(value); },
		setWidget(_key: string, value: unknown) { widgets.push(value); },
		notify(message: string, type?: string) { notifications.push({ message, type }); },
		theme: {
			fg(color: string, text: string) { return options.theme?.(color, text) ?? text; },
		},
	};

	const extensionDependencies: ExtensionDependencies = {
		loadCurrentPullRequest: async (pi, context, inspectedLocal, observation) => {
			const loaded = await options.load(pi, context, inspectedLocal, observation);
			if (loaded && "kind" in loaded) return loaded;
			if (loaded) return { kind: "current", pullRequest: loaded };
			return noPullRequest();
		},
		canonicalWorktree: options.canonicalWorktree ?? (async (cwd, signal) => cwd === "/repo" ? cwd : await canonicalWorktree(cwd, signal)),
		newRunId: options.newRunId,
		now: options.now,
		createBranchUpdater: options.createBranchUpdater,
		createPullRequestCreator: options.createPullRequestCreator,
		createCommentSweep: options.createCommentSweep,
		inspectSweepRecovery: options.inspectSweepRecovery ?? (async () => false),
		inspectBranchRecovery: options.inspectBranchRecovery ?? (async () => false),
		createCiFixer: options.createCiFixer,
		createWorkPublisher: options.createWorkPublisher,
		syncLocalHead: options.syncLocalHead,
		loadNamedPullRequest: options.loadNamedPullRequest,
		readRulesetBypass: options.readRulesetBypass,
		refreshDelayMs: 0,
		statusPollMs: 0,
		loadPrPolicy: () => ({ status: "ok", source: "missing", value: { ...DEFAULT_PR_POLICY, ciWaitMinutes: 0, ...options.policy }, issues: options.policyIssues ?? [] }),
		needsFeedbackAttention: async () => false,
	};
	if (options.useDefaultDiscovery) delete extensionDependencies.loadCurrentPullRequest;
	if (!options.useDefaultCommandHandler) {
		extensionDependencies.createPrCommandHandler = () => options.commandHandler ?? (async () => "none");
	}

	pullRequestExtension({
		on(event: string, handler: unknown) {
			if (event === "session_start") sessionStart = handler as EventHandler;
			if (event === "session_shutdown") sessionShutdown = handler as EventHandler;
			if (event === "agent_settled") agentSettled = handler as EventHandler;
			if (event === "agent_before_settle") agentBeforeSettle = handler as EventHandler;
			if (event === "turn_start") turnStart = handler as EventHandler;
			if (event === "tool_result") toolResult = handler as EventHandler;
		},
		registerCommand(name: string, registered: Command) {
			if (name === "pr") command = registered;
		},
		registerTool(tool: Tool) {
			tools.push(tool);
		},
		getCommands() {
			return [
				"skill:pi-pr-create",
				"skill:pi-pr-publish-work",
				"skill:pi-pr-update-branch",
				"skill:pi-pr-comment-sweep",
				"skill:pi-pr-fix-ci",
			].map((name) => ({ name, source: "skill", sourceInfo: {
				origin: "package", path: options.skillPath ?? fileURLToPath(new URL(`../skills/${name.slice("skill:".length)}/SKILL.md`, import.meta.url)),
			} }));
		},
		sendUserMessage(content: string) {
			messages.push(content);
		},
		appendEntry(customType: string, data: unknown) {
			appended.push({ customType, data });
		},
		async exec(command: string, args: string[], execOptions?: ExecOptions) {
			execCalls.push({ command, args: [...args], options: execOptions });
			if (!options.exec) throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
			return options.exec(command, args, execOptions);
		},
	} as unknown as ExtensionAPI, extensionDependencies);

	const handler = <T>(value: T | undefined, name: string): T => {
		if (value === undefined) throw new Error(`Missing ${name} handler`);
		return value;
	};
	const context = (
		mode: "tui" | "rpc" = "rpc",
		sessionEntries: unknown[] = options.sessionEntries ?? [],
	): ExtensionContext => ({
		hasUI: true,
		mode,
		cwd: "/repo",
		signal: new AbortController().signal,
		isIdle: options.isIdle ?? (() => true),
		sessionManager: { getBranch: () => sessionEntries },
		ui,
	} as unknown as ExtensionContext);
	const callbackContext = (ctx: ExtensionContext): ExtensionContext => ({ ...ctx });

	return {
		tools,
		messages,
		statuses,
		widgets,
		notifications,
		execCalls,
		appended,
		context,
		async startNow(ctx: ExtensionContext): Promise<void> {
			await handler(sessionStart, "session_start")({} as never, callbackContext(ctx));
		},
		async start(ctx: ExtensionContext): Promise<void> {
			await handler(sessionStart, "session_start")({} as never, callbackContext(ctx));
			await flush();
		},
		async shutdown(ctx: ExtensionContext): Promise<void> {
			await handler(sessionShutdown, "session_shutdown")({} as never, callbackContext(ctx));
		},
		async beforeSettle(ctx: ExtensionContext, outcome = "completed") {
			return await handler(agentBeforeSettle, "agent_before_settle")({ outcome, entries: [], context: { canContinue: false } } as never, callbackContext(ctx));
		},
		async turn(ctx: ExtensionContext): Promise<void> {
			await handler(turnStart, "turn_start")({} as never, callbackContext(ctx));
		},
		async settle(ctx: ExtensionContext, aborted = false): Promise<void> {
			await handler(agentSettled, "agent_settled")({ aborted } as never, callbackContext(ctx));
		},
		async tool(event: unknown, ctx: ExtensionContext): Promise<void> {
			await handler(toolResult, "tool_result")(event, callbackContext(ctx));
			await flush();
		},
		async callTool(
			name: string,
			params: unknown,
			ctx: ExtensionContext,
			signal = new AbortController().signal,
		) {
			const registered = tools.find((tool) => tool.name === name);
			if (!registered) throw new Error(`Missing ${name} tool`);
			return await registered.execute(
				"tool-call",
				params as never,
				signal,
				undefined,
				callbackContext(ctx) as ExtensionToolContext,
			);
		},
		command(): Command {
			const registered = handler(command, "pr command");
			return {
				...registered,
				handler: (args, ctx) => registered.handler(args, callbackContext(ctx) as ExtensionCommandContext),
			};
		},
	};
}

test("registers tools with flat object roots and strict actions", async () => {
	const app = harness({ async load() { return { kind: "inactive" }; } });
	const expected = new Map([
		["pi_git_commit", ["inspect", "commit"]],
		["pi_pr_update_branch", ["rebase", "continue", "publish"]],
		["pi_pr_create", ["prepare", "inspect", "commit", "verify", "push", "publish"]],
		["pi_pr_publish_work", ["inspect", "commit", "validate", "publish"]],
		["pi_pr_sweep", ["start", "resume", "show", "record", "commit", "adopt", "validate", "publish", "refresh", "resolve", "finalize"]],
		["pi_pr_fix_ci", ["collect", "publish"]],
		["git_conflict", ["list", "show", "resolve"]],
	]);

	assert.deepEqual(app.tools.map(({ name }) => name), [...expected.keys(), "pi_git_pr", "pi_pr_status", "pi_pr_merge"]);
	for (const tool of app.tools) {
		// The conflict tool holds no workflow authority, so models and Codemode scripts may call it in parallel.
		if (tool.name === "git_conflict") assert.equal(tool.exposure, "codemode");
		else {
			assert.equal(tool.executionMode, "sequential", tool.name);
			// Codemode scripts must not batch guarded actions or filter their results; `only` mode keeps model-only tools declared.
			assert.equal(tool.exposure, "model-only", tool.name);
		}
		// Strict OpenAI-compatible endpoints reject a root without type "object"; Claude Code drops a root union.
		const schema = tool.parameters as unknown as {
			type?: string;
			anyOf?: unknown;
			additionalProperties?: boolean;
			required?: string[];
			properties: { action: { anyOf: Array<{ const: string }> }; projectPath: { type: string } };
		};
		assert.equal(schema.type, "object", tool.name);
		assert.equal(schema.anyOf, undefined, tool.name);
		assert.equal(schema.additionalProperties, false, tool.name);
		assert.equal(schema.properties.projectPath.type, "string", tool.name);
		assert.equal(schema.required?.includes("projectPath") ?? false, false, tool.name);
		if (!expected.has(tool.name)) continue;
		assert.deepEqual(schema.required, ["pi_git_commit", "git_conflict"].includes(tool.name) ? ["action"] : ["runId", "action"], tool.name);
		assert.deepEqual(schema.properties.action.anyOf.map(({ const: value }) => value), expected.get(tool.name), tool.name);
	}
	// Flat parameters cannot express action-dependent requirements; reject invalid combinations at execution.
	const ctx = app.context();
	const guard = { epoch: 1, runId: "run", generation: 1, fingerprint: "a".repeat(64) };
	for (const [name, args] of [
		["pi_git_commit", { action: "commit", ownedPaths: [] }],
		["pi_pr_sweep", { runId: routeRunId, action: "refresh", guard, checks: [] }],
		["pi_pr_create", { runId: routeRunId, action: "commit", ownedPaths: [] }],
		["pi_pr_update_branch", { runId: routeRunId, action: "rebase", extra: true }],
		["pi_pr_fix_ci", { runId: routeRunId, action: "unknown" }],
		["git_conflict", { action: "resolve", path: "f.txt", resolutions: [{ block: 1, id: "a".repeat(12), side: "@mine" }] }],
	] as const) {
		await assert.rejects(app.callTool(name, args, ctx), /do not match one action/, name);
	}
});

for (const [route, drift] of [
	["update-branch", "local"], ["sweep", "local"], ["fix-ci", "local"],
	["update-branch", "published"], ["update-branch", "base"], ["update-branch", "conflict"],
	["update-branch", "rediscovery-head"], ["update-branch", "abort"], ["update-branch", "tool-abort"],
] as const) test(`queued ${route} replans ${drift} drift in the same /pr`, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-pr-stale-route-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "worktree");
	const bare = join(dir, "remote.git");
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });
	execFileSync("git", ["init", "--initial-branch=main", root], { stdio: "ignore" });
	git("config", "user.name", "Stale Route Test");
	git("config", "user.email", "stale@example.test");
	writeFileSync(join(root, "file.txt"), "original\n");
	git("add", "file.txt");
	git("commit", "-m", "initial");
	git("switch", "-c", "feature/pr");
	writeFileSync(join(root, "feature.txt"), "feature\n");
	git("add", "feature.txt");
	git("commit", "-m", "feature");
	const original = git("rev-parse", "HEAD");
	const destination = "git@github.com:acme/project.git";
	git("remote", "add", "origin", destination);
	git("push", bare, `${original}:refs/heads/feature/pr`);
	git("switch", "main");
	writeFileSync(join(root, "base.txt"), "base\n");
	git("add", "base.txt");
	git("commit", "-m", "base");
	const base = git("rev-parse", "HEAD");
	git("switch", "feature/pr");
	let authority = currentPullRequest({ conditions: { conflict: route === "update-branch", changesRequested: route === "sweep", ci: route === "fix-ci" ? "failure" : "success" } });
	authority = { ...authority, base: { ...authority.base, oid: base }, head: { ...authority.head, oid: original },
		target: { ...authority.target, remoteOid: original } };
	const pushes: string[][] = [];
	const ciAuthorities: string[] = [];
	const reservations: Array<{ run: unknown; head: string; base: string; lease: string | null }> = [];
	const exec: BoundedExec = async (command, args, options) => {
		assert.equal(args.includes("rebase"), false, "the existing merge must never be rebased");
		if (command === "gh" && args[0] === "repo") return execResult(JSON.stringify({ nameWithOwner: "acme/project", url: "https://github.com/acme/project" }));
		if (command === "gh" && args[0] === "api") {
			assert.equal(/\/check-runs|\/actions\//.test(args.at(-1) ?? ""), false, "stale CI must cancel before reading evidence");
			const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
			return execResult(JSON.stringify({ data: { repository: { pullRequest: { comments: empty, reviews: empty, reviewThreads: empty } } } }));
		}
		if (command === "git" && ["push", "ls-remote"].includes(args[0]!)) {
			if (args[0] === "push") pushes.push([...args]);
			args = args.map((arg) => arg === destination ? bare : arg);
		}
		return await spawnBounded(command, args, options);
	};
	const ids = [routeRunId, "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
	let run = 0;
	let abortDiscovery: AbortController | undefined;
	const app = harness({
		async load() {
			abortDiscovery?.abort(new Error("tool cancelled during authority read"));
			const remoteHead = git("ls-remote", bare, "refs/heads/feature/pr").split("\t")[0]!;
			return { ...authority, head: { ...authority.head, oid: remoteHead }, target: { ...authority.target, remoteOid: remoteHead },
				local: { worktree: "clean", head: git("rev-parse", "HEAD") === remoteHead ? "equal" : "ahead" } };
		},
		useDefaultCommandHandler: true, isIdle: () => false, newRunId: () => ids[run++]!,
		async canonicalWorktree() { return root; },
		createBranchUpdater: (options) => {
			reservations.push({ run: options.run, head: options.authority.head.oid, base: options.authority.base.oid, lease: options.authority.target.remoteOid });
			return new PullRequestBranchUpdater({ ...options, exec, agentDir: join(dir, "agent") });
		},
		createCommentSweep: (options) => new PullRequestCommentSweep({ ...options, exec, agentDir: join(dir, "agent") }),
		createWorkPublisher: (options) => new PullRequestWorkPublisher({ ...options, exec, agentDir: join(dir, "agent") }),
		createCiFixer: (options) => {
			reservations.push({ run: options.run, head: options.authority.head.oid, base: options.authority.base.oid, lease: options.authority.target.remoteOid });
			ciAuthorities.push(options.authority.head.oid);
			return new PullRequestCiFixer({ ...options, exec, agentDir: join(dir, "agent") });
		},
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		if (drift === "base") {
			git("switch", "main");
			git("commit", "--allow-empty", "-m", "advance base");
			authority.base = { ...authority.base, oid: git("rev-parse", "HEAD") };
			git("switch", "feature/pr");
		} else if (drift !== "conflict") git("merge", "--no-ff", "main", "-m", "merge main locally");
		const merged = git("rev-parse", "HEAD");
		if (drift !== "local" && drift !== "base") {
			if (drift !== "conflict") git("push", bare, `${merged}:refs/heads/feature/pr`);
			authority.conditions = { ...authority.conditions, conflict: false, ci: "failure" };
		}
		const queued = await app.beforeSettle(ctx);
		const tool = route === "fix-ci" ? "pi_pr_fix_ci" : route === "sweep" ? "pi_pr_sweep" : "pi_pr_update_branch";
		const action = route === "fix-ci" ? "collect" : route === "sweep" ? "start" : "rebase";
		assert.match(JSON.stringify(queued), route === "fix-ci" ? /pi-pr-fix-ci/ : route === "sweep" ? /pi-pr-comment-sweep/ : /pi-pr-update-branch/);
		if (drift === "tool-abort") {
			abortDiscovery = new AbortController();
			await assert.rejects(app.callTool(tool, { runId: ids[0], action }, ctx, abortDiscovery.signal), /abort|cancel/i);
			assert.equal(await app.beforeSettle(ctx), undefined);
			assert.equal(reservations.length, 1);
			assert.deepEqual(pushes, []);
			return;
		}
		const stale = (await app.callTool(tool, { runId: ids[0], action }, ctx)).details;
		if (drift === "local") assert.deepEqual(stale,
			{ kind: "stale", reason: `Local HEAD is ahead of the frozen PR head; cancelled before ${route === "fix-ci" ? "CI evidence" : route === "sweep" ? "sweep recovery" : "rebase"} or publication`,
				...(route === "update-branch" ? { authority: { ...authority, local: { worktree: "clean", head: "ahead" } } } : {}) });
		else {
			assert.equal((stale as { kind: string }).kind, "stale");
			assert.match((stale as { reason: string }).reason, drift === "base" ? /Base OID changed/ : drift === "conflict" ? /PR conflict cleared/ : /Published PR head advanced by fast-forward/);
		}
		assert.deepEqual(pushes, [], "stale detection never publishes");
		await assert.rejects(app.callTool(tool, { runId: ids[0], action }, ctx), /cancelled/);
		if (drift === "rediscovery-head") {
			git("commit", "--allow-empty", "-m", "another external publication");
			git("push", bare, "HEAD:refs/heads/feature/pr");
		}
		if (drift === "abort") ctx.signal = AbortSignal.abort(new Error("cancel stale handoff"));
		const next = await app.beforeSettle(ctx);
		if (drift === "rediscovery-head" || drift === "abort") {
			assert.equal(next, undefined);
			assert.equal(reservations.length, 1);
			assert.match(app.notifications.at(-1)!.message, drift === "abort" ? /cancel stale handoff/ : /remote head changed/);
			return;
		}
		if (drift !== "local") {
			assert.equal(next?.continue, true);
			assert.match(JSON.stringify(next), drift === "base" ? /pi-pr-update-branch/ : /pi-pr-fix-ci/);
			assert.equal(reservations.length, 2);
			assert.equal(reservations[1]!.run, reservations[0]!.run, "rediscovery keeps the invocation budgets");
			assert.equal(reservations[1]!.head, merged);
			assert.equal(reservations[1]!.lease, merged);
			assert.equal(reservations[1]!.base, authority.base.oid);
			await assert.rejects(app.callTool(tool, { runId: ids[0], action }, ctx), /wrong or stale/);
			assert.equal(git("rev-parse", "HEAD"), merged);
			assert.deepEqual(pushes, []);
			return;
		}
		assert.equal(next?.continue, true);
		assert.match(JSON.stringify(next), /pi-pr-publish-work/);
		await assert.rejects(app.callTool(tool, { runId: ids[0], action }, ctx), /wrong or stale/);
		assert.deepEqual((await app.callTool("pi_pr_publish_work", { runId: ids[1], action: "inspect" }, ctx)).details, { paths: [], head: merged, originalHead: original, diverged: false });
		await assert.rejects(app.callTool("pi_pr_publish_work", { runId: ids[1], action: "publish" }, ctx), /not validated/);
		await app.callTool("pi_pr_publish_work", { runId: ids[1], action: "validate", checks: [] }, ctx);
		await app.callTool("pi_pr_publish_work", { runId: ids[1], action: "publish" }, ctx);
		assert.deepEqual(pushes, [["push", "--porcelain", "--no-follow-tags", `--force-with-lease=refs/heads/feature/pr:${original}`,
			"--recurse-submodules=no", "--", destination, `${merged}:refs/heads/feature/pr`]]);
		assert.equal(git("ls-remote", bare, "refs/heads/feature/pr").split("\t")[0], merged);
		assert.equal(git("rev-parse", "HEAD"), merged);
		assert.deepEqual(app.messages, []);
		assert.match(app.notifications[0]!.message, /cancelled.*rediscovering \(1\/2\)/);
		if (route === "fix-ci") {
			const resumed = await app.beforeSettle(ctx);
			assert.equal(resumed?.continue, true);
			assert.match(JSON.stringify(resumed), /pi-pr-fix-ci/);
			assert.ok(JSON.stringify(resumed).includes(`runId=${ids[2]} action=collect`));
			assert.deepEqual(ciAuthorities, [original, merged]);
			await assert.rejects(app.callTool(tool, { runId: ids[0], action }, ctx), /wrong or stale/);
		}
		if (route === "sweep") {
			const resumed = await app.beforeSettle(ctx);
			assert.equal(resumed?.continue, true);
			assert.match(JSON.stringify(resumed), /pi-pr-comment-sweep/);
			const started = await app.callTool("pi_pr_sweep", { runId: ids[2], action: "start" }, ctx);
			assert.equal((started.details as { phase: string }).phase, "triage");
			assert.equal((started.details as { originalHead: string }).originalHead, merged);
		}
	} finally { await app.shutdown(ctx); }
});

for (const route of ["update-branch", "sweep", "fix-ci"] as const)
for (const drift of ["identity", "lease", "destination", "worktree", "failure", "recovery"] as const) test(`${route} stale-route continuation stops for ${drift} drift`, async () => {
	let stale = false;
	let loads = 0;
	const pr = currentPullRequest({ conditions: { conflict: route === "update-branch", changesRequested: route === "sweep", ci: route === "fix-ci" ? "failure" : "success" } });
	const app = harness({
		async load() {
			loads++;
			if (!stale) return pr;
			const fresh = { ...pr, local: { ...pr.local, head: "ahead" as const } };
			if (drift === "identity") fresh.id = "PR_unrelated";
			if (drift === "lease") fresh.head = { ...pr.head, oid: "c".repeat(40) };
			if (drift === "destination") fresh.target = { ...pr.target, ref: "other" };
			return fresh;
		},
		useDefaultCommandHandler: true, isIdle: () => false, newRunId: () => routeRunId,
		async canonicalWorktree() { return stale && drift === "worktree" ? "/other" : "/repo"; },
		inspectBranchRecovery: async () => { if (stale && drift === "recovery") throw new Error("rebase outcome is unverified; do not replay it"); return false; },
		createBranchUpdater: () => ({ state: { phase: "ready" }, async recoveryLaunchAction() { return "rebase"; },
			async rebase() { if (drift === "failure") throw new Error("git rebase was killed; its outcome is unknown"); return { kind: "stale", reason: "HEAD mismatch before mutation", authority: pr }; } }) as never,
		createCommentSweep: () => ({ async recoveryLaunchAction() { return "start"; }, async start() {
			if (drift === "failure") throw new Error("feedback fetch failed");
			throw new StaleSweepStart("HEAD mismatch before mutation");
		} }) as never,
		createCiFixer: () => ({ async collect() {
			if (drift === "failure") throw new Error("CI evidence read failed");
			throw new StaleCiCollect("HEAD mismatch before evidence");
		} }) as never,
		createWorkPublisher: () => { throw new Error("must not authorize publication"); },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		await app.beforeSettle(ctx);
		const tool = route === "fix-ci" ? "pi_pr_fix_ci" : route === "sweep" ? "pi_pr_sweep" : "pi_pr_update_branch";
		const params = { runId: routeRunId, action: route === "fix-ci" ? "collect" : route === "sweep" ? "start" : "rebase" };
		if (drift === "failure") {
			await assert.rejects(app.callTool(tool, params, ctx), /outcome is unknown|feedback fetch failed|CI evidence read failed/);
		} else await app.callTool(tool, params, ctx);
		stale = true;
		const before = loads;
		assert.equal(await app.beforeSettle(ctx), undefined);
		assert.equal(loads, before + (["worktree", "failure"].includes(drift) ? 0 : 1));
		if (drift !== "failure") assert.match(app.notifications.at(-1)!.message, /continuation stopped/);
	} finally { await app.shutdown(ctx); }
});

for (const routes of [
	["update-branch", "update-branch", "update-branch"], ["sweep", "sweep", "sweep"],
	["fix-ci", "fix-ci", "fix-ci"], ["fix-ci", "sweep", "update-branch"],
] as const) test(`${routes.join(" → ")} pre-mutation drift shares only two fresh rediscoveries`, async () => {
	let runs = 0;
	let loads = 0;
	const ids = [1, 2, 3].map((n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`);
	const app = harness({
		async load() { loads++; const route = routes[Math.min(runs, 2)]; return currentPullRequest({ conditions: { conflict: route === "update-branch", changesRequested: route === "sweep", ci: route === "fix-ci" ? "failure" : "success" } }); },
		useDefaultCommandHandler: true, isIdle: () => false, newRunId: () => ids[runs++]!,
		async canonicalWorktree() { return "/repo"; },
		createBranchUpdater: (options) => ({ state: { phase: "ready" }, async recoveryLaunchAction() { return "rebase"; },
			async rebase() { return { kind: "stale", reason: "local HEAD advanced before rebase, then restored", authority: options.authority }; } }) as never,
		createCommentSweep: () => ({ async recoveryLaunchAction() { return "start"; },
			async start() { throw new StaleSweepStart("local HEAD advanced before triage, then restored"); } }) as never,
		createCiFixer: () => ({ async collect() { throw new StaleCiCollect("local HEAD advanced before evidence, then restored"); } }) as never,
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		await app.beforeSettle(ctx);
		for (let n = 0; n < 3; n++) {
			const route = routes[n];
			const tool = route === "fix-ci" ? "pi_pr_fix_ci" : route === "sweep" ? "pi_pr_sweep" : "pi_pr_update_branch";
			const action = route === "fix-ci" ? "collect" : route === "sweep" ? "start" : "rebase";
			await app.callTool(tool, { runId: ids[n], action }, ctx);
			const before = loads;
			const next = await app.beforeSettle(ctx);
			assert.equal(next?.continue, n < 2 ? true : undefined);
			assert.equal(loads, before + (n < 2 ? 1 : 0));
		}
		assert.equal(runs, 3);
		assert.match(app.notifications.at(-1)!.message, /rediscovery limit exhausted/);
		await assert.rejects(app.callTool("pi_pr_fix_ci", { runId: ids[0], action: "collect" }, ctx), /No PR workflow/);
	} finally { await app.shutdown(ctx); }
});

test("a conflict continuation that aborts its rebase reroutes in the same /pr", async () => {
	let loads = 0;
	const ids = [1, 2].map((n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`);
	let runs = 0;
	const app = harness({
		async load() { loads++; return currentPullRequest({ conditions: { conflict: true } }); },
		useDefaultCommandHandler: true, isIdle: () => false, newRunId: () => ids[runs++]!,
		async canonicalWorktree() { return "/repo"; },
		createBranchUpdater: (options) => ({ state: { phase: "ready" }, async recoveryLaunchAction() { return "rebase"; },
			async rebase() { return { kind: "conflict", paths: ["file.txt"] }; },
			async continue() { return { kind: "stale", reason: "rebase aborted and original restored", authority: options.authority }; } }) as never,
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		await app.beforeSettle(ctx);
		await app.callTool("pi_pr_update_branch", { runId: ids[0], action: "rebase" }, ctx);
		assert.equal(((await app.callTool("pi_pr_update_branch", { runId: ids[0], action: "continue", resolvedPaths: ["file.txt"] }, ctx)).details as { kind: string }).kind, "stale");
		const before = loads;
		const next = await app.beforeSettle(ctx);
		assert.equal(next?.continue, true);
		assert.equal(loads, before + 1);
		assert.equal(runs, 2);
	} finally { await app.shutdown(ctx); }
});

test("dirty diverged work is committed, synced onto the PR head, and published in one /pr", async () => {
	const ids = [1, 2].map((n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`);
	const locals: Array<CurrentPullRequest["local"]> = [
		{ worktree: "dirty", head: "diverged" }, { worktree: "clean", head: "diverged" }, { worktree: "clean", head: "ahead" },
	];
	let loads = 0;
	let runs = 0;
	const syncs: string[] = [];
	const committed = "c".repeat(40);
	const app = harness({
		async load() { return { ...currentPullRequest(), local: locals[Math.min(loads++, locals.length - 1)]! }; },
		useDefaultCommandHandler: true, newRunId: () => ids[runs++]!,
		async canonicalWorktree() { return "/repo"; },
		createWorkPublisher: () => ({
			async inspect() { return { paths: ["file.ts"], head: "d".repeat(40), originalHead: "b".repeat(40), diverged: true }; },
			async commit() { return { head: committed, diverged: true }; },
			async validate() { throw new Error("validate must wait for the synced HEAD"); },
		}) as never,
		async syncLocalHead({ authority }) { syncs.push(authority.head.oid); return { kind: "rebased", head: "e".repeat(40) }; },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.messages, [`/skill:pi-pr-publish-work runId=${ids[0]} action=inspect projectPath="/repo"`]);
		assert.deepEqual((await app.callTool("pi_pr_publish_work", { runId: ids[0], action: "commit", ownedPaths: ["file.ts"], message: "fix: scoped" }, ctx)).details,
			{ head: committed, diverged: true });
		await assert.rejects(app.callTool("pi_pr_publish_work", { runId: ids[0], action: "validate", checks: [] }, ctx), /cancelled; fresh routing is pending/);
		await app.beforeSettle(ctx);
		assert.deepEqual(syncs, ["b".repeat(40)]);
		assert.equal(app.messages.length, 2, "the synced branch is published in the same invocation");
		assert.deepEqual(app.messages.at(-1), `/skill:pi-pr-publish-work runId=${ids[1]} action=inspect projectPath="/repo"`);
		assert.ok(app.notifications.some(({ message }) => /syncing before publication; rediscovering \(1\/2\)/.test(message)));
		assert.ok(app.notifications.some(({ message }) => /local branch rebased onto the PR head/.test(message)));
	} finally { await app.shutdown(ctx); }
});

test("one /pr continues from a final answer through hidden boundaries until external CI", async () => {
	let stage = 0;
	let run = 0;
	const ids = [1, 2, 3, 4].map((n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`);
	const app = harness({
		async load() {
			if (stage === 0) return noPullRequest(1);
			const pr = currentPullRequest({ conditions: {
				conflict: stage === 1, ci: stage === 2 ? "failure" : stage === 4 ? "running" : "success",
				unresolvedThreads: stage === 3 ? 1 : 0,
			} });
			return pr;
		},
		useDefaultCommandHandler: true,
		isIdle: () => stage === 0,
		newRunId: () => ids[run++]!,
		async canonicalWorktree() { return "/canonical/repo"; },
		createPullRequestCreator() { return {
			state: { phase: "unprepared" },
			async publish() { stage = 1; return { kind: "published", url: "https://github.com/acme/project/pull/42" }; },
		} as never; },
		createBranchUpdater() { return {
			state: { phase: "verified" },
			async recoveryLaunchAction() { return "rebase" as const; },
			async publish() { stage = 2; return { kind: "published", head: "b".repeat(40) }; },
		} as never; },
		createCiFixer() { return {
			async publish() { stage = 3; return { kind: "published", head: "b".repeat(40), attempt: "applied" }; },
		} as never; },
		createCommentSweep() { return {
			async recoveryLaunchAction() { return "start" as const; },
			async finalize() { stage = 4; return { kind: "finalized" }; },
		} as never; },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		const boundaryPrompts: string[] = [];
		for (const [tool, args] of [
			["pi_pr_create", { action: "publish", title: "fix", body: "Summary" }],
			["pi_pr_update_branch", { action: "publish" }],
			["pi_pr_fix_ci", { action: "publish" }],
			["pi_pr_sweep", { action: "finalize", guard: { epoch: 1, runId: "run", generation: 1, fingerprint: "a".repeat(64) }, checks: [] }],
		] as const) {
			await app.callTool(tool, { runId: ids[stage], ...args }, ctx);
			const result = await app.beforeSettle(ctx);
			if (result) {
				assert.equal(result.continue, true);
				const entry = result.entries![0]!;
				assert.equal(entry.type, "custom_message");
				if (entry.type === "custom_message") { assert.equal(entry.display, false); boundaryPrompts.push(String(entry.content)); }
			}
		}
		assert.equal(stage, 4);
		assert.deepEqual(app.messages, [`/skill:pi-pr-create runId=${ids[0]} action=prepare projectPath="/canonical/repo"`]);
		assert.deepEqual(boundaryPrompts.map((prompt) => prompt.match(/name="([^"]+)"/)?.[1]),
			["pi-pr-update-branch", "pi-pr-fix-ci", "pi-pr-comment-sweep"]);
		assert.match(app.notifications.at(-1)!.message, /waiting for CI/);
	} finally { await app.shutdown(ctx); }
});

for (const answer of [false, true]) test(`a finalized sweep continuation asks before merge and ${answer ? "reaches merge safety after yes" : "stops after no"}`, async () => {
	let finalized = false;
	const runId = "11111111-1111-4111-8111-111111111111";
	const confirmations: string[] = [];
	const merges: unknown[] = [];
	const app = harness({
		async load() { return currentPullRequest({ conditions: { unresolvedThreads: finalized ? 0 : 1 } }); },
		useDefaultCommandHandler: true, newRunId: () => runId,
		async canonicalWorktree() { return "/repo"; },
		createCommentSweep() { return {
			async recoveryLaunchAction() { return "start" as const; },
			async finalize() { finalized = true; return { kind: "finalized" }; },
		} as never; },
		async exec(command, args) {
			if (command === "gh" && args.some((arg) => arg.includes("mergePullRequest"))) merges.push(args);
			throw new Error(`merge safety stops here: ${command} ${args.join(" ")}`);
		},
	});
	const base = app.context();
	const ctx = { ...base, ui: { ...base.ui, async confirm(title: string) { confirmations.push(title); return answer; } } } as ExtensionContext;
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.messages, [`/skill:pi-pr-comment-sweep runId=${runId} action=start projectPath="/repo"`]);
		assert.deepEqual(confirmations, [], "routine sweep dispatch does not ask");
		await app.callTool("pi_pr_sweep", { runId, action: "finalize", guard: { epoch: 1, runId: "run", generation: 1, fingerprint: "a".repeat(64) }, checks: [] }, ctx);
		assert.equal(await app.beforeSettle(ctx), undefined);
		assert.deepEqual(confirmations, ["Merge PR #42?"]);
		assert.deepEqual(merges, []);
		assert.match(app.notifications.at(-1)!.message, answer ? /continuation stopped: merge safety stops here: git/ : /PR #42 is merge-ready; merge declined/);
	} finally { await app.shutdown(ctx); }
});

for (const quotaExhausted of [false, true]) test(quotaExhausted
	? "creation continuation does not retry an exhausted GitHub quota at settlement"
	: "creation continuation refreshes the footer when it stops for CI", async () => {
	let published = false;
	let idle = true;
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			if (published && quotaExhausted) throw new GitHubRateLimitError();
			return published ? currentPullRequest({ conditions: { ci: "running" } }) : noPullRequest(1);
		},
		useDefaultCommandHandler: true,
		isIdle: () => idle,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createPullRequestCreator() { return {
			state: { phase: "unprepared" },
			async publish() { published = true; return { kind: "published", url: "https://github.com/acme/project/pull/42" }; },
		} as never; },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		idle = false;
		await app.callTool("pi_pr_create", { runId: routeRunId, action: "publish", title: "fix", body: "Summary" }, ctx);
		await app.beforeSettle(ctx);
		if (quotaExhausted) assert.equal(app.statuses.at(-1), undefined);
		else {
			assert.match(plain(String(app.statuses.at(-1))), /PR #42.*CI running/);
			assert.equal(app.widgets.at(-1), undefined, "the action hint waits until the agent settles");
		}
		const loadsBeforeSettlement = loads;
		idle = true;
		await app.settle(ctx);
		if (quotaExhausted) {
			assert.match(app.notifications.at(-1)!.message, /rate limit exhausted/);
			assert.equal(loads, loadsBeforeSettlement, "settlement must not immediately retry failed discovery");
		} else {
			assert.match(plain(String(app.statuses.at(-1))), /PR #42.*CI running/);
		}
	} finally { await app.shutdown(ctx); }
});

test("the codexReview policy reaches PR discovery after /pr loads it", async () => {
	const gates: Array<boolean | undefined> = [];
	const app = harness({
		async load(_pi, context) { gates.push(context.codexReview); return currentPullRequest({ conditions: { draft: true } }); },
		useDefaultCommandHandler: true, policy: { codexReview: true },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(gates.slice(0, 2), [undefined, true]);
	} finally { await app.shutdown(ctx); }
});

test("an invalid policy key warns once per session and /pr continues with its default", async () => {
	const gates: Array<boolean | undefined> = [];
	const app = harness({
		async load(_pi, context) { gates.push(context.codexReview); return currentPullRequest({ conditions: { draft: true } }); },
		useDefaultCommandHandler: true, policyIssues: [{ kind: "invalid-value", key: "codexReview", message: "must be true or false" }],
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		for (let run = 0; run < 2; run++) {
			const discoveries = gates.length;
			await app.command().handler("", ctx as ExtensionCommandContext);
			assert.ok(gates.length > discoveries, "/pr still discovers the PR");
		}
		assert.ok(gates.every((gate) => gate === undefined), "codexReview uses its default, false");
		const warnings = app.notifications.filter(({ message }) => message.includes("codexReview: must be true or false"));
		assert.deepEqual(warnings.map(({ type }) => type), ["warning"]);
		assert.match(warnings[0]!.message, /^pi-pr config issues .*defaults replace invalid settings\.$/);
	} finally { await app.shutdown(ctx); }
});

test("a completed helper does not repeat its route when fresh evidence is unchanged", async () => {
	const pr = currentPullRequest({ conditions: { ci: "failure" } });
	const app = harness({
		async load() { return pr; }, useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createCiFixer() { return { async publish() { return { kind: "published", head: pr.head.oid, attempt: "applied" }; } } as never; },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		await app.callTool("pi_pr_fix_ci", { runId: routeRunId, action: "publish" }, ctx);
		await app.beforeSettle(ctx);
		assert.equal(app.messages.length, 1);
		assert.match(app.notifications.at(-1)!.message, /already ran/);
	} finally { await app.shutdown(ctx); }
});

test("matching sweep recovery precedes a dirty or behind local gate", async () => {
	const pr = currentPullRequest();
	pr.local.worktree = "dirty";
	pr.local.head = "behind";
	const app = harness({
		async load() { return pr; }, useDefaultCommandHandler: true,
		inspectSweepRecovery: async () => true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createCommentSweep() { return { async recoveryLaunchAction() { return "resume" as const; } } as never; },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.messages, [`/skill:pi-pr-comment-sweep runId=${routeRunId} action=resume projectPath="/canonical/repo"`]);
	} finally { await app.shutdown(ctx); }
});

test("matching verified rebase recovery outranks a diverged local head and sweep", async () => {
	const pr = currentPullRequest({ conditions: { conflict: false, unresolvedThreads: 1 } });
	pr.local.head = "diverged";
	const app = harness({
		async load() { return pr; }, useDefaultCommandHandler: true,
		inspectBranchRecovery: async () => true,
		inspectSweepRecovery: async () => { throw new Error("sweep must wait for rebase publication"); },
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createBranchUpdater() { return {
			state: { phase: "verified" },
			async recoveryLaunchAction() { return "rebase" as const; },
			async rebase() { return { kind: "verified", head: pr.head.oid }; },
		} as never; },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.messages, [`/skill:pi-pr-update-branch runId=${routeRunId} action=rebase projectPath="/canonical/repo"`]);
		assert.deepEqual((await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, ctx)).details,
			{ kind: "verified", head: pr.head.oid });
	} finally { await app.shutdown(ctx); }
});

test("binds one update run to its session, worktree, route, and fresh authority", async () => {
	const authority = currentPullRequest({ conditions: { conflict: true } });
	const calls: string[] = [];
	const state = {
		phase: "ready",
		attempts: { fetchBase: "none", merge: "none", stage: "none", continueMerge: "none", push: "none" },
	};
	const app = harness({
		async load() { return authority; },
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree(cwd) { return ["/repo", "/canonical/repo"].includes(cwd) ? "/canonical/repo" : "/canonical/other"; },
		createBranchUpdater(options) {
			assert.equal(options.cwd, "/canonical/repo");
			assert.equal(options.authority, authority);
			return {
				state,
				async recoveryLaunchAction() { return "rebase" as const; },
				async rebase() { calls.push("rebase"); state.phase = "verified"; return { kind: "verified", head: authority.head.oid }; },
				async continue() { calls.push("continue"); return { kind: "verified", head: authority.head.oid }; },
				async publish() { calls.push("publish"); return { kind: "published", head: authority.head.oid }; },
			} as never;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.messages, [`/skill:pi-pr-update-branch runId=${routeRunId} action=rebase projectPath="/canonical/repo"`]);

		await assert.rejects(
			app.callTool("pi_pr_update_branch", { runId: "22222222-2222-4222-8222-222222222222", action: "rebase" }, ctx),
			/wrong or stale/,
		);
		await assert.rejects(
			app.callTool("pi_pr_create", { runId: routeRunId, action: "prepare" }, ctx),
			/route is update-branch, not create/,
		);
		await assert.rejects(
			app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, { ...ctx, cwd: "/other" }),
			/worktree is wrong or stale/,
		);
		await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, ctx);
		await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "publish" }, ctx);
		assert.deepEqual(calls, ["rebase", "publish"]);

		await assert.rejects(app.command().handler("", ctx as ExtensionCommandContext), /still active/);
		await app.settle(ctx);
		await assert.rejects(
			app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "publish" }, ctx),
			/No PR workflow is active/,
		);
	} finally {
		await app.shutdown(ctx);
	}
});

test("rejects session replacement while workflow discovery is pending", async () => {
	const authority = currentPullRequest({ conditions: { conflict: true } });
	const staleDiscovery = deferred<CurrentPullRequest>();
	let loads = 0;
	let canonicalCalls = 0;
	const app = harness({
		async load() {
			loads += 1;
			if (loads === 1) return authority;
			if (loads === 2) return staleDiscovery.promise;
			return { kind: "inactive" };
		},
		useDefaultCommandHandler: true,
		async canonicalWorktree() { canonicalCalls += 1; return "/canonical/repo"; },
	});
	const first = app.context();
	const replacement = app.context();

	try {
		await app.start(first);
		const staleCommand = app.command().handler("", first as ExtensionCommandContext);
		await flush();
		await app.start(replacement);
		staleDiscovery.resolve(authority);

		await assert.rejects(staleCommand, /session changed during dispatch/);
		assert.equal(app.statuses.at(-1), undefined, "stale command discovery must not replace the new session footer");
		assert.equal(canonicalCalls, 1);
		assert.deepEqual(app.messages, []);
		await assert.rejects(
			app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, replacement),
			/No PR workflow is active/,
		);
	} finally {
		await app.shutdown(replacement);
	}
});

for (const cancelled of [false, true]) test(`does not render command discovery from ${cancelled ? "an aborted lookup" : "another cwd"}`, async () => {
	const pending = deferred<CurrentPullRequest>();
	let loads = 0;
	const app = harness({
		async load() { return ++loads === 2 ? pending.promise : { kind: "inactive" }; },
		useDefaultCommandHandler: true,
		async canonicalWorktree() { throw new Error("stop after discovery"); },
	});
	const ctx = app.context();
	const controller = new AbortController();
	const commandContext = { ...ctx, cwd: cancelled ? ctx.cwd : "/other", signal: controller.signal };
	try {
		await app.start(ctx);
		const command = app.command().handler("", commandContext as ExtensionCommandContext);
		if (cancelled) controller.abort();
		pending.resolve(currentPullRequest({ conditions: { conflict: true } }));
		await assert.rejects(command, cancelled ? /aborted/ : /stop after discovery/);
		assert.ok(app.statuses.every((status) => status === undefined), "unrelated discovery must never enter the footer");
	} finally { await app.shutdown(ctx); }
});

test("rejects session replacement while canonical workflow authority is pending", async () => {
	const authority = currentPullRequest({ conditions: { conflict: true } });
	const canonical = deferred<string>();
	let reservations = 0;
	const app = harness({
		async load() { return authority; },
		useDefaultCommandHandler: true,
		async canonicalWorktree() { return canonical.promise; },
		createBranchUpdater() { reservations += 1; return {} as never; },
	});
	const first = app.context();
	const replacement = app.context();

	try {
		await app.start(first);
		const staleCommand = app.command().handler("", first as ExtensionCommandContext);
		await flush();
		await app.start(replacement);
		canonical.resolve("/canonical/repo");

		await assert.rejects(staleCommand, /session changed during dispatch/);
		assert.equal(reservations, 0);
		assert.deepEqual(app.messages, []);
		await assert.rejects(
			app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, replacement),
			/No PR workflow is active/,
		);
	} finally {
		await app.shutdown(replacement);
	}
});

test("releases a stale reservation when replacement wins before dispatch resumes", async () => {
	const authority = currentPullRequest({ conditions: { conflict: true } });
	let app!: ReturnType<typeof harness>;
	let replacement!: ExtensionContext;
	let replacementStart: Promise<void> | undefined;
	let reservations = 0;
	app = harness({
		async load() { return authority; },
		useDefaultCommandHandler: true,
		async canonicalWorktree() { return "/canonical/repo"; },
		newRunId() {
			replacementStart = app.start(replacement);
			return routeRunId;
		},
		createBranchUpdater() { reservations += 1; return { state: { phase: "ready" }, async recoveryLaunchAction() { return "rebase" as const; } } as never; },
	});
	const first = app.context();
	replacement = app.context();

	try {
		await app.start(first);
		await assert.rejects(
			app.command().handler("", first as ExtensionCommandContext),
			/session changed during dispatch/,
		);
		await replacementStart;
		assert.equal(reservations, 1);
		assert.deepEqual(app.messages, []);
		await assert.rejects(
			app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, replacement),
			/No PR workflow is active/,
		);
	} finally {
		await app.shutdown(replacement);
	}
});

for (const route of ["update-branch", "fix-ci"] as const) test(`session replacement aborts an in-flight ${route} helper`, async () => {
	const authority = currentPullRequest({ conditions: { conflict: route === "update-branch", ci: route === "fix-ci" ? "failure" : "success" } });
	const actionStarted = deferred<void>();
	let helperSignal: AbortSignal | undefined;
	const state = {
		phase: "ready",
		attempts: { fetchBase: "none", merge: "none", stage: "none", continueMerge: "none", push: "none" },
	};
	const app = harness({
		async load() { return authority; },
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createCiFixer(options) {
			const signal = options.signal;
			assert.ok(signal);
			helperSignal = signal;
			return { async collect() { actionStarted.resolve(); return await waitForAbort(signal); } } as never;
		},
		createBranchUpdater(options) {
			const signal = options.signal;
			assert.ok(signal);
			helperSignal = signal;
			return {
				state,
				async recoveryLaunchAction() { return "rebase" as const; },
				async rebase() {
					actionStarted.resolve();
					return await waitForAbort(signal);
				},
			} as never;
		},
	});
	const first = app.context();
	const replacement = app.context();

	try {
		await app.start(first);
		await app.command().handler("", first as ExtensionCommandContext);
		const action = app.callTool(route === "fix-ci" ? "pi_pr_fix_ci" : "pi_pr_update_branch", { runId: routeRunId, action: route === "fix-ci" ? "collect" : "rebase" }, first);
		const cancelled = assert.rejects(action, (error) => {
			assert.equal(error, helperSignal?.reason);
			return true;
		});
		await actionStarted.promise;
		await app.start(replacement);
		await cancelled;
		assert.equal(helperSignal?.aborted, true);
		assert.equal(await app.beforeSettle(replacement), undefined);
		await assert.rejects(app.callTool(route === "fix-ci" ? "pi_pr_fix_ci" : "pi_pr_update_branch", { runId: routeRunId, action: route === "fix-ci" ? "collect" : "rebase" }, replacement), /No PR workflow/);
	} finally {
		await app.shutdown(replacement);
	}
});

test("tool cancellation reaches only its active workflow action", async () => {
	const authority = currentPullRequest({ conditions: { conflict: true } });
	const publishStarted = deferred<void>();
	let helperSignal: AbortSignal | undefined;
	const state = {
		phase: "ready",
		attempts: { fetchBase: "none", merge: "none", stage: "none", continueMerge: "none", push: "none" },
	};
	const app = harness({
		async load() { return authority; },
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createBranchUpdater(options) {
			const signal = options.signal;
			assert.ok(signal);
			helperSignal = signal;
			return {
				state,
				async recoveryLaunchAction() { return "rebase" as const; },
				async rebase() {
					return { kind: "verified", head: authority.head.oid };
				},
				async publish() {
					publishStarted.resolve();
					return await waitForAbort(signal);
				},
			} as never;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		const completedAction = new AbortController();
		await app.callTool(
			"pi_pr_update_branch",
			{ runId: routeRunId, action: "rebase" },
			ctx,
			completedAction.signal,
		);
		completedAction.abort();
		assert.equal(helperSignal?.aborted, false, "a completed tool must no longer abort its run");

		const activeAction = new AbortController();
		const reason = new Error("tool cancelled");
		const action = app.callTool(
			"pi_pr_update_branch",
			{ runId: routeRunId, action: "publish" },
			ctx,
			activeAction.signal,
		);
		const cancelled = assert.rejects(action, (error) => {
			assert.equal(error, reason);
			return true;
		});
		await publishStarted.promise;
		activeAction.abort(reason);
		await cancelled;
		assert.equal(helperSignal?.reason, reason);
	} finally {
		await app.shutdown(ctx);
	}
});

for (const outcome of ["completed", "aborted"]) {
	test(`busy /pr launch is consumed at boundary or cancelled (${outcome})`, async () => {
		let idle = false;
		let loads = 0;
		const app = harness({
			async load() { loads += 1; return currentPullRequest({ conditions: { ci: "failure" } }); },
			useDefaultCommandHandler: true, isIdle: () => idle, newRunId: () => routeRunId,
			async canonicalWorktree() { return "/canonical/repo"; },
			createCiFixer: () => ({} as never),
		});
		const ctx = app.context();
		try {
			await app.start(ctx);
			await app.command().handler("", ctx as ExtensionCommandContext);
			assert.deepEqual(app.messages, []);
			const result = await app.beforeSettle(ctx, outcome);
			if (outcome === "completed") {
				assert.equal(result?.continue, true);
				const entry = result?.entries?.[0];
				assert.equal(entry?.type, "custom_message");
				if (entry?.type === "custom_message") {
					assert.equal(entry.display, false);
					assert.match(String(entry.content), /name="pi-pr-fix-ci"/);
					assert.match(String(entry.content), new RegExp(`runId=${routeRunId} action=collect`));
				}
				assert.equal(await app.beforeSettle(ctx), undefined, "an unused launch is not replayed");
			} else assert.equal(result, undefined);
			assert.equal(loads, 2, "launch handoff must not rediscover the reserved route");
			idle = true;
			await app.settle(ctx);
			assert.equal(loads, 3);
			await assert.rejects(app.callTool("pi_pr_fix_ci", { runId: routeRunId, action: "collect" }, ctx), /No PR workflow is active/);
		} finally { await app.shutdown(ctx); }
	});
}

test("reports an unreadable boundary skill and releases its reserved run without retry", async () => {
	let loads = 0;
	const app = harness({
		async load() { loads += 1; return currentPullRequest({ conditions: { ci: "failure" } }); },
		useDefaultCommandHandler: true, isIdle: () => false, newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createCiFixer: () => ({} as never), skillPath: "/missing/pi-pr-fix-ci/SKILL.md",
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.equal(await app.beforeSettle(ctx), undefined);
		assert.match(app.notifications.at(-1)!.message, /PR continuation stopped:.*ENOENT/);
		assert.equal(loads, 2, "failed launch must not immediately retry discovery");
		await assert.rejects(app.callTool("pi_pr_fix_ci", { runId: routeRunId, action: "collect" }, ctx), /No PR workflow is active/);
	} finally { await app.shutdown(ctx); }
});

test("keeps an exact conflict across idle settlements, then clears the verified context",  async () => {
	const authority = currentPullRequest({ conditions: { conflict: true } });
	const calls: string[] = [];
	const state = {
		phase: "ready",
		attempts: { fetchBase: "none", merge: "none", stage: "none", continueMerge: "none", push: "none" },
	};
	const app = harness({
		async load() { return authority; },
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createBranchUpdater() {
			return {
				state,
				async recoveryLaunchAction() { return "rebase" as const; },
				async rebase() {
					calls.push("rebase");
					state.phase = "conflict-awaiting-user";
					return { kind: "conflict", paths: ["conflicted.ts"], strategy: "merge" };
				},
				async hasLiveConflict() { return state.phase === "conflict-awaiting-user"; },
				async continue(paths: string[]) {
					calls.push(`continue:${paths.join(",")}`);
					state.phase = "verified";
					return { kind: "verified", head: authority.head.oid };
				},
				async publish() { calls.push("publish"); return { kind: "published", head: authority.head.oid }; },
			} as never;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, ctx);
		await app.settle(ctx);
		await app.settle(ctx);
		await app.settle(ctx);
		await assert.rejects(app.callTool("pi_git_pr", { scope: "update-branch" }, ctx), /conflict run.*still active/);
		await assert.rejects(app.command().handler("", ctx as ExtensionCommandContext), /conflict run.*still active/);
		await app.callTool("pi_pr_update_branch", {
			runId: routeRunId,
			action: "continue",
			resolvedPaths: ["conflicted.ts"],
		}, ctx);
		await app.settle(ctx);
		await assert.rejects(
			app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "publish" }, ctx),
			/No PR workflow is active/,
		);
		assert.deepEqual(calls, ["rebase", "continue:conflicted.ts"]);
		assert.equal(state.phase, "verified");
	} finally {
		await app.shutdown(ctx);
	}
});

for (const ending of ["resume", "cancel", "context", "uncertain"] as const)
test(`undeclared conflict edits survive settlement only until ${ending}`, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-pr-conflict-settle-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "worktree");
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	execFileSync("git", ["init", "--initial-branch=main", root], { stdio: "ignore" });
	git("config", "user.name", "Conflict Settlement Test");
	git("config", "user.email", "conflict@example.test");
	writeFileSync(join(root, "file.txt"), "original\n");
	writeFileSync(join(root, "other.txt"), "other\n");
	git("add", ".");
	git("commit", "-m", "initial");
	git("switch", "-c", "feature/pr");
	writeFileSync(join(root, "file.txt"), "feature\n");
	git("commit", "-am", "feature");
	const head = git("rev-parse", "HEAD");
	git("switch", "main");
	writeFileSync(join(root, "file.txt"), "base\n");
	git("commit", "-am", "base");
	const base = git("rev-parse", "HEAD");
	git("switch", "feature/pr");
	const pr = currentPullRequest({ conditions: { conflict: true } });
	pr.head.oid = pr.target.remoteOid = head;
	pr.base.oid = base;
	let workflow!: PullRequestBranchUpdater;
	let mutations = 0;
	const exec: BoundedExec = async (command, args, options) => {
		if (command === "gh") {
			assert.deepEqual(args, ["config", "get", "git_protocol", "--host", pr.host]);
			return execResult("ssh\n");
		}
		if (args[0] === "fetch") {
			assert.deepEqual(args, ["fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", "git@github.com:acme/project.git", base]);
			return execResult(); // The pinned base is already local.
		}
		if (args.includes("rebase") || args.includes("add")) mutations++;
		const result = await spawnBounded(command, args, options);
		return ending === "uncertain" && args.includes("--continue") ? { ...result, killed: true } : result;
	};
	const app = harness({ load: async () => pr, useDefaultCommandHandler: true,
		canonicalWorktree: async () => root, newRunId: () => routeRunId,
		createBranchUpdater: (options) => workflow = new PullRequestBranchUpdater({ ...options, exec, agentDir: join(dir, "agent") }),
	});
	const ctx = { ...app.context(), cwd: root };
	const continueConflict = () => app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "continue", resolvedPaths: ["file.txt"] }, ctx);
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, ctx);
		const baseline = workflow.state.conflict!.statusBaseline;
		writeFileSync(join(root, "file.txt"), "resolved\n");
		writeFileSync(join(root, "other.txt"), "undeclared edit\n");
		await assert.rejects(continueConflict(), /outside declared conflict paths: other.txt/);
		assert.equal(mutations, 1, "rejection must not stage, continue, or abort");
		if (ending === "context") writeFileSync(join(root, git("rev-parse", "--git-path", "rebase-merge/onto")), head + "\n");
		await app.beforeSettle(ctx);
		await app.settle(ctx, ending === "cancel");
		if (ending === "cancel" || ending === "context") {
			await assert.rejects(continueConflict(), /run failed or was cancelled/);
			assert.equal(mutations, 1);
			return;
		}
		assert.equal(workflow.state.conflict!.statusBaseline, baseline);
		await assert.rejects(continueConflict(), /outside declared conflict paths: other.txt/);
		await app.settle(ctx);
		writeFileSync(join(root, "other.txt"), "other\n"); // User correction, not a replacement baseline.
		if (ending === "uncertain") {
			await assert.rejects(continueConflict(), /outcome is unknown/);
			await app.settle(ctx);
			await assert.rejects(continueConflict(), /run failed or was cancelled/);
		} else {
			assert.equal(((await continueConflict()).details as { kind: string }).kind, "verified");
			assert.equal(git("status", "--porcelain"), "");
			assert.equal(git("branch", "--show-current"), "feature/pr");
		}
		assert.equal(mutations, 3, "only the original rebase, staging, and one continuation ran");
		assert.equal(app.messages.length, 1, "the same run continues without a fresh launch");
	} finally { await app.shutdown(ctx); }
});

for (const ending of ["aborted", "error", "blocked", "shutdown"] as const)
test(`clears ${ending} conflict context without replay`, async () => {
	const authority = currentPullRequest({ conditions: { conflict: true } });
	const state = {
		phase: "ready",
		attempts: { fetchBase: "none", merge: "none", stage: "none", continueMerge: "none", push: "none" },
	};
	const app = harness({
		async load() { return authority; },
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createBranchUpdater() {
			return {
				state,
				async recoveryLaunchAction() { return "rebase" as const; },
				async rebase() {
					state.phase = "conflict-awaiting-user";
					return { kind: "conflict", paths: ["conflicted.ts"], strategy: "merge" };
				},
				async hasLiveConflict() { return state.phase === "conflict-awaiting-user"; },
			} as never;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, ctx);
		await app.settle(ctx);
		if (ending === "error") await app.beforeSettle(ctx, "error");
		if (ending === "blocked") state.phase = "blocked";
		if (ending === "shutdown") await app.shutdown(ctx);
		await app.settle(ctx, ending === "aborted");

		await assert.rejects(
			app.callTool("pi_pr_update_branch", {
				runId: routeRunId,
				action: "continue",
				resolvedPaths: ["conflicted.ts"],
			}, ctx),
			/No PR workflow is active/,
		);
	} finally {
		await app.shutdown(ctx);
	}
});

test("routes create, sweep, and CI tool actions directly to their bound helpers", async () => {
	const createCalls: unknown[][] = [];
	const creatorState = {
		phase: "unprepared",
		attempts: {
			fetchBase: "none", merge: "none", stage: "none", continueMerge: "none", push: "none",
			fetchTracking: "none", setUpstream: "none", pullRequest: "none",
		},
	};
	const create = harness({
		async load() {
			return noPullRequest(1);
		},
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createPullRequestCreator() {
			return {
				state: creatorState,
				async prepare(base?: string) { createCalls.push(["prepare", base]); creatorState.phase = "prepared"; return { kind: "prepared" }; },
				async inspect() { return { paths: [], head: "b".repeat(40) }; },
				async commit() { return { head: "b".repeat(40) }; },
				async verify() { createCalls.push(["verify"]); return { kind: "verified" }; },
				async push() { createCalls.push(["push"]); return { kind: "pushed" }; },
				async publish(title: string, body: string) { createCalls.push(["publish", title, body]); return { kind: "published", url: "https://github.com/acme/project/pull/42" }; },
			} as never;
		},
	});
	const createContext = create.context();
	try {
		await create.start(createContext);
		await create.command().handler("", createContext as ExtensionCommandContext);
		await create.callTool("pi_pr_create", { runId: routeRunId, action: "prepare" }, createContext);
		assert.deepEqual(createCalls, [["prepare", undefined]]);
		assert.deepEqual(create.messages, [`/skill:pi-pr-create runId=${routeRunId} action=prepare projectPath="/canonical/repo"`]);
	} finally {
		await create.shutdown(createContext);
	}

	const sweepCalls: string[] = [];
	const sweep = harness({
		async load() { return currentPullRequest({ conditions: { unresolvedThreads: 1 } }); },
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createCommentSweep() {
			return {
				async recoveryLaunchAction() { return "start" as const; },
				async start() { sweepCalls.push("start"); return { phase: "triage" }; },
			} as never;
		},
	});
	const sweepContext = sweep.context();
	try {
		await sweep.start(sweepContext);
		await sweep.command().handler("", sweepContext as ExtensionCommandContext);
		await sweep.callTool("pi_pr_sweep", { runId: routeRunId, action: "start" }, sweepContext);
		assert.deepEqual(sweepCalls, ["start"]);
	} finally {
		await sweep.shutdown(sweepContext);
	}

	const ciCalls: string[] = [];
	const ci = harness({
		async load() { return currentPullRequest({ conditions: { ci: "failure" } }); },
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createCiFixer() {
			return {
				async collect() { ciCalls.push("collect"); return { fingerprint: "f".repeat(64), failures: [] }; },
				async publish() { ciCalls.push("publish"); return { kind: "published", head: "b".repeat(40), attempt: "applied" }; },
			} as never;
		},
	});
	const ciContext = ci.context();
	try {
		await ci.start(ciContext);
		await ci.command().handler("", ciContext as ExtensionCommandContext);
		await ci.callTool("pi_pr_fix_ci", { runId: routeRunId, action: "collect" }, ciContext);
		await ci.callTool("pi_pr_fix_ci", { runId: routeRunId, action: "publish" }, ciContext);
		assert.deepEqual(ciCalls, ["collect", "publish"]);
	} finally {
		await ci.shutdown(ciContext);
	}
});

test("named PR merge requires a ready exact head, UI, and confirmation before the expected-head mutation", async () => {
	const head = "b".repeat(40);
	const current = currentPullRequest();
	let pendingReads = 1;
	let reviewRequired = false;
	let codexRunning = false;
	let runningReads = Infinity;
	let changed: Partial<NamedPullRequest> = {};
	let afterConfirm: Partial<NamedPullRequest> = {};
	const named = (): NamedPullRequest => ({
		id: current.id, number: 42, url: current.url, host: "github.com", lifecycle: "open",
		conditions: { ...current.conditions, mergeability: pendingReads-- > 0 ? "pending" : "known",
			...(reviewRequired ? { review: "pending", policy: "pending" } as const : {}),
			...(codexRunning && runningReads-- > 0 ? { codex: { status: "running", findings: 0 } } as const : {}) },
		base: current.base, head: current.head,
		mergeable: "MERGEABLE", mergeStateStatus: reviewRequired ? "BLOCKED" : "CLEAN",
		reviewDecision: reviewRequired ? "REVIEW_REQUIRED" : null,
		checks: [{ name: "test", outcome: "success" }],
		unresolvedThreads: { blocking: 0, other: 1 },
		...changed,
	});
	const app = harness({
		async load() { return { kind: "inactive" }; },
		async loadNamedPullRequest(_pi, context, number) {
			assert.deepEqual([number, context.codexReview], [42, false]);
			return named();
		},
		async readRulesetBypass() {
			assert.ok(reviewRequired, "rulesets are read only for a bypass candidate");
			return {
				rulesets: [{ id: 25064846, name: "main: require approval", currentUserCanBypass: "pull_requests_only", allowedMergeMethods: ["squash"], unverifiedRules: [] }],
				requiredChecks: [{ context: "test", integrationId: 15368, outcome: "success" }], classicProtection: false, ref: "main",
			};
		},
		exec(command, args) {
			if (command !== "gh" || !args.some((arg) => arg.includes("mergePullRequest("))) throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
			return execResult(JSON.stringify({ data: { mergePullRequest: { pullRequest: { id: current.id, state: "MERGED" } } } }));
		},
	});
	const confirmations: string[] = [];
	let answer = false;
	const base = app.context();
	const ctx = { ...base, ui: { ...base.ui, async confirm(title: string, message: string) { confirmations.push(`${title}\n${message}`); changed = afterConfirm; return answer; } } } as ExtensionContext;

	// A pending mergeability read is re-read before the verdict.
	const status = (await app.callTool("pi_pr_status", { number: 42 }, ctx)).details as Record<string, unknown>;
	assert.deepEqual([status.verdict, status.headOid, status.codex, status.unresolvedThreads], ["ready", head, "disabled", { blocking: 0, other: 1 }]);
	assert.equal("waitedSeconds" in status, false);

	const refusal = async (params: unknown, context: ExtensionContext) => {
		const details = (await app.callTool("pi_pr_merge", params, context)).details as { merged: boolean; reason: string };
		assert.equal(details.merged, false);
		return details.reason;
	};
	assert.match(await refusal({ number: 42, headOid: "c".repeat(40) }, ctx), /head is b{40}, not the requested c{40}/);
	assert.match(await refusal({ number: 42, headOid: head }, { ...ctx, hasUI: false }), /needs confirmation in an interactive session/);
	assert.deepEqual(confirmations, []);
	assert.match(await refusal({ number: 42, headOid: head }, ctx), /merge declined/);
	assert.equal(app.execCalls.length, 0);

	// A not-ready read refuses before confirmation.
	codexRunning = true;
	const waiting = (await app.callTool("pi_pr_merge", { number: 42, headOid: head }, ctx)).details as { merged: boolean; reason: string; status: { verdict: string } };
	assert.deepEqual([waiting.merged, waiting.reason, waiting.status.verdict], [false, "PR #42 is not ready", "wait"]);
	assert.equal(confirmations.length, 1);

	// A bounded status wait re-reads until the verdict leaves wait, or returns the wait verdict when the time ends.
	const wait = async (waitMinutes: number) => {
		const details = (await app.callTool("pi_pr_status", { number: 42, waitMinutes }, ctx)).details as { verdict: string; waitedSeconds: number };
		return [details.verdict, details.waitedSeconds];
	};
	runningReads = 2;
	assert.deepEqual(await wait(5), ["ready", 60]);
	runningReads = Infinity;
	assert.deepEqual(await wait(1), ["wait", 60]);
	codexRunning = false;

	// A P1 thread or a base move after confirmation refuses the merge.
	answer = true;
	for (const change of [{ unresolvedThreads: { blocking: 1, other: 1 } }, { base: { ...current.base, oid: "d".repeat(40) } }]) {
		afterConfirm = change;
		assert.match(await refusal({ number: 42, headOid: head }, ctx), /changed after confirmation/);
		changed = {};
	}
	afterConfirm = {};
	assert.equal(confirmations.length, 3);
	assert.equal(app.execCalls.length, 0);

	const merged = await app.callTool("pi_pr_merge", { number: 42, headOid: head }, ctx);
	assert.deepEqual(merged.details, { merged: true, number: 42, url: current.url.href, headOid: head, mergeMethod: "squash" });
	assert.equal(confirmations.at(-1), `Merge PR #42?\n${current.url.href}\nHead ${head.slice(0, 12)} into main with squash.`);
	assert.equal(app.execCalls.length, 1);
	assert.ok(app.execCalls[0]!.args.includes(`expectedHeadOid=${head}`));
	assert.ok(app.execCalls[0]!.args.includes("mergeMethod=SQUASH"));

	// A same-author PR needs the ruleset bypass, and the confirmation names it.
	reviewRequired = true;
	const bypassed = await app.callTool("pi_pr_merge", { number: 42, headOid: head }, ctx);
	assert.equal((bypassed.details as { merged: boolean }).merged, true);
	assert.equal(confirmations.at(-1), `Merge PR #42?\n${current.url.href}\nHead ${head.slice(0, 12)} into main with squash.\n` +
		"Uses the ruleset bypass for ruleset 25064846 (required review pending; merge policy not satisfied).");
	assert.equal(app.execCalls.length, 2);
	assert.ok(app.execCalls[1]!.args.includes(`expectedHeadOid=${head}`));
});

test("named PR merge with agentMerge merges a ready bypass PR without UI or confirmation, and still refuses a not-ready PR", async () => {
	const current = currentPullRequest();
	let codexRunning = true;
	const app = harness({
		async load() { return { kind: "inactive" }; },
		policy: { agentMerge: true },
		async loadNamedPullRequest() {
			return {
				id: current.id, number: 42, url: current.url, host: "github.com", lifecycle: "open",
				conditions: { ...current.conditions, review: "pending", policy: "pending", ...(codexRunning ? { codex: { status: "running", findings: 0 } } as const : {}) },
				base: current.base, head: current.head, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED",
				checks: [{ name: "test", outcome: "success" }], unresolvedThreads: { blocking: 0, other: 0 },
			};
		},
		async readRulesetBypass() {
			return {
				rulesets: [{ id: 25064846, name: "main", currentUserCanBypass: "pull_requests_only", allowedMergeMethods: ["squash"], unverifiedRules: [] }],
				requiredChecks: [{ context: "test", integrationId: 15368, outcome: "success" }], classicProtection: false, ref: "main",
			};
		},
		exec(command, args) {
			if (command !== "gh" || !args.some((arg) => arg.includes("mergePullRequest("))) throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
			return execResult(JSON.stringify({ data: { mergePullRequest: { pullRequest: { id: current.id, state: "MERGED" } } } }));
		},
	});
	const base = app.context();
	const ctx = { ...base, hasUI: false, ui: { ...base.ui, async confirm() { throw new Error("agentMerge must not ask"); } } } as ExtensionContext;
	const waiting = (await app.callTool("pi_pr_merge", { number: 42, headOid: current.head.oid }, ctx)).details as { merged: boolean; reason: string };
	assert.deepEqual([waiting.merged, waiting.reason], [false, "PR #42 is not ready"]);
	assert.equal(app.execCalls.length, 0);
	codexRunning = false;
	const merged = (await app.callTool("pi_pr_merge", { number: 42, headOid: current.head.oid }, ctx)).details as { merged: boolean };
	assert.equal(merged.merged, true);
	assert.equal(app.execCalls.length, 1);
	assert.ok(app.execCalls[0]!.args.includes(`expectedHeadOid=${current.head.oid}`));
});

test("feedback record, commit, resolution, and finalization require no UI confirmation", async () => {
	const calls: string[] = [];
	const guard = { epoch: 1, runId: "sweep", generation: 1, fingerprint: "a".repeat(64) };
	const app = harness({
		async load() { return currentPullRequest({ conditions: { unresolvedThreads: 1 } }); },
		useDefaultCommandHandler: true,
		newRunId: () => routeRunId,
		async canonicalWorktree() { return "/canonical/repo"; },
		createCommentSweep() { return {
			async recoveryLaunchAction() { return "start" as const; },
			async record() { calls.push("record"); return { phase: "recorded", guard }; },
			async commit(receivedGuard: unknown, message: string) {
				assert.deepEqual(receivedGuard, guard);
				assert.equal(message, "fix: address review");
				calls.push("commit");
				return { head: "b".repeat(40) };
			},
			async resolve() { calls.push("resolve"); return { phase: "resolved", guard }; },
			async finalize() { calls.push("finalize"); return { kind: "finalized", head: "a".repeat(40) }; },
		} as never; },
	});
	const base = app.context();
	const ctx = { ...base, ui: { ...base.ui, async confirm() { throw new Error("unexpected approval prompt"); } } } as ExtensionContext;
	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		for (const action of ["record", "commit", "resolve", "finalize"] as const) {
			await app.callTool("pi_pr_sweep", { runId: routeRunId, action, guard,
				...(action === "record" ? { ledger: [], ownedPaths: [] } : {}),
				...(action === "commit" ? { message: "fix: address review" } : {}),
				...(action === "finalize" ? { checks: [] } : {}),
			}, ctx);
		}
		assert.deepEqual(calls, ["record", "commit", "resolve", "finalize"]);
	} finally { await app.shutdown(ctx); }
});

test("fresh automatic feedback sweeps rotate route IDs and resume package recovery after settlement", async () => {
	const firstRunId = routeRunId;
	const secondRunId = "22222222-2222-4222-8222-222222222222";
	const runIds = [firstRunId, secondRunId];
	const authority = currentPullRequest({ conditions: { unresolvedThreads: 1 } });
	const inspections: string[] = [];
	const actions: string[] = [];
	let recoveryExists = false;
	let loads = 0;
	let runIndex = 0;
	const app = harness({
		async load() { loads += 1; return authority; },
		useDefaultCommandHandler: true,
		newRunId: () => runIds[runIndex++]!,
		async canonicalWorktree() { return "/canonical/repo"; },
		createCommentSweep(options) {
			assert.equal(options.cwd, "/canonical/repo");
			assert.equal(options.authority, authority);
			return {
				async recoveryLaunchAction() {
					const action = recoveryExists ? "resume" : "start";
					inspections.push(action);
					return action;
				},
				async start() {
					actions.push("start");
					recoveryExists = true;
					return { phase: "triage" };
				},
				async resume() {
					actions.push("resume");
					return { phase: "triage" };
				},
			} as never;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.messages, [
			`/skill:pi-pr-comment-sweep runId=${firstRunId} action=start projectPath="/canonical/repo"`,
		]);
		await app.callTool("pi_pr_sweep", { runId: firstRunId, action: "start" }, ctx);
		await app.settle(ctx);
		await assert.rejects(
			app.callTool("pi_pr_sweep", { runId: firstRunId, action: "resume" }, ctx),
			/fresh pi_git_pr entry with the matching scope/,
		);

		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.messages, [
			`/skill:pi-pr-comment-sweep runId=${firstRunId} action=start projectPath="/canonical/repo"`,
			`/skill:pi-pr-comment-sweep runId=${secondRunId} action=resume projectPath="/canonical/repo"`,
		]);
		await assert.rejects(
			app.callTool("pi_pr_sweep", { runId: firstRunId, action: "resume" }, ctx),
			/wrong or stale/,
		);
		await app.callTool("pi_pr_sweep", { runId: secondRunId, action: "resume" }, ctx);
		assert.deepEqual(inspections, ["start", "resume"]);
		assert.deepEqual(actions, ["start", "resume"]);
		assert.equal(loads, 4, "each /pr must run fresh discovery");
	} finally {
		await app.shutdown(ctx);
	}
});

test("direct workflow tools reject foreign authority without starting another run",  async () => {
	const app = harness({ async load() { return { kind: "inactive" }; } });
	const ctx = app.context();
	const calls = [
		["pi_pr_update_branch", { runId: routeRunId, action: "rebase" }],
		["pi_pr_create", { runId: routeRunId, action: "prepare" }],
		["pi_pr_sweep", { runId: routeRunId, action: "start" }],
		["pi_pr_fix_ci", { runId: routeRunId, action: "collect" }],
	] as const;

	for (const [tool, params] of calls) {
		await assert.rejects(app.callTool(tool, params, ctx), (error: unknown) => {
			assert(error instanceof Error);
			assert.match(error.message, /foreign or stale.*owning session/);
			assert.doesNotMatch(error.message, /\/sweep/);
			return true;
		});
	}
});

test("cancels pending presentation discovery before /pr reads fresh authority", async () => {
	const pending = deferred<CurrentPullRequestDiscovery>();
	let loads = 0;
	let presentationAbortedAtCommandLoad = false;
	let presentationSignal: AbortSignal | undefined;
	const app = harness({
		useDefaultCommandHandler: true,
		async load(_pi, context) {
			if (++loads === 1) {
				presentationSignal = context.signal;
				return pending.promise;
			}
			if (loads === 2) presentationAbortedAtCommandLoad = presentationSignal?.aborted ?? false;
			return { kind: "inactive" };
		},
	});
	const ctx = app.context();

	try {
		await app.startNow(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		assert.equal(loads >= 2, true, "/pr must perform fresh discovery");
		assert.equal(presentationAbortedAtCommandLoad, true);
		pending.resolve({ kind: "current", pullRequest: currentPullRequest() });
		await flush();
		assert.equal(app.statuses.at(-1), undefined, "cancelled presentation must not overwrite the command result");
	} finally {
		pending.resolve({ kind: "inactive" });
		await app.shutdown(ctx);
	}
});

test("clears the previous session PR status and action while new discovery is pending", async () => {
	const pending = deferred<CurrentPullRequestDiscovery>();
	let loads = 0;
	const app = harness({ async load() { return ++loads === 1 ? currentPullRequest() : pending.promise; } });
	const first = app.context();
	const replacement = app.context();

	try {
		await app.start(first);
		assert.match(app.statuses.at(-1) ?? "", /PR #42/);
		assert.notEqual(app.widgets.at(-1), undefined);
		await app.startNow(replacement);
		assert.equal(app.statuses.at(-1), undefined);
		assert.equal(app.widgets.at(-1), undefined);
		pending.resolve({ kind: "inactive" });
		await flush();
		assert.equal(app.statuses.at(-1), undefined);
	} finally {
		pending.resolve({ kind: "inactive" });
		await app.shutdown(replacement);
	}
});

test("stays silent outside a Git worktree", async () => {
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			return { kind: "inactive" };
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.ok(app.statuses.every((status) => status === undefined));
	assert.ok(app.widgets.every((widget) => widget === undefined));
	assert.deepEqual(app.notifications, []);
	assert.equal(loads, 1);

	await app.shutdown(ctx);
});

test("does not poll presentation or duplicate observations", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const pullRequest = currentPullRequest();
	const expected = pullRequestObservation(pullRequest);
	assert.ok(expected);
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			return pullRequest;
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.equal(loads, 1);
	assert.deepEqual(app.appended, [{ customType: "pi-pr-observation", data: expected }]);

	t.mock.timers.tick(60_000);
	await flush();
	assert.equal(loads, 1, "advancing time must not perform another presentation load");
	assert.equal(app.appended.length, 1);
	await app.shutdown(ctx);
});

test("restores the newest valid observation and resets it on session replacement", async () => {
	const older = pullRequestObservation(currentPullRequest());
	assert.ok(older);
	const latest = {
		...older,
		pullRequest: {
			...older.pullRequest,
			number: 43,
			url: "https://github.com/acme/project/pull/43",
		},
	};
	const seen: unknown[] = [];
	const app = harness({
		async load(_pi, _context, _inspectedLocal, observation) {
			seen.push(observation);
			return { kind: "inactive" };
		},
	});
	const first = app.context("rpc", [
		{ type: "custom", customType: "pi-pr-observation", data: older },
		{ type: "custom", customType: "pi-pr-observation", data: { pullRequest: "malformed" } },
		{ type: "custom", customType: "pi-pr-observation", data: latest },
		{ type: "custom", customType: "pi-pr-observation", data: null },
	]);
	const replacement = app.context("rpc", []);

	await app.start(first);
	await app.start(replacement);
	assert.deepEqual(seen, [latest, undefined]);
	await app.shutdown(replacement);
});

test("does not persist a stale observation after session replacement", async () => {
	const stale = deferred<CurrentPullRequest>();
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			return loads === 1 ? stale.promise : { kind: "inactive" };
		},
	});
	const first = app.context();
	const replacement = app.context();

	const staleStart = app.start(first);
	await flush();
	await app.start(replacement);
	stale.resolve(currentPullRequest());
	await staleStart;
	assert.deepEqual(app.appended, []);
	await app.shutdown(replacement);
});

for (const [initial, footer] of [
	[currentPullRequest(), "PR #42 · merge-ready"],
	[{ kind: "blocked", issue: { kind: "origin-invalid" } }, "PR · discovery blocked"],
	[new Error("lookup failed"), "PR · status unavailable"],
] satisfies Array<[CurrentPullRequest | CurrentPullRequestDiscovery | Error, string]>)
test(`clears ${footer} when a worktree becomes inactive after a native refresh`, async () => {
	const results: Array<CurrentPullRequest | CurrentPullRequestDiscovery | Error> = [
		initial,
		{ kind: "inactive" },
	];
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			const result = results.shift();
			if (!result) throw new Error("Unexpected pull request refresh");
			if (result instanceof Error) throw result;
			return result;
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.equal(loads, 1);
	assert.equal(plain(app.statuses.at(-1) ?? ""), footer);
	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.equal(loads, 2);
	assert.deepEqual(app.statuses.at(-1), undefined);
	assert.deepEqual(app.widgets.at(-1), undefined);

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.equal(loads, 2, "an inactive worktree must stay silent");

	await app.shutdown(ctx);
});

test("refreshes a configured PR after successful delegated work settles", async () => {
	const results = [
		currentPullRequest(),
		currentPullRequest({ conditions: { ci: "failure" } }),
	];
	const app = harness({
		async load() {
			const result = results.shift();
			if (!result) throw new Error("Unexpected pull request refresh");
			return result;
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	await app.tool({ toolName: "delegate_task", isError: false, input: {} }, ctx);
	await app.settle(ctx);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · CI failed");

	await app.shutdown(ctx);
});

test("warns once for one blocked issue and warns again after recovery", async () => {
	const blocked: CurrentPullRequestDiscovery = {
		kind: "blocked",
		issue: {
			kind: "candidate-prs-ambiguous",
			urls: [
				new URL("https://github.com/acme/project/pull/43"),
				new URL("https://github.com/acme/project/pull/42"),
			],
		},
	};
	const results: Array<CurrentPullRequestDiscovery | CurrentPullRequest> = [
		blocked,
		{ kind: "blocked", issue: { kind: "candidate-prs-ambiguous", urls: [
			new URL("https://github.com/acme/project/pull/42"),
			new URL("https://github.com/acme/project/pull/43"),
		] } },
		currentPullRequest(),
		blocked,
	];
	const app = harness({
		async load() {
			const result = results.shift();
			if (!result) throw new Error("Unexpected pull request refresh");
			return result;
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.equal(app.notifications.length, 1);
	assert.equal(app.notifications[0]?.type, "warning");
	assert.match(app.notifications[0]?.message ?? "", /pull\/42, https:\/\/github\.com\/acme\/project\/pull\/43/);

	for (const command of ["git push origin HEAD", "git commit -m recovery", "git push origin HEAD"]) {
		await app.tool({ toolName: "bash", input: { command }, isError: false }, ctx);
	}
	assert.equal(app.notifications.length, 2);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR · target ambiguous");

	await app.shutdown(ctx);
});

test("renders the shared projection and refreshes after successful create, push, or guarded commit", async () => {
	const commitDiscovery = deferred<CurrentPullRequestDiscovery>();
	const results: Array<CurrentPullRequest | CurrentPullRequestDiscovery | Promise<CurrentPullRequestDiscovery>> = [
		currentPullRequest({ conditions: { ci: "failure" } }),
		currentPullRequest({ conditions: { ci: "running" } }),
		noPullRequest(1),
		commitDiscovery.promise,
	];
	const signals: Array<AbortSignal | undefined> = [];
	const app = harness({
		async load(_pi, context) {
			signals.push(context.signal);
			const result = results.shift();
			if (result === undefined) throw new Error("Unexpected pull request refresh");
			return result;
		},
	});
	const noUi = { hasUI: false, sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
	const ctx = app.context();

	await app.start(noUi);
	await app.tool({ toolName: "bash", input: { command: "gh pr create --fill" }, isError: false }, noUi);
	assert.equal(signals.length, 0);

	await app.start(ctx);
	assert.equal(signals.length, 1);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · CI failed");
	assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));

	await app.tool({
		toolName: "bash",
		input: { command: "git status && gh pr create --fill" },
		isError: false,
	}, ctx);
	assert.equal(signals.length, 2);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · CI running");
	assert.deepEqual(app.widgets.at(-1), widgetLine("! Run /pr to wait for CI, then continue"));

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.equal(signals.length, 3);
	assert.equal(app.statuses.at(-1), undefined);
	assert.deepEqual(app.widgets.at(-1), widgetLine("● Run /pr to create pull request"));

	await app.tool({ toolName: "pi_git_commit", input: { action: "inspect" }, isError: false }, ctx);
	await app.tool({ toolName: "pi_git_commit", input: { action: "commit" }, isError: true }, ctx);
	assert.equal(signals.length, 3);
	// Tool results must not wait for PR discovery.
	await app.tool({ toolName: "pi_git_commit", input: { action: "commit" }, isError: false }, ctx);
	assert.equal(signals.length, 4);
	commitDiscovery.resolve(noPullRequest(2));

	await app.shutdown(ctx);
});

test("failed CI replaces review feedback in the footer on refresh", async () => {
	const results = [
		currentPullRequest({ conditions: { unresolvedThreads: 1 } }),
		currentPullRequest({ conditions: { unresolvedThreads: 1, ci: "failure" } }),
	];
	const app = harness({
		async load() {
			const result = results.shift();
			if (result === undefined) throw new Error("Unexpected pull request refresh");
			return result;
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · 1 unresolved");
	assert.deepEqual(app.widgets.at(-1), widgetLine("! Run /pr to address review feedback"));

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · CI failed");
	assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));

	await app.shutdown(ctx);
});

test("shows plain immediate RPC routing feedback while fresh discovery is deferred", async () => {
	const discovery = deferred<"fix-ci">();
	const app = harness({
		async load() {
			return currentPullRequest({ conditions: { ci: "failure" } });
		},
		async commandHandler() {
			return discovery.promise;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		const statusWrites = app.statuses.length;
		const command = app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.widgets.at(-1), routingWidgetLine);
		assert.doesNotMatch((app.widgets.at(-1) as string[])[0] ?? "", /\x1b/);
		assert.equal(app.statuses.length, statusWrites, "routing must preserve the footer");

		discovery.resolve("fix-ci");
		await command;
		assert.equal(app.widgets.at(-1), undefined);
	} finally {
		await app.shutdown(ctx);
	}
});

test("keeps the RPC widget as a plain icon-prefixed action despite a terminal theme", async () => {
	const app = harness({
		async load() {
			return currentPullRequest({ conditions: { ci: "failure" } });
		},
		theme(color, text) {
			return `<${color}>${text}</${color}>`;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		assert.notEqual(typeof app.widgets.at(-1), "function");
		assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));
		assert.doesNotMatch((app.widgets.at(-1) as string[])[0] ?? "", /\x1b/);
	} finally {
		await app.shutdown(ctx);
	}
});

test("animates and clears a width-aware TUI routing widget at route resolution", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const discovery = deferred<void>();
	const interaction = deferred<void>();
	const app = harness({
		async load() {
			return currentPullRequest({ conditions: { ci: "failure" } });
		},
		async commandHandler(_args, _ctx, onRouteResolved) {
			await discovery.promise;
			onRouteResolved?.("none");
			await interaction.promise;
			return "none";
		},
	});
	const ctx = app.context("tui");
	const renderWidget = (widget: unknown, width: number): string[] => {
		assert.equal(typeof widget, "function");
		const component = (widget as (tui: unknown, theme: {
			fg(color: string, text: string): string;
		}) => { render(width: number): string[] })({}, {
			fg(color, text) { return `<${color}>${text}</${color}>`; },
		});
		return component.render(width);
	};

	try {
		await app.start(ctx);
		const statusWrites = app.statuses.length;
		const command = app.command().handler("", ctx as ExtensionCommandContext);
		const firstWidget = app.widgets.at(-1);
		assert.deepEqual(renderWidget(firstWidget, 0), []);
		assert.match(renderWidget(firstWidget, 80)[0] ?? "", /<accent>⠋<\/accent> Checking pull request…/);
		assert.ok(renderWidget(firstWidget, 8).every((line) => visibleWidth(line) <= 8));

		t.mock.timers.tick(80);
		assert.match(renderWidget(app.widgets.at(-1), 80)[0] ?? "", /<accent>⠙<\/accent> Checking pull request…/);

		discovery.resolve();
		await flush();
		assert.equal(app.widgets.at(-1), undefined, "routing feedback clears before route interaction");
		assert.equal(app.statuses.length, statusWrites, "routing must preserve the footer");
		const widgetWrites = app.widgets.length;
		t.mock.timers.tick(160);
		assert.equal(app.widgets.length, widgetWrites, "route resolution must stop animation");

		interaction.resolve();
		await command;
	} finally {
		await app.shutdown(ctx);
	}
});

test("uses a width-aware single-line widget component in TUI", async () => {
	const app = harness({
		async load() {
			return currentPullRequest({ conditions: { unresolvedThreads: 123_456_789 } });
		},
	});
	const ctx = app.context("tui");

	try {
		await app.start(ctx);
		const widget = app.widgets.at(-1);
		assert.equal(typeof widget, "function");
		const component = (widget as (tui: unknown, theme: {
			fg(color: string, text: string): string;
		}) => { render(width: number): string[] })({} as never, {
			fg(_color, text) { return `\x1b[36m${text}\x1b[0m`; },
		});
		assert.deepEqual(component.render(0), []);
		const lines = component.render(8);
		assert.equal(lines.length, 1);
		assert.ok(lines.every((line) => visibleWidth(line) <= 8));
	} finally {
		await app.shutdown(ctx);
	}
});

test("shows the create widget only after preflight reports an ahead commit", async () => {
	let ahead = 0;
	const app = harness({
		async load() {
			return noPullRequest(ahead);
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		assert.equal(app.widgets.at(-1), undefined);

		ahead = 1;
		await app.tool({ toolName: "bash", input: { command: "git commit -m change" }, isError: false }, ctx);
		assert.deepEqual(app.widgets.at(-1), widgetLine("● Run /pr to create pull request"));
	} finally {
		await app.shutdown(ctx);
	}
});

test("background Git cannot prompt on the controlling terminal", { skip: process.platform === "win32" }, () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-pr-ssh-"));
	try {
		const ssh = join(directory, "ssh");
		writeFileSync(ssh, '#!/bin/sh\nprintf "PROMPT_LEAK" > /dev/tty\nprintf "Host key verification failed.\\n" >&2\nexit 255\n', { mode: 0o755 });
		const module = fileURLToPath(new URL("../extensions/pr.ts", import.meta.url));
		const program = `import { discoveryExec } from ${JSON.stringify(module)};
const result = await discoveryExec("git", ["ls-remote", "git@github.com:acme/project.git", "HEAD"], { cwd: process.cwd(), timeoutMs: 5000 });
console.log("RESULT", JSON.stringify(result));`;
		const python = `import os, pty, select, sys, time, signal
pid, fd = pty.fork()
if pid == 0:
 os.environ['GIT_SSH_COMMAND'] = sys.argv[1]
 os.execv(sys.argv[2], [sys.argv[2], '--input-type=module', '-e', sys.argv[3]])
out = b''
end = time.monotonic() + 8
while time.monotonic() < end:
 ready, _, _ = select.select([fd], [], [], 0.2)
 if ready:
  try: out += os.read(fd, 65536)
  except OSError: pass
 done, status = os.waitpid(pid, os.WNOHANG)
 if done: break
else:
 os.kill(pid, signal.SIGKILL)
 os.waitpid(pid, 0)
 sys.exit('child timed out')
sys.stdout.buffer.write(out)
sys.exit(os.waitstatus_to_exitcode(status))`;
		const output = execFileSync("python3", ["-c", python, ssh, process.execPath, program], { encoding: "utf8", timeout: 10_000 });
		assert.doesNotMatch(output, /PROMPT_LEAK/);
		assert.match(output, /Host key verification failed/);
		assert.match(output, /"code":128/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("default status discovery reports a Git host key failure", { skip: process.platform === "win32" }, async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-pr-discovery-"));
	const previousPath = process.env.PATH, previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	writeFileSync(join(directory, "git"), '#!/bin/sh\nif [ "$1" = rev-parse ]; then pwd; exit 0; fi\nprintf "Host key verification failed.\\n" >&2\nexit 128\n', { mode: 0o755 });
	process.env.PATH = `${directory}:${previousPath}`;
	process.env.PI_CODING_AGENT_DIR = directory;
	const exec: Exec = async (command, args) => {
			const key = `${command} ${args.join(" ")}`;
			if (key === "git rev-parse --is-inside-work-tree") return execResult("true\n");
			if (key === "git remote -v") return execResult("origin\tgit@github.com:acme/project.git (fetch)\n");
			if (key === "git branch --show-current") return execResult("feature\n");
			if (key === "git for-each-ref --format=%(push:short) refs/heads/feature") return execResult("origin/feature\n");
			if (key === "git remote") return execResult("origin\n");
			if (key === "git check-ref-format --branch feature") return execResult("feature\n");
			if (key.startsWith("git remote get-url ")) return execResult("git@github.com:acme/project.git\n");
			if (key.startsWith("gh repo view ")) return execResult(JSON.stringify({ nameWithOwner: "acme/project", url: "https://github.com/acme/project" }));
			throw new Error(`Unexpected command: ${key}`);
	};
	const app = harness({ useDefaultDiscovery: true, async load() { throw new Error("unexpected discovery override"); }, exec });
	const ctx = { ...app.context(), cwd: directory };
	try {
		await app.start(ctx);
		for (let i = 0; i < 100 && app.notifications.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.match(app.notifications[0]?.message ?? "", /SSH host key verification failed/);
		assert.equal(app.execCalls.some(({ args }) => args[0] === "ls-remote"), false);
		const link = harness({ useDefaultCommandHandler: true, canonicalWorktree: async (cwd) => cwd,
			async load() { return currentPullRequest({ provenance: "inferred" }); }, exec });
		const linkCtx = { ...link.context(), cwd: directory };
		try {
			await link.start(linkCtx);
			await assert.rejects(link.command().handler("", linkCtx as ExtensionCommandContext), /SSH host key verification failed/);
			assert.equal(link.execCalls.some(({ args }) => args[0] === "ls-remote"), false);
		} finally { await link.shutdown(linkCtx); }
	} finally {
		await app.shutdown(ctx);
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(directory, { recursive: true, force: true });
	}
});

test("reports SSH host key failures with trust guidance", async () => {
	const app = harness({ async load() { throw new Error("git fetch failed: Host key verification failed."); } });
	const ctx = app.context();
	try {
		await app.start(ctx);
		assert.match(app.notifications[0]?.message ?? "", /SSH host key verification failed.*Verify the host key/);
		assert.equal(app.notifications[0]?.type, "error");
	} finally {
		await app.shutdown(ctx);
	}
});

test("reports startup render failures without publishing a broken status", async () => {
	const app = harness({
		async load() {
			return currentPullRequest();
		},
		theme() {
			throw new Error("theme failed");
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.deepEqual(app.notifications, [{ message: "PR status refresh failed: status unavailable", type: "error" }]);
	assert.ok(app.statuses.every((status) => status === undefined));
	await app.shutdown(ctx);
});

test("reports detached render failures once and resumes after recovery", async () => {
	let failure: string | undefined;
	const app = harness({
		async load() {
			return currentPullRequest();
		},
		theme(_color, text) {
			if (failure) throw new Error(failure);
			return text;
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	const statusWritesBeforeFailure = app.statuses.length;
	const widgetWritesBeforeFailure = app.widgets.length;
	failure = "native render failed";
	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.deepEqual(app.notifications, [{
		message: "PR status refresh failed: status unavailable",
		type: "error",
	}]);
	assert.equal(app.statuses.length, statusWritesBeforeFailure);
	assert.equal(app.widgets.length, widgetWritesBeforeFailure);

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.equal(app.notifications.length, 1, "persistent refresh failures must not spam notifications");

	failure = undefined;
	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	failure = "tool render failed";
	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.deepEqual(app.notifications.at(-1), {
		message: "PR status refresh failed: status unavailable",
		type: "error",
	});

	failure = undefined;
	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	failure = "command refresh failed";
	await app.command().handler("", ctx as ExtensionCommandContext);
	await flush();
	assert.deepEqual(app.notifications.at(-1), {
		message: "PR status refresh failed: status unavailable",
		type: "error",
	});
	assert.equal(app.notifications.length, 3);

	await app.shutdown(ctx);
});

test("reports lookup failures once, clears stale actions, and resets after recovery", async () => {
	const results: Array<CurrentPullRequest | Error> = [
		new Error("initial lookup failed"),
		new Error("initial lookup failed again"),
		currentPullRequest({ conditions: { ci: "failure" } }),
		new Error("later lookup failed"),
	];
	const app = harness({
		async load() {
			const result = results.shift();
			if (result === undefined) throw new Error("Unexpected pull request refresh");
			if (result instanceof Error) throw result;
			return result;
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.deepEqual(app.notifications, [{
		message: "PR status refresh failed: status unavailable",
		type: "error",
	}]);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR · status unavailable");
	assert.equal(app.widgets.at(-1), undefined);

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.equal(app.notifications.length, 1, "repeated lookup failures must not spam notifications");

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · CI failed");
	assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));
	const statusWrites = app.statuses.length;
	const widgetWrites = app.widgets.length;

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.deepEqual(app.notifications.at(-1), {
		message: "PR status refresh failed: status unavailable",
		type: "error",
	});
	assert.equal(app.notifications.length, 2);
	assert.equal(app.statuses.length, statusWrites);
	assert.equal(app.widgets.length, widgetWrites + 1);
	assert.equal(app.widgets.at(-1), undefined);

	await app.shutdown(ctx);
});

test("reports generic then sanitized rate-limit failures, clears its stale action, and does not retry /pr", async () => {
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			if (loads === 1) return currentPullRequest({ conditions: { ci: "failure" } });
			if (loads === 2) throw new Error("native refresh failed");
			throw new GitHubRateLimitError();
		},
		useDefaultCommandHandler: true,
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.deepEqual(app.notifications, [{
		message: "PR status refresh failed: status unavailable",
		type: "error",
	}]);
	assert.equal(app.widgets.at(-1), undefined);

	await assert.rejects(
		app.command().handler("", ctx as ExtensionCommandContext),
		(error: unknown) => error instanceof GitHubRateLimitError,
	);
	assert.equal(loads, 3);
	assert.deepEqual(app.notifications, [
		{
			message: "PR status refresh failed: status unavailable",
			type: "error",
		},
		{
			message: "GitHub API rate limit exhausted; retry after GitHub resets it",
			type: "error",
		},
	]);
	assert.equal(
		app.notifications.filter(({ message }) => message === "GitHub API rate limit exhausted; retry after GitHub resets it").length,
		1,
	);
	assert.doesNotMatch(app.notifications.at(-1)?.message ?? "", /secret|password|token/i);
	assert.equal(app.widgets.at(-1), undefined, "a rate-limited /pr must clear the stale action");

	await flush();
	assert.equal(loads, 3, "a rate-limited /pr must not schedule an immediate refresh");
	await app.shutdown(ctx);
});

test("refreshes a stale open PR in the background only on idle settlement", async () => {
	const pending = deferred<CurrentPullRequest>();
	let now = 0;
	let idle = true;
	let loads = 0;
	let signal: AbortSignal | undefined;
	const app = harness({
		now: () => now,
		isIdle: () => idle,
		async load(_pi, ctx) {
			if (++loads === 1) return currentPullRequest({ conditions: { ci: "running" } });
			signal = ctx.signal;
			return pending.promise;
		},
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		now = 119_999;
		await app.settle(ctx);
		assert.equal(loads, 1);
		now = 120_000;
		idle = false;
		await app.settle(ctx);
		assert.equal(loads, 1);
		idle = true;
		await app.settle(ctx);
		assert.equal(loads, 2, "settlement must not wait for background discovery");
		await app.settle(ctx);
		assert.equal(signal?.aborted, false, "settlement must not cancel active discovery");
		pending.resolve(currentPullRequest({ lifecycle: "merged" }));
		await flush();
		assert.equal(loads, 2, "settlement must not queue another discovery");
		assert.match(plain(app.statuses.at(-1) ?? ""), /PR #42.*merged/);
	} finally { await app.shutdown(ctx); }
});

test("polls an idle transient PR with backoff until its state is terminal", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const responses = [
		...Array<CurrentPullRequest>(3).fill(currentPullRequest({ conditions: { ci: "running" } })),
		currentPullRequest({ conditions: { mergeability: "pending" } }),
		currentPullRequest({ lifecycle: "merged" }),
	];
	let loads = 0;
	const app = harness({ async load() { return responses[loads++]!; } });
	const ctx = app.context();
	const advance = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
	try {
		await app.start(ctx);
		assert.match(plain(String(app.statuses.at(-1))), /PR #42.*CI running/);
		for (const delay of [30_000, 60_000, 120_000]) {
			const before = loads;
			await advance(delay - 1);
			assert.equal(loads, before, `no poll before ${delay} ms`);
			await advance(1);
			assert.equal(loads, before + 1, `one poll after ${delay} ms`);
		}
		await advance(30_000);
		assert.equal(loads, 5, "a state change resets the backoff");
		assert.match(plain(String(app.statuses.at(-1))), /PR #42.*merged/);
		await advance(3_600_000);
		assert.equal(loads, 5, "a terminal state stops polling");
	} finally { await app.shutdown(ctx); }
});

test("retries repository lookup outages with idle backoff and recovers without user action", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let loads = 0;
	let idle = false;
	const app = harness({
		isIdle: () => idle,
		async load() {
			if (++loads < 7) throw new GitHubRepositoryLookupError("Read push repository failed: exit code 1");
			return currentPullRequest({ conditions: { ci: "failure" } });
		},
	});
	const ctx = app.context();
	const advance = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
	try {
		await app.start(ctx);
		assert.equal(plain(app.statuses.at(-1) ?? ""), "PR · status unavailable");
		await advance(30_000);
		assert.equal(loads, 1, "busy sessions do not retry");
		idle = true;
		for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
			await advance(delay - 1);
			const before: number = loads;
			await advance(1);
			assert.equal(loads, before + 1);
		}
		assert.equal(loads, 7);
		assert.match(plain(app.statuses.at(-1) ?? ""), /PR #42.*CI failed/);
		assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));
		assert.equal(app.notifications.length, 1);
		await advance(3_600_000);
		assert.equal(loads, 7, "a recovered final state stops retries");
	} finally { await app.shutdown(ctx); }
});

test("repository lookup retry stops when discovery finds invalid target configuration", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let loads = 0;
	const app = harness({ async load() {
		if (++loads === 1) throw new GitHubRepositoryLookupError("Read push repository failed: exit code 1");
		return { kind: "blocked", issue: { kind: "target-invalid" } };
	} });
	const ctx = app.context();
	try {
		await app.start(ctx);
		t.mock.timers.tick(30_000);
		await flush();
		assert.match(plain(app.statuses.at(-1) ?? ""), /discovery blocked/);
		t.mock.timers.tick(3_600_000);
		await flush();
		assert.equal(loads, 2);
	} finally { await app.shutdown(ctx); }
});

test("repository lookup retry stops on configured target validation failure", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let loads = 0;
	const app = harness({ async load() {
		if (++loads === 1) throw new GitHubRepositoryLookupError("Read push repository failed: exit code 1");
		throw new PullRequestLoadError("fetch and push repositories do not match");
	} });
	const ctx = app.context();
	try {
		await app.start(ctx);
		t.mock.timers.tick(30_000);
		await flush();
		t.mock.timers.tick(3_600_000);
		await flush();
		assert.equal(loads, 2);
	} finally { await app.shutdown(ctx); }
});

test("repository lookup retry stops on quota failure", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let loads = 0;
	const app = harness({ async load() {
		if (++loads === 1) throw new GitHubRepositoryLookupError("Read push repository failed: exit code 1");
		throw new GitHubRateLimitError();
	} });
	const ctx = app.context();
	await app.start(ctx);
	t.mock.timers.tick(30_000);
	await flush();
	assert.equal(loads, 2);
	assert.match(app.notifications.at(-1)?.message ?? "", /rate limit exhausted/);
	t.mock.timers.tick(3_600_000);
	await flush();
	assert.equal(loads, 2);
	await app.shutdown(ctx);
});

test("defers polling while busy and stops polling at shutdown", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let idle = false;
	let loads = 0;
	const app = harness({
		isIdle: () => idle,
		async load() { loads += 1; return currentPullRequest({ conditions: { ci: "running" } }); },
	});
	const ctx = app.context();
	await app.start(ctx);
	t.mock.timers.tick(30_000);
	await flush();
	assert.equal(loads, 1, "a busy session skips the poll");
	idle = true;
	t.mock.timers.tick(30_000);
	await flush();
	assert.equal(loads, 2, "a skipped poll is rescheduled");
	await app.shutdown(ctx);
	t.mock.timers.tick(3_600_000);
	await flush();
	assert.equal(loads, 2);
});

test("does not poll a transient condition hidden behind a higher-priority footer status", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let loads = 0;
	const app = harness({ async load() { loads += 1; return currentPullRequest({ conditions: { draft: true, ci: "running" } }); } });
	const ctx = app.context();
	try {
		await app.start(ctx);
		assert.match(plain(String(app.statuses.at(-1))), /PR #42.*draft/);
		t.mock.timers.tick(3_600_000);
		await flush();
		assert.equal(loads, 1);
	} finally { await app.shutdown(ctx); }
});

test("a /pr quota failure stops polling", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let loads = 0;
	const app = harness({
		useDefaultCommandHandler: true,
		async load() {
			if (++loads === 1) return currentPullRequest({ conditions: { ci: "running" } });
			throw new GitHubRateLimitError();
		},
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await assert.rejects(app.command().handler("", ctx as ExtensionCommandContext), GitHubRateLimitError);
		assert.equal(loads, 2);
		t.mock.timers.tick(3_600_000);
		await flush();
		assert.equal(loads, 2);
	} finally { await app.shutdown(ctx); }
});

for (const state of ["inactive", "absent", "blocked", "merged", "closed"] as const) {
	test(`does not stale-refresh ${state} discovery`, async () => {
		let now = 0;
		let loads = 0;
		const app = harness({
			now: () => now,
			async load() {
				loads += 1;
				if (state === "inactive") return { kind: "inactive" };
				if (state === "absent") return noPullRequest();
				if (state === "blocked") return { kind: "blocked", issue: { kind: "published-without-pr", remote: "origin" } };
				return currentPullRequest({ lifecycle: state });
			},
		});
		const ctx = app.context();
		try {
			await app.start(ctx);
			now = 120_000;
			await app.settle(ctx);
			assert.equal(loads, 1);
		} finally { await app.shutdown(ctx); }
	});
}

for (const quota of [false, true]) test(`delays stale refresh after ${quota ? "quota" : "generic"} failure completion`, async () => {
	const pending = deferred<CurrentPullRequest>();
	let now = 0;
	let loads = 0;
	const app = harness({
		now: () => now,
		async load() {
			if (++loads === 2) return pending.promise;
			return currentPullRequest();
		},
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		now = 120_000;
		await app.settle(ctx);
		now = 150_000;
		pending.reject(quota ? new GitHubRateLimitError() : new Error("temporary failure"));
		await flush();
		await app.settle(ctx);
		now = 269_999;
		await app.settle(ctx);
		assert.equal(loads, 2, "failed discovery must reset age at completion");
		assert.equal(app.notifications.length, 1);
		now = 270_000;
		await app.settle(ctx);
		await flush();
		assert.equal(loads, 3);
	} finally { await app.shutdown(ctx); }
});

test("command route discovery resets stale age before workflow dispatch completes", async () => {
	const worktree = deferred<string>();
	let now = 0;
	let loads = 0;
	const app = harness({
		now: () => now,
		async load() { loads += 1; return currentPullRequest({ conditions: { ci: "failure" } }); },
		useDefaultCommandHandler: true,
		canonicalWorktree: () => worktree.promise,
		createCiFixer: () => ({}) as never,
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		now = 120_000;
		const command = app.command().handler("", ctx as ExtensionCommandContext);
		await flush();
		now = 239_999;
		await app.settle(ctx);
		assert.equal(loads, 2, "fresh route discovery must delay stale refresh");
		worktree.resolve("/repo");
		await command;
	} finally { await app.shutdown(ctx); }
});

test("serializes native-event refreshes, retains loader errors, and stops cleanly", async () => {
	const pending = deferred<CurrentPullRequest | null>();
	const duringShutdown = deferred<CurrentPullRequest | null>();
	const signals: Array<AbortSignal | undefined> = [];
	let calls = 0;
	const app = harness({
		async load(_pi, context) {
			signals.push(context.signal);
			calls += 1;
			if (calls === 1) return currentPullRequest({ conditions: { ci: "failure" } });
			if (calls === 2) return pending.promise;
			if (calls === 3) throw new Error("temporary GitHub failure");
			if (calls === 4) return duringShutdown.promise;
			throw new Error("Unexpected pull request refresh");
		},
	});
	const ctx = app.context();

	await app.start(ctx);
	assert.equal(calls, 1);
	const pendingRefresh = app.tool({
		toolName: "bash",
		input: { command: "gh pr create --fill" },
		isError: false,
	}, ctx);
	await flush();
	assert.equal(calls, 2);
	assert.equal(signals[1]?.aborted, false);

	await app.tool({ toolName: "bash", input: { command: "git push origin HEAD" }, isError: false }, ctx);
	assert.equal(calls, 2, "matching tool result queues behind the active refresh");

	pending.resolve(currentPullRequest({ conditions: { ci: "running" } }));
	await pendingRefresh;
	await flush();
	assert.equal(calls, 3, "queued refresh runs after the active request");
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · CI running");
	assert.equal(app.widgets.at(-1), undefined);
	assert.deepEqual(app.notifications, [{
		message: "PR status refresh failed: status unavailable",
		type: "error",
	}]);

	const shutdownRefresh = app.tool({
		toolName: "bash",
		input: { command: "git push origin HEAD" },
		isError: false,
	}, ctx);
	await flush();
	assert.equal(calls, 4);
	assert.equal(signals[3]?.aborted, false);
	await app.tool({ toolName: "bash", input: { command: "gh pr create --fill" }, isError: false }, ctx);
	assert.equal(calls, 4, "matching tool result queues behind the signal-ignoring request");

	const statusWritesBeforeShutdown = app.statuses.length;
	const widgetWritesBeforeShutdown = app.widgets.length;
	await app.shutdown(ctx);
	assert.equal(signals[3]?.aborted, true);
	const callsAfterShutdown = calls;

	duringShutdown.resolve(currentPullRequest());
	await shutdownRefresh;
	await flush();
	assert.equal(calls, callsAfterShutdown, "shutdown must not restart queued refreshes");
	assert.equal(app.statuses.length, statusWritesBeforeShutdown, "shutdown request must not render a status");
	assert.equal(app.widgets.length, widgetWritesBeforeShutdown, "shutdown request must not render a widget");
});

test("session replacement stops routing animation before stale /pr completion", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const workflow = deferred<"create">();
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			return loads === 1 ? noPullRequest(1) : currentPullRequest({ conditions: { ci: "failure" } });
		},
		async commandHandler() {
			return workflow.promise;
		},
	});
	const firstSession = app.context("tui");
	const secondSession = app.context();

	await app.start(firstSession);
	const staleCommand = assert.rejects(app.command().handler("", firstSession as ExtensionCommandContext), /session changed during dispatch/);
	assert.equal(typeof app.widgets.at(-1), "function");
	const widgetWritesBeforeTick = app.widgets.length;
	t.mock.timers.tick(80);
	assert.equal(app.widgets.length, widgetWritesBeforeTick + 1);
	assert.equal(typeof app.widgets.at(-1), "function");

	await app.shutdown(firstSession);
	const widgetWritesAfterShutdown = app.widgets.length;
	t.mock.timers.tick(160);
	assert.equal(app.widgets.length, widgetWritesAfterShutdown, "shutdown must stop the stale spinner timer");
	await app.start(secondSession);
	assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · CI failed");
	assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));
	const statusWrites = app.statuses.length;
	const widgetWrites = app.widgets.length;

	workflow.resolve("create");
	await staleCommand;
	assert.equal(app.statuses.length, statusWrites);
	assert.equal(app.widgets.length, widgetWrites);

	await app.shutdown(secondSession);
});

test("keeps the create hint cleared until the workflow settles", async () => {
	const workflow = deferred<void>();
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			return loads === 1 ? noPullRequest(1) : currentPullRequest();
		},
		async commandHandler() {
			await workflow.promise;
			return "create";
		},
	});
	const ctx = app.context();
	const previousCapabilities = getCapabilities();
	setCapabilities({ ...previousCapabilities, hyperlinks: true });

	try {
		await app.start(ctx);
		assert.deepEqual(app.widgets.at(-1), widgetLine("● Run /pr to create pull request"));

		const command = app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.widgets.at(-1), routingWidgetLine, "routing feedback replaces the hint immediately");
		workflow.resolve(undefined);
		await command;

		await app.tool({
			toolName: "bash",
			input: { command: "git push origin HEAD" },
			isError: false,
		}, ctx);
		assert.equal(loads, 1);
		assert.deepEqual(app.notifications, [], "the expected published ref must not warn");
		assert.equal(app.widgets.at(-1), undefined, "a create-workflow refresh must not restore the hint");

		await app.settle(ctx);
		assert.equal(loads, 2);
		assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · merge-ready");
		assert.match(app.statuses.at(-1) ?? "", /\x1b\]8;;https:\/\/github\.com\/acme\/project\/pull\/42\x1b\\/);
		assert.deepEqual(app.widgets.at(-1), widgetLine("✓ Run /pr to confirm and merge pull request"));

	} finally {
		setCapabilities(previousCapabilities);
		await app.shutdown(ctx);
	}
});

test("normalizes the Herdr workspace label after a create workflow settles", async () => {
	await withHerdrEnvironment("1", "workspace-7", async () => {
		let loads = 0;
		const app = harness({
			async load() {
				loads += 1;
				return loads === 1 ? noPullRequest(1) : currentPullRequest();
			},
			async commandHandler() {
				return "create";
			},
			async exec(_command, args) {
				return args[1] === "get"
					? execResult(JSON.stringify({
						result: { workspace: { workspace_id: "workspace-7", label: "#7 • #8 • Feature · PR #7 · PR #8" } },
					}))
					: execResult();
			},
		});
		const ctx = app.context();

		try {
			await app.start(ctx);
			await app.command().handler("", ctx as ExtensionCommandContext);
			assert.equal(app.execCalls.length, 0);

			await app.settle(ctx);
			assert.deepEqual(app.execCalls.map(({ command, args, options }) => ({
				command,
				args,
				cwd: options?.cwd,
				timeout: options?.timeout,
			})), [
				{
					command: "herdr",
					args: ["workspace", "get", "workspace-7"],
					cwd: "/repo",
					timeout: 10_000,
				},
				{
					command: "herdr",
					args: ["workspace", "rename", "workspace-7", "#42 • Feature"],
					cwd: "/repo",
					timeout: 10_000,
				},
			]);
			assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · merge-ready");
			assert.deepEqual(app.widgets.at(-1), widgetLine("✓ Run /pr to confirm and merge pull request"));
		} finally {
			await app.shutdown(ctx);
		}
	});
});

test("renames the Rex session that holds this pane after a create workflow settles", async () => {
	process.env.REX_BLOCK = "block:b";
	try {
		let loads = 0;
		const app = harness({
			async load() {
				loads += 1;
				return loads === 1 ? noPullRequest(1) : currentPullRequest();
			},
			async commandHandler() {
				return "create";
			},
			async exec(_command, args) {
				if (args[0] === "block") return execResult(JSON.stringify({ session_id: "session:s", block: { block_id: "block:b", window_id: "window:w" } }));
				if (args[1] === "inspect") return execResult(JSON.stringify({ session_id: "session:s", label: "#7 • Feature · PR #7", windows: [] }));
				return execResult();
			},
		});
		const ctx = app.context();
		try {
			await app.start(ctx);
			await app.command().handler("", ctx as ExtensionCommandContext);
			await app.settle(ctx);
			assert.deepEqual(app.execCalls.map(({ command, args }) => [command, ...args]), [
				["rex", "block", "inspect", "block:b", "--json"],
				["rex", "session", "inspect", "session:s", "--json"],
				["rex", "session", "rename", "session:s", "#42 • Feature"],
			]);
			assert.deepEqual(app.notifications, []);
		} finally {
			await app.shutdown(ctx);
		}
	} finally {
		delete process.env.REX_BLOCK;
	}
});

test("keeps one Herdr rename pending through delayed PR discovery", async () => {
	for (const scenario of [
		{ name: "missing", delayed: null },
		{ name: "failed", delayed: new Error("GitHub unavailable") },
	]) {
		await withHerdrEnvironment("1", "workspace-7", async () => {
			let loads = 0;
			const app = harness({
				async load() {
					loads += 1;
					if (loads === 1) return noPullRequest(1);
					if (loads === 2) {
						if (scenario.delayed instanceof Error) throw scenario.delayed;
						return noPullRequest();
					}
					return currentPullRequest();
				},
				async commandHandler() {
					return "create";
				},
				async exec(_command, args) {
					return args[1] === "get"
						? execResult(JSON.stringify({
							result: { workspace: { workspace_id: "workspace-7", label: "Feature" } },
						}))
						: execResult();
				},
			});
			const ctx = app.context();

			try {
				await app.start(ctx);
				await app.command().handler("", ctx as ExtensionCommandContext);
				await app.settle(ctx);
				assert.equal(app.execCalls.length, 0, scenario.name);

				await app.tool({
					toolName: "bash",
					input: { command: "git push origin HEAD" },
					isError: false,
				}, ctx);
				assert.deepEqual(app.execCalls.map(({ args }) => args[1]), ["get", "rename"], scenario.name);
			} finally {
				await app.shutdown(ctx);
			}
		});
	}
});

test("renames once when an observed configured PR rehydrates as closed or merged", async () => {
	for (const lifecycle of ["closed", "merged"] as const) {
		await withHerdrEnvironment("1", "workspace-7", async () => {
			const observed = pullRequestObservation(currentPullRequest());
			assert.ok(observed);
			let loads = 0;
			const app = harness({
				sessionEntries: [{ type: "custom", customType: "pi-pr-observation", data: observed }],
				async load(_pi, _context, _inspectedLocal, observation) {
					loads += 1;
					assert.deepEqual(observation, observed);
					return loads === 1 ? noPullRequest(1) : currentPullRequest({ lifecycle });
				},
				async commandHandler() {
					return "create";
				},
				async exec(_command, args) {
					return args[1] === "get"
						? execResult(JSON.stringify({
							result: { workspace: { workspace_id: "workspace-7", label: "Feature" } },
						}))
						: execResult();
				},
			});
			const ctx = app.context();

			try {
				await app.start(ctx);
				await app.command().handler("", ctx as ExtensionCommandContext);
				await app.settle(ctx);
				assert.equal(plain(app.statuses.at(-1) ?? ""), `PR #42 · ${lifecycle}`);
				assert.deepEqual(app.execCalls.map(({ args }) => args[1]), ["get", "rename"], lifecycle);

				await app.tool({
					toolName: "bash",
					input: { command: "git push origin HEAD" },
					isError: false,
				}, ctx);
				assert.equal(app.execCalls.length, 2, `${lifecycle} rename is one-shot`);
			} finally {
				await app.shutdown(ctx);
			}
		});
	}
});

test("warns without hiding the refreshed PR when Herdr labeling fails", async () => {
	await withHerdrEnvironment("1", "workspace-7", async () => {
		let loads = 0;
		const app = harness({
			async load() {
				loads += 1;
				return loads === 1 ? noPullRequest(1) : currentPullRequest();
			},
			async commandHandler() {
				return "create";
			},
			async exec() {
				return execResult("", 7, "workspace unavailable");
			},
		});
		const ctx = app.context();

		try {
			await app.start(ctx);
			await app.command().handler("", ctx as ExtensionCommandContext);
			await app.settle(ctx);
			assert.deepEqual(app.notifications, [{
				message: "Herdr workspace rename failed: herdr workspace get failed: workspace unavailable",
				type: "warning",
			}]);
			assert.equal(plain(app.statuses.at(-1) ?? ""), "PR #42 · merge-ready");
			assert.deepEqual(app.widgets.at(-1), widgetLine("✓ Run /pr to confirm and merge pull request"));

			await app.tool({
				toolName: "bash",
				input: { command: "git push origin HEAD" },
				isError: false,
			}, ctx);
			assert.equal(app.execCalls.length, 1, "an observed open PR consumes the rename after failure");
			assert.equal(app.notifications.length, 1);
		} finally {
			await app.shutdown(ctx);
		}
	});
});

test("session replacement aborts Herdr labeling before stale rename or warning", async () => {
	await withHerdrEnvironment("1", "workspace-7", async () => {
		const workspaceGet = deferred<ExecResult>();
		let loads = 0;
		const app = harness({
			async load() {
				loads += 1;
				return loads === 1 ? noPullRequest(1) : currentPullRequest();
			},
			async commandHandler() {
				return "create";
			},
			async exec(_command, args) {
				if (args[1] !== "get") throw new Error("stale workspace rename");
				return workspaceGet.promise;
			},
		});
		const firstSession = app.context();
		const secondSession = app.context();

		try {
			await app.start(firstSession);
			await app.command().handler("", firstSession as ExtensionCommandContext);
			const settling = app.settle(firstSession);
			await flush();

			await app.start(secondSession);
			assert.equal(app.execCalls[0]?.options?.signal?.aborted, true);
			workspaceGet.resolve(execResult(JSON.stringify({
				result: { workspace: { workspace_id: "workspace-7", label: "Feature · PR #7" } },
			})));
			await settling;

			assert.equal(app.execCalls.length, 1);
			assert.deepEqual(app.notifications, []);
		} finally {
			await app.shutdown(secondSession);
		}
	});
});

test("keeps a non-create hint hidden until its workflow settles", async () => {
	const workflow = deferred<"fix-ci">();
	let loads = 0;
	let now = 0;
	const app = harness({
		now: () => now,
		async load() {
			loads += 1;
			return loads < 3
				? currentPullRequest({ conditions: { ci: "failure" } })
				: currentPullRequest();
		},
		async commandHandler() {
			return workflow.promise;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));
		const statusWrites = app.statuses.length;

		const command = app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.widgets.at(-1), routingWidgetLine, "routing feedback replaces the hint immediately");
		assert.equal(app.statuses.length, statusWrites, "a non-create route must not clear the footer");

		workflow.resolve("fix-ci");
		await command;
		assert.equal(app.widgets.at(-1), undefined, "the hint stays hidden after workflow dispatch");
		assert.equal(app.statuses.length, statusWrites, "workflow dispatch must not clear the footer");

		await app.tool({
			toolName: "bash",
			input: { command: "git push origin HEAD" },
			isError: false,
		}, ctx);
		assert.equal(app.widgets.at(-1), undefined, "a workflow refresh must not restore the hint");

		now = 120_000;
		await app.settle(ctx);
		await flush();
		assert.equal(loads, 3, "workflow settlement must not add a stale refresh");
		assert.deepEqual(app.widgets.at(-1), widgetLine("✓ Run /pr to confirm and merge pull request"));
	} finally {
		await app.shutdown(ctx);
	}
});

test("tracks creation from the fresh command route instead of stale presentation", async () => {
	const staleNull = deferred<CurrentPullRequest | CurrentPullRequestDiscovery>();
	let staleCreateLoads = 0;
	const staleCreate = harness({
		async load() {
			staleCreateLoads += 1;
			if (staleCreateLoads === 1) return noPullRequest(1);
			if (staleCreateLoads === 2) return staleNull.promise;
			return currentPullRequest();
		},
		async commandHandler() {
			return "none";
		},
	});
	const staleCreateContext = staleCreate.context();
	try {
		await staleCreate.start(staleCreateContext);
		const toolRefresh = staleCreate.tool({
			toolName: "bash",
			input: { command: "git push origin HEAD" },
			isError: false,
		}, staleCreateContext);
		await flush();

		await staleCreate.command().handler("", staleCreateContext as ExtensionCommandContext);
		await flush();
		assert.equal(plain(staleCreate.statuses.at(-1) ?? ""), "PR #42 · merge-ready");

		staleNull.resolve(noPullRequest());
		await toolRefresh;
		assert.equal(plain(staleCreate.statuses.at(-1) ?? ""), "PR #42 · merge-ready");
	} finally {
		await staleCreate.shutdown(staleCreateContext);
	}

	const stalePr = deferred<CurrentPullRequest | CurrentPullRequestDiscovery>();
	let stalePullRequestLoads = 0;
	const stalePullRequest = harness({
		async load() {
			stalePullRequestLoads += 1;
			if (stalePullRequestLoads === 1) return currentPullRequest();
			if (stalePullRequestLoads === 2) return stalePr.promise;
			return noPullRequest(1);
		},
		async commandHandler() {
			return "create";
		},
	});
	const stalePullRequestContext = stalePullRequest.context();
	try {
		await stalePullRequest.start(stalePullRequestContext);
		const toolRefresh = stalePullRequest.tool({
			toolName: "bash",
			input: { command: "git push origin HEAD" },
			isError: false,
		}, stalePullRequestContext);
		await flush();

		await stalePullRequest.command().handler("", stalePullRequestContext as ExtensionCommandContext);
		assert.equal(stalePullRequest.statuses.at(-1), undefined);
		assert.equal(stalePullRequest.widgets.at(-1), undefined);

		stalePr.resolve(currentPullRequest());
		await toolRefresh;
		assert.equal(stalePullRequest.statuses.at(-1), undefined);
		assert.equal(stalePullRequest.widgets.at(-1), undefined);

		await stalePullRequest.settle(stalePullRequestContext);
		assert.deepEqual(stalePullRequest.widgets.at(-1), widgetLine("● Run /pr to create pull request"));
	} finally {
		await stalePullRequest.shutdown(stalePullRequestContext);
	}
});

test("restores the create hint immediately but clears it when its scheduled refresh fails", async () => {
	const scheduledRefresh = deferred<CurrentPullRequest | CurrentPullRequestDiscovery>();
	let loads = 0;
	const app = harness({
		async load() {
			loads += 1;
			if (loads === 1) return noPullRequest(1);
			return await scheduledRefresh.promise;
		},
		async commandHandler() {
			throw new Error("dispatch failed");
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		await assert.rejects(app.command().handler("", ctx as ExtensionCommandContext), /dispatch failed/);
		assert.deepEqual(app.widgets.at(-1), widgetLine("● Run /pr to create pull request"));
		assert.equal(loads, 2);
		scheduledRefresh.reject(new Error("lookup unavailable"));
		await flush();
		assert.equal(app.widgets.at(-1), undefined);
	} finally {
		await app.shutdown(ctx);
	}
});

test("out-of-order /pr results keep every active creation workflow pending", async () => {
	const first = deferred<"create" | "none">();
	const second = deferred<"create" | "none">();
	let commands = 0;
	const app = harness({
		async load() {
			return noPullRequest(1);
		},
		async commandHandler() {
			commands += 1;
			return commands === 1 ? first.promise : second.promise;
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		const older = app.command().handler("", ctx as ExtensionCommandContext);
		const newer = app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.widgets.at(-1), routingWidgetLine);

		second.resolve("create");
		await newer;
		assert.deepEqual(app.widgets.at(-1), routingWidgetLine, "the older unresolved route keeps feedback visible");
		first.resolve("none");
		await older;
		await flush();
		assert.equal(app.widgets.at(-1), undefined);

		await app.settle(ctx);
		assert.deepEqual(app.widgets.at(-1), widgetLine("● Run /pr to create pull request"));
	} finally {
		await app.shutdown(ctx);
	}
});

test("a failed second /pr keeps the active creation workflow pending", async () => {
	let commands = 0;
	const app = harness({
		async load() {
			return noPullRequest(1);
		},
		async commandHandler() {
			commands += 1;
			if (commands === 1) return "create";
			throw new Error("second dispatch failed");
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		await app.command().handler("", ctx as ExtensionCommandContext);
		const failed = app.command().handler("", ctx as ExtensionCommandContext);
		assert.deepEqual(app.widgets.at(-1), routingWidgetLine);
		await assert.rejects(failed, /second dispatch failed/);
		assert.equal(app.widgets.at(-1), undefined, "the active workflow keeps the restored widget hidden");
		await flush();
		assert.equal(app.widgets.at(-1), undefined);

		await app.settle(ctx);
		assert.deepEqual(app.widgets.at(-1), widgetLine("● Run /pr to create pull request"));
	} finally {
		await app.shutdown(ctx);
	}
});

test("/pr restores its hint after a command error and schedules a refresh", async () => {
	let loads = 0;
	let commandCalls = 0;
	const app = harness({
		async load() {
			loads += 1;
			return currentPullRequest({ conditions: { ci: "failure" } });
		},
		async commandHandler() {
			commandCalls += 1;
			throw new Error("route failed");
		},
	});
	const ctx = app.context();
	const noUi = { hasUI: false, sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;

	await app.start(ctx);
	assert.equal(loads, 1);
	await app.command().handler("", noUi as ExtensionCommandContext);
	assert.equal(commandCalls, 0);
	assert.equal(loads, 1);

	const command = app.command().handler("", ctx as ExtensionCommandContext);
	assert.deepEqual(app.widgets.at(-1), routingWidgetLine);
	await assert.rejects(command, /route failed/);
	assert.deepEqual(app.widgets.at(-1), widgetLine("✗ Run /pr to fix CI"));
	await flush();
	assert.equal(commandCalls, 1);
	assert.equal(loads, 2);

	await app.shutdown(ctx);
});

test("requires a newly ahead commit before offering creation after a merge", async () => {
	let loads = 0;
	let ahead = 0;
	const app = harness({
		async load() {
			loads += 1;
			return loads === 1 ? currentPullRequest() : noPullRequest(ahead);
		},
		async commandHandler() {
			return "merge";
		},
	});
	const ctx = app.context();

	try {
		await app.start(ctx);
		assert.deepEqual(app.widgets.at(-1), widgetLine("✓ Run /pr to confirm and merge pull request"));

		await app.command().handler("", ctx as ExtensionCommandContext);
		await flush();
		assert.equal(app.statuses.at(-1), undefined);
		assert.equal(app.widgets.at(-1), undefined);

		ahead = 1;
		await app.tool({
			toolName: "bash",
			input: { command: "git commit -m change" },
			isError: false,
		}, ctx);
		assert.deepEqual(app.widgets.at(-1), widgetLine("● Run /pr to create pull request"));
	} finally {
		await app.shutdown(ctx);
	}
});

test("delegated PR entry rejects a parent's run ID and reserves only child-local authority", async () => {
	const childRunId = "22222222-2222-4222-8222-222222222222";
	const calls: string[] = [];
	const createApp = (owner: "parent" | "child", runId: string) => harness({
		load: async () => noPullRequest(1), useDefaultCommandHandler: true,
		isIdle: () => false, canonicalWorktree: async () => "/repo", newRunId: () => runId,
		createPullRequestCreator(options) {
			calls.push(`${owner}:reserve`);
			assert.equal(options.expectedBase, "main");
			return { async prepare() { calls.push(`${owner}:prepare`); return { kind: "prepared" }; } } as never;
		},
	});
	const parent = createApp("parent", routeRunId);
	const child = createApp("child", childRunId);
	const parentCtx = { ...parent.context(), hasUI: false };
	const childCtx = { ...child.context(), hasUI: false };
	try {
		await parent.start(parentCtx);
		await child.start(childCtx);
		await parent.callTool("pi_git_pr", { base: "main", allowUpstream: true }, parentCtx);
		await assert.rejects(child.callTool("pi_pr_create", { runId: routeRunId, action: "prepare" }, childCtx),
			/No PR workflow is active.*foreign or stale.*owning session/);
		assert.deepEqual(calls, ["parent:reserve"], "foreign IDs must not reserve or mutate a child workflow");
		assert.equal(child.execCalls.length, 0);
		await parent.callTool("pi_pr_create", { runId: routeRunId, action: "prepare" }, parentCtx);
		assert.deepEqual(calls, ["parent:reserve", "parent:prepare"], "the active run stays parent-owned");
		// End the parent workflow before separately authorizing a child-owned invocation.
		await parent.shutdown(parentCtx);
		const started = await child.callTool("pi_git_pr", { base: "main", allowUpstream: true }, childCtx);
		assert.match(JSON.stringify(started.details), /handoff/);
		const continuation = await child.beforeSettle(childCtx);
		assert.equal(continuation?.continue, true);
		assert.match(JSON.stringify(continuation?.entries), new RegExp(`runId=${childRunId} action=prepare`));
		await assert.rejects(child.callTool("pi_pr_create", { runId: routeRunId, action: "prepare" }, childCtx), /wrong or stale/);
		await child.callTool("pi_pr_create", { runId: childRunId, action: "prepare" }, childCtx);
		assert.deepEqual(calls, ["parent:reserve", "parent:prepare", "child:reserve", "child:prepare"]);
	} finally {
		await parent.shutdown(parentCtx);
		await child.shutdown(childCtx);
	}
});

for (const scenario of ["create", "link", "behind", "diverged", "ahead", "dirty", "sweep", "fix-ci", "merge", "draft", "closed", "upstream", "base"] as const)
test(`branch-update-only entry blocks ${scenario}`, async () => {
	const pr = currentPullRequest({ provenance: scenario === "link" ? "inferred" : "configured",
		lifecycle: scenario === "closed" ? "closed" : "open",
		conditions: { draft: scenario === "draft", conflict: !["sweep", "fix-ci", "merge"].includes(scenario),
			ci: scenario === "fix-ci" ? "failure" : "success", changesRequested: scenario === "sweep" } });
	if (scenario === "dirty") pr.local.worktree = "dirty";
	if (scenario === "behind" || scenario === "diverged" || scenario === "ahead") pr.local.head = scenario;
	const app = harness({ load: async () => scenario === "create" ? noPullRequest(1) : pr,
		useDefaultCommandHandler: true,
		inspectSweepRecovery: async () => { throw new Error("must not inspect feedback"); },
		canonicalWorktree: async () => "/repo",
		createBranchUpdater: () => { throw new Error("must not reserve unauthorized work"); },
		createPullRequestCreator: () => { throw new Error("must not reserve unauthorized work"); },
		createWorkPublisher: () => { throw new Error("must not reserve unauthorized work"); },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await assert.rejects(app.callTool("pi_git_pr", { scope: "update-branch",
			...(scenario === "upstream" ? { allowUpstream: false } : {}),
			...(scenario === "base" ? { base: "release" } : {}),
		}, ctx), /Branch update|Branch-update-only authorization|differs from current PR base/);
		assert.equal(app.execCalls.length, 0);
		assert.equal(app.messages.length, 0);
	} finally { await app.shutdown(ctx); }
});

for (const aborted of [false, true]) test(`branch-update-only entry stops after ${aborted ? "abort" : "publication"}, even if the base advances`, async () => {
	const pr = currentPullRequest({ conditions: { conflict: true } });
	let busy = true;
	let reservations = 0;
	const state = { phase: "ready" };
	const app = harness({ load: async () => pr, useDefaultCommandHandler: true, isIdle: () => !busy,
		newRunId: () => routeRunId, canonicalWorktree: async () => "/repo",
		inspectSweepRecovery: async () => { throw new Error("must not inspect feedback"); },
		createBranchUpdater: () => {
			reservations++;
			return { state, async recoveryLaunchAction() { return "rebase"; },
				async rebase() {
					state.phase = aborted ? "blocked" : "verified";
					if (aborted) return { kind: "stale", reason: "stale authority; original head restored", authority: pr, aborted: true };
					return { kind: "verified", head: pr.head.oid };
				},
				async publish() {
					state.phase = "published";
					pr.conditions.conflict = false;
					pr.conditions.baseUpdateRequired = true;
					pr.base.oid = "c".repeat(40);
					pr.head.oid = "d".repeat(40);
					pr.target.remoteOid = pr.head.oid;
					return { kind: "published", head: pr.head.oid };
				},
			} as never;
		},
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		assert.match(JSON.stringify((await app.callTool("pi_git_pr", { scope: "update-branch" }, ctx)).details), /handoff/);
		assert.equal((await app.beforeSettle(ctx))?.continue, true);
		await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, ctx);
		if (!aborted) await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "publish" }, ctx);
		assert.equal(await app.beforeSettle(ctx), undefined);
		busy = false;
		await app.settle(ctx);
		assert.equal(reservations, 1);
		assert.match(app.statuses.at(-1)!, aborted ? /merge conflict/ : /base update required/);
		await assert.rejects(app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "publish" }, ctx), aborted
			? /run failed or was cancelled/ : /this session's run ended at settlement.*same scope/);
	} finally { await app.shutdown(ctx); }
});

for (const [entry, failed] of [["publication", false], ["publication", true], ["lifecycle", false]] as const)
test(`ended local ${entry} run gives ${failed ? "failure" : "fresh-entry"} guidance, not foreign ownership`, async () => {
	let run = 0;
	const app = harness({ load: async () => noPullRequest(1), useDefaultCommandHandler: true,
		canonicalWorktree: async () => "/repo", newRunId: () => `${String(++run).repeat(8)}-1111-4111-8111-111111111111`,
		createPullRequestCreator: () => ({ async prepare() {
			if (failed) throw new Error("uncertain action; inspect journal");
			return { kind: "prepared" };
		} }) as never,
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		if (entry === "lifecycle") await app.command().handler("", ctx as ExtensionCommandContext);
		else await app.callTool("pi_git_pr", { allowUpstream: true }, ctx);
		const action = () => app.callTool("pi_pr_create", { runId: "11111111-1111-4111-8111-111111111111", action: "prepare" }, ctx);
		if (failed) await assert.rejects(action(), /uncertain action/);
		else await action();
		await app.settle(ctx);
		await assert.rejects(action(), failed ? /run failed or was cancelled.*recovery journal/
			: entry === "lifecycle" ? /original instruction.*fresh pi_git_pr.*matching scope.*no new approval.*merge still needs the user's confirmation/
			: /run ended at settlement.*fresh pi_git_pr/);
		await assert.rejects(app.callTool("pi_pr_create", { runId: "33333333-1111-4111-8111-111111111111", action: "prepare" }, ctx), /foreign or stale.*owning session/);
		if (!failed) {
			await app.callTool("pi_git_pr", { allowUpstream: true }, ctx);
			await app.callTool("pi_pr_create", { runId: "22222222-1111-4111-8111-111111111111", action: "prepare" }, ctx);
			assert.equal(run, 2);
		}
	} finally { await app.shutdown(ctx); }
});

test("new launch clears a stale conflict but preserves unknown-outcome recovery", async () => {
	const pr = currentPullRequest({ conditions: { conflict: true } });
	let valid = true;
	let reserved = false;
	let signal: AbortSignal | undefined;
	const state = { phase: "ready" };
	const app = harness({ load: async () => pr, useDefaultCommandHandler: true,
		canonicalWorktree: async () => "/repo", newRunId: () => routeRunId,
		inspectBranchRecovery: async () => {
			if (reserved && !valid) throw new Error("Branch update outcome is unverified; recover manually; do not replay");
			return false;
		},
		createBranchUpdater(options) {
			reserved = true;
			signal = options.signal;
			return { state, async recoveryLaunchAction() { return "rebase"; },
				async rebase() { state.phase = "conflict-awaiting-user"; return { kind: "conflict", strategy: "merge", paths: ["file"] }; },
				async hasLiveConflict() { return valid; },
			} as never;
		},
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		await app.callTool("pi_git_pr", { scope: "update-branch" }, ctx);
		await app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "rebase" }, ctx);
		await app.settle(ctx);
		valid = false;
		await assert.rejects(app.callTool("pi_git_pr", { scope: "update-branch" }, ctx), /unverified.*do not replay/);
		assert.equal(signal?.aborted, true);
		await assert.rejects(app.callTool("pi_pr_update_branch", { runId: routeRunId, action: "continue", resolvedPaths: ["file"] }, ctx), /run failed or was cancelled/);
	} finally { await app.shutdown(ctx); }
});

test("agent PR entry checks base and upstream consent before reservation", async () => {
	for (const scenario of ["base", "link", "create"] as const) {
		let reserved = false;
		const app = harness({
			load: async () => scenario === "create" ? noPullRequest(1) : currentPullRequest({ provenance: scenario === "link" ? "inferred" : "configured" }),
			useDefaultCommandHandler: true,
			canonicalWorktree: async () => "/repo",
			createPullRequestCreator: () => { reserved = true; return {} as never; },
		});
		const ctx = app.context();
		try {
			await app.start(ctx);
			await assert.rejects(app.callTool("pi_git_pr", scenario === "base" ? { base: "release" } : {}, ctx),
				scenario === "base" ? /differs from current PR base main/ : /allowUpstream/);
			assert.equal(reserved, false);
			assert.equal(app.execCalls.length, 0, "no config or remote mutation");
			await assert.rejects(app.callTool("pi_git_pr", { allowUpstream: "yes" }, ctx), /Invalid PR publication/);
		} finally { await app.shutdown(ctx); }
	}
});

test("agent publication entry reports a discovery blocker, not a scope stop", async () => {
	const app = harness({ load: async () => ({ kind: "blocked", issue: { kind: "target-invalid" } }) as never, useDefaultCommandHandler: true,
		canonicalWorktree: async () => "/repo" });
	const ctx = app.context();
	try {
		await app.start(ctx);
		const details = (await app.callTool("pi_git_pr", {}, ctx)).details as { nextStep: string; blocker?: string; reason?: string };
		assert.equal(details.nextStep, "blocked");
		assert.ok(details.blocker);
		assert.doesNotMatch(details.reason ?? "", /authorization stops before/);
	} finally { await app.shutdown(ctx); }
});

for (const scenario of ["merge", "fix-ci", "update-branch", "sweep-recovery"] as const) test(`agent PR entry stops before ${scenario}`, async () => {
	const pr = currentPullRequest({ conditions: { ci: scenario === "fix-ci" ? "failure" : "success", conflict: scenario === "update-branch" } });
	if (scenario === "sweep-recovery") pr.local.worktree = "dirty";
	const app = harness({ load: async () => pr, useDefaultCommandHandler: true,
		inspectSweepRecovery: async () => scenario === "sweep-recovery",
		canonicalWorktree: async () => "/repo",
		createBranchUpdater: () => { throw new Error("must not reserve unauthorized work"); },
		createPullRequestCreator: () => { throw new Error("must not reserve unauthorized work"); },
		createWorkPublisher: () => { throw new Error("must not reserve unauthorized work"); },
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		const result = await app.callTool("pi_git_pr", { base: "main" }, ctx);
		// The model gets the stop reason, not only the screen.
		const { reason, ...rest } = result.details as { reason: string };
		assert.deepEqual(rest, { nextStep: "none", url: pr.url.href });
		assert.ok(reason.startsWith(`Create/update authorization stops before ${scenario === "sweep-recovery" ? "sweep" : scenario}: `), reason);
		assert.deepEqual(app.notifications.map(({ message }) => message), [reason], "one stop notice, no generic no-action warning");
		assert.equal(app.execCalls.length, 0);
	} finally { await app.shutdown(ctx); }
});

test("agent PR entry names the reason when no pull request exists and nothing can be published", async () => {
	const app = harness({ load: async () => noPullRequest(0), useDefaultCommandHandler: true, canonicalWorktree: async () => "/repo" });
	const ctx = app.context();
	try {
		await app.start(ctx);
		const details = (await app.callTool("pi_git_pr", {}, ctx)).details as { nextStep: string; reason: string };
		assert.equal(details.nextStep, "none");
		assert.match(details.reason, /^No pull request exists for this branch/);
	} finally { await app.shutdown(ctx); }
});

test("lifecycle scope repairs CI in a model-started run, then stops before the merge with the reason", async () => {
	let fixed = false;
	let confirmations = 0;
	const app = harness({
		async load() { return currentPullRequest({ conditions: { ci: fixed ? "success" : "failure" } }); },
		useDefaultCommandHandler: true, isIdle: () => false, newRunId: () => routeRunId,
		async canonicalWorktree() { return "/repo"; },
		createCiFixer: () => ({ async collect() { return { kind: "collected" }; }, async publish() { fixed = true; return { kind: "published" }; } }) as never,
	});
	const base = app.context();
	const ctx = { ...base, ui: { ...base.ui, async confirm() { confirmations += 1; return true; } } } as ExtensionContext;
	try {
		await app.start(ctx);
		assert.equal(((await app.callTool("pi_git_pr", { scope: "lifecycle" }, ctx)).details as { nextStep: string }).nextStep, "fix-ci");
		assert.equal((await app.beforeSettle(ctx))?.continue, true);
		await app.callTool("pi_pr_fix_ci", { runId: routeRunId, action: "publish" }, ctx);
		// No later tool result exists, so the stop reason enters the session for one last turn.
		const stopped = await app.beforeSettle(ctx) as { continue: boolean; entries: Array<{ customType: string; content: string }> };
		assert.equal(stopped.continue, true);
		assert.deepEqual(stopped.entries.map(({ customType }) => customType), ["pi-pr-stop"]);
		assert.match(stopped.entries[0]!.content, /stopped after fix-ci: PR #42 is merge-ready at head b{40}; the lifecycle scope merges only with agentMerge/);

		// That turn can start a fresh entry; on the ready PR it returns the same reason in the tool result.
		const ready = (await app.callTool("pi_git_pr", { scope: "lifecycle" }, ctx)).details as { nextStep: string; reason: string };
		assert.equal(ready.nextStep, "none");
		assert.match(ready.reason, /merge-ready at head b{40}.*needs the user's confirmation/);
		assert.equal(confirmations, 0);
		assert.equal(app.execCalls.length, 0);
	} finally { await app.shutdown(ctx); }
});

test("agent PR entry carries base constraint, rejects overlap, and expires an aborted non-UI handoff", async () => {
	let expectedBase: string | undefined;
	let preserveExistingMetadata: boolean | undefined;
	let busy = true;
	const app = harness({ load: async () => noPullRequest(1), useDefaultCommandHandler: true,
		isIdle: () => !busy, canonicalWorktree: async () => "/repo", newRunId: () => routeRunId,
		createPullRequestCreator(options) {
			expectedBase = options.expectedBase;
			preserveExistingMetadata = options.preserveExistingMetadata;
			return {} as never;
		},
	});
	const ctx = { ...app.context(), hasUI: false };
	try {
		await app.start(ctx);
		await app.callTool("pi_git_pr", { base: "release", allowUpstream: true }, ctx);
		assert.equal(expectedBase, "release");
		assert.equal(preserveExistingMetadata, true);
		await assert.rejects(app.callTool("pi_git_pr", {}, ctx), /still active/);
		assert.equal(await app.beforeSettle(ctx, "aborted"), undefined);
		busy = false;
		await app.settle(ctx);
		await assert.rejects(app.callTool("pi_pr_create", { runId: routeRunId, action: "prepare" }, ctx), /No PR workflow/);
	} finally { await app.shutdown(ctx); }
});

// Issue 681: another extension (a goal) can continue past the boundary, so agent_settled never fires.
test("a create run that stops without a continuation settles at the boundary and frees the next entry", async () => {
	const ids = [routeRunId, "22222222-2222-4222-8222-222222222222"];
	const calls: string[] = [];
	const app = harness({ load: async () => noPullRequest(1), useDefaultCommandHandler: true,
		isIdle: () => false, canonicalWorktree: async () => "/repo", newRunId: () => ids.shift()!,
		createPullRequestCreator: () => ({
			state: { phase: "unprepared" },
			async prepare() { calls.push("prepare"); return { kind: "prepared" }; },
			async inspect() { calls.push("inspect"); return { paths: [], head: "b".repeat(40) }; },
		}) as never,
	});
	const ctx = app.context();
	try {
		await app.start(ctx);
		const entry = async () => ((await app.callTool("pi_git_pr", { allowUpstream: true }, ctx)).details as { nextStep: string }).nextStep;
		await app.turn(ctx);
		assert.equal(await entry(), "create");
		assert.equal((await app.beforeSettle(ctx))?.continue, true);
		assert.equal(await app.beforeSettle(ctx), undefined, "a boundary without a model turn keeps the handed-off run");
		await app.turn(ctx);
		await app.callTool("pi_pr_create", { runId: routeRunId, action: "prepare" }, ctx);
		await app.callTool("pi_pr_create", { runId: routeRunId, action: "inspect" }, ctx);
		assert.equal(await app.beforeSettle(ctx), undefined);
		await app.turn(ctx);
		await assert.rejects(app.callTool("pi_pr_create", { runId: routeRunId, action: "inspect" }, ctx), /ended at settlement/);
		assert.equal(await entry(), "create");
		assert.deepEqual(calls, ["prepare", "inspect"]);
	} finally { await app.shutdown(ctx); }
});

function workspace(t: TestContext) {
	const parent = realpathSync(mkdtempSync(join(tmpdir(), "pi-pr-workspace-")));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(parent, "agent");
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(parent, { recursive: true, force: true });
	});
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
	const a = join(parent, "repo a"), b = join(parent, "repo-b"), linked = join(parent, "linked");
	for (const root of [a, b]) {
		mkdirSync(root);
		git(root, "init", "-b", "main");
		git(root, "config", "user.name", "Workspace Test");
		git(root, "config", "user.email", "test@example.invalid");
		git(root, "config", "commit.gpgsign", "false");
		writeFileSync(join(root, "file.txt"), "base\n");
		git(root, "add", "file.txt"); git(root, "commit", "-m", "initial");
		mkdirSync(join(root, "subdir"));
	}
	git(a, "worktree", "add", "-b", "linked", linked);
	const alias = join(parent, "alias");
	symlinkSync(a, alias);
	return { parent, a, b, linked, alias, git };
}

test("workspace selection is explicit and commit inspections and conflict blocks cannot cross worktrees", async (t) => {
	const { parent, a, b, linked, alias, git } = workspace(t);
	const app = harness({ load: async () => ({ kind: "inactive" }), canonicalWorktree });
	const ctx = { ...app.context(), cwd: parent, hasUI: false };
	try {
		for (const projectPath of [undefined, "", " ", "missing", "repo-b/file.txt", "bad\0path"]) {
			await assert.rejects(app.callTool("pi_git_commit", { action: "inspect", target: "main", ...(projectPath === undefined ? {} : { projectPath }) }, ctx), /projectPath|worktree|project directory/);
		}
		writeFileSync(join(a, "file.txt"), "owned\n");
		writeFileSync(join(b, "file.txt"), "unrelated\n"); git(b, "add", "file.txt");
		const untouched = git(b, "diff", "--cached");
		const inspect = (projectPath?: string, context = ctx) => app.callTool("pi_git_commit", { action: "inspect", target: "main", ...(projectPath ? { projectPath } : {}) }, context);
		const first = (await inspect("alias/subdir")).details as { inspectionId: string };
		const second = (await inspect("repo-b")).details as { inspectionId: string };
		const commit = { action: "commit", inspectionId: first.inspectionId, ownedPaths: ["file.txt"], message: "fix: selected work" };
		await assert.rejects(app.callTool("pi_git_commit", { ...commit, projectPath: "repo-b" }, ctx), /inspection is absent, stale, or consumed/);
		await assert.rejects(app.callTool("pi_git_commit", { ...commit, projectPath: "linked" }, ctx), /inspection is absent, stale, or consumed/);
		assert.notEqual(first.inspectionId, second.inspectionId);
		await app.callTool("pi_git_commit", { ...commit, projectPath: a }, ctx);
		assert.equal(git(a, "log", "-1", "--format=%s"), "fix: selected work");
		assert.equal(git(b, "diff", "--cached"), untouched);
		await inspect(undefined, { ...ctx, cwd: join(a, "subdir") }); // Existing cwd selection still works.
		await inspect(linked);

		// Identical conflict bytes must not make another repository's block address valid.
		for (const root of [a, b]) {
			git(root, "reset", "--hard", "HEAD");
			git(root, "switch", "-c", "topic");
			writeFileSync(join(root, "file.txt"), "theirs\n"); git(root, "commit", "-am", "topic");
			git(root, "switch", "main");
			writeFileSync(join(root, "file.txt"), "ours\n"); git(root, "commit", "-am", "main");
			assert.throws(() => git(root, "merge", "topic"));
		}
		const listed = (await app.callTool("git_conflict", { action: "list", projectPath: "alias" }, ctx)).details as { files: Array<{ blocks: Array<{ block: number; id: string }> }> };
		const { block, id } = listed.files[0]!.blocks[0]!;
		const resolution = { block, id, side: "@ours" };
		const before = readFileSync(join(b, "file.txt"), "utf8");
		assert.equal(readFileSync(join(a, "file.txt"), "utf8"), before);
		await app.callTool("git_conflict", { action: "show", path: "file.txt", block: 1, projectPath: a }, ctx);
		await assert.rejects(app.callTool("git_conflict", { action: "resolve", path: "file.txt", resolutions: [resolution], projectPath: "repo-b" }, ctx), /changed.*nothing was written/);
		assert.equal(readFileSync(join(b, "file.txt"), "utf8"), before);
		await app.callTool("git_conflict", { action: "resolve", path: "file.txt", resolutions: [resolution], projectPath: alias }, ctx);
		assert.equal(readFileSync(join(a, "file.txt"), "utf8"), "ours\n");
		assert.equal(git(a, "diff", "--name-only", "--diff-filter=U"), "file.txt");
	} finally { await app.shutdown(ctx); }
});

test("/pr selects a sibling and pins handoffs, continuation, and live conflicts after an alias changes", async (t) => {
	const { parent, a, b, alias } = workspace(t);
	let published = false;
	let live = false;
	const roots: string[] = [];
	const state = { phase: "ready" };
	const app = harness({ canonicalWorktree, useDefaultCommandHandler: true, newRunId: () => routeRunId,
		load: async (_pi, ctx) => {
			if (ctx.cwd === parent) return { kind: "inactive" };
			assert.equal(ctx.cwd, a);
			return published ? currentPullRequest({ conditions: { conflict: true } }) : noPullRequest(1);
		},
		createPullRequestCreator(options) {
			roots.push(options.cwd);
			return { async publish() { published = true; return { kind: "published" }; } } as never;
		},
		createBranchUpdater(options) {
			roots.push(options.cwd);
			return { state, async recoveryLaunchAction() { return "rebase"; },
				async rebase() { live = true; state.phase = "conflict-awaiting-user"; return { kind: "conflict" }; },
				async hasLiveConflict() { return live; },
				async continue() { return { kind: "conflict" }; },
			} as never;
		},
	});
	const ctx = { ...app.context(), cwd: parent };
	try {
		await app.start(ctx);
		await assert.rejects(app.command().handler("", ctx as ExtensionCommandContext), /Set projectPath/);
		await app.command().handler("alias/subdir", ctx as ExtensionCommandContext);
		assert.match(app.messages[0]!, new RegExp(`projectPath=${JSON.stringify(a)}`));
		await assert.rejects(app.callTool("pi_pr_create", { action: "prepare", runId: routeRunId }, ctx), /Set projectPath/);
		unlinkSync(alias); symlinkSync(b, alias);
		await assert.rejects(app.callTool("pi_pr_create", { action: "publish", runId: routeRunId, title: "fix", body: "", projectPath: "alias" }, ctx), /worktree is wrong or stale/);
		await app.callTool("pi_pr_create", { action: "publish", runId: routeRunId, title: "fix", body: "", projectPath: a }, ctx);
		await app.beforeSettle(ctx);
		assert.deepEqual(roots, [a, a], "continuation must use the pinned root, not session cwd or the changed alias");
		await app.callTool("pi_pr_update_branch", { action: "rebase", runId: routeRunId, projectPath: "repo a/subdir" }, ctx);
		await app.settle(ctx);
		await assert.rejects(app.callTool("git_conflict", { action: "list", projectPath: b }, ctx), /differs from the active PR workflow/);
		await assert.rejects(app.command().handler("repo-b", ctx as ExtensionCommandContext), /conflict run.*still active/);
		await app.callTool("pi_pr_update_branch", { action: "continue", runId: routeRunId, resolvedPaths: ["file.txt"], projectPath: a }, ctx);
	} finally { await app.shutdown(ctx); }
});

test("named status and merge select relative to session cwd and keep the canonical root through confirmation", async (t) => {
	const { parent, a, b, alias } = workspace(t);
	const current = currentPullRequest();
	const reads: string[] = [];
	const app = harness({ canonicalWorktree, load: async () => ({ kind: "inactive" }),
		loadNamedPullRequest: async (_pi, ctx) => {
			reads.push(ctx.cwd);
			return { ...current, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null,
				checks: [], unresolvedThreads: { blocking: 0, other: 0 } } as NamedPullRequest;
		},
		exec(command, args, options) {
			assert.equal(command, "gh"); assert.equal(options?.cwd, a);
			assert.ok(args.includes(`expectedHeadOid=${current.head.oid}`));
			return execResult(JSON.stringify({ data: { mergePullRequest: { pullRequest: { id: current.id, state: "MERGED" } } } }));
		},
	});
	const base = app.context();
	const ctx = { ...base, cwd: parent, ui: { ...base.ui, async confirm() { unlinkSync(alias); symlinkSync(b, alias); return true; } } } as ExtensionContext;
	try {
		await assert.rejects(app.callTool("pi_pr_status", { number: 42 }, ctx), /Set projectPath/);
		await assert.rejects(app.callTool("pi_pr_merge", { number: 42, headOid: current.head.oid, projectPath: "missing" }, ctx), /Set projectPath/);
		assert.deepEqual(reads, []);
		const status = (await app.callTool("pi_pr_status", { number: 42, projectPath: "alias/subdir" }, ctx)).details as { projectPath: string };
		assert.equal(status.projectPath, a);
		await app.callTool("pi_pr_merge", { number: 42, headOid: current.head.oid, projectPath: "alias" }, ctx);
		assert.deepEqual(reads, [a, a, a]);
		assert.equal(app.execCalls.length, 1);
		await app.callTool("pi_pr_status", { number: 42, projectPath: "repo-b" }, ctx);
		assert.equal(reads.at(-1), b);
	} finally { await app.shutdown(ctx); }
});

test("native source Git tools commit and publish in a controlled temporary repository", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-pr-source-tools-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(dir, { recursive: true, force: true });
	});
	const root = join(dir, "worktree");
	const bare = join(dir, "remote.git");
	execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });
	execFileSync("git", ["init", "--initial-branch=main", root], { stdio: "ignore" });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("config", "user.name", "Source Tool Test"); git("config", "user.email", "test@example.invalid");
	writeFileSync(join(root, "file.txt"), "base\n");
	git("add", "file.txt"); git("commit", "-qm", "initial"); git("switch", "-c", "feature/pr");
	const initial = git("rev-parse", "HEAD");
	git("push", bare, `${initial}:refs/heads/feature/pr`);
	git("remote", "add", "origin", "git@github.com:acme/project.git");
	let pushes = 0;
	const exec: BoundedExec = async (command, args, options) => {
		if (command === "gh" && args[0] === "repo") return execResult(JSON.stringify({ nameWithOwner: "acme/project", url: "https://github.com/acme/project" }));
		assert.equal(command, "git", "unexpected GitHub mutation or command");
		if (["push", "ls-remote"].includes(args[0]!) && args.includes("git@github.com:acme/project.git")) {
			if (args[0] === "push") {
				pushes++;
				assert.ok(args.includes(`--force-with-lease=refs/heads/feature/pr:${initial}`));
				assert.ok(args.includes(`${git("rev-parse", "HEAD")}:refs/heads/feature/pr`));
			}
			args = args.map((value) => value === "git@github.com:acme/project.git" ? bare : value);
		}
		return await spawnBounded(command, args, options);
	};
	const app = harness({ useDefaultCommandHandler: true, isIdle: () => false, newRunId: () => routeRunId,
		load: async () => {
			const pr = currentPullRequest({ conditions: { ci: "success" } });
			const remoteHead = git("ls-remote", bare, "refs/heads/feature/pr").split("\t")[0]!;
			pr.base.oid = initial; pr.head.oid = remoteHead; pr.target.remoteOid = remoteHead;
			pr.local = { worktree: git("status", "--porcelain") ? "dirty" : "clean", head: git("rev-parse", "HEAD") === remoteHead ? "equal" : "ahead" };
			return pr;
		},
		createWorkPublisher: (options) => new PullRequestWorkPublisher({ ...options, exec, agentDir: join(dir, "agent") }),
	});
	const ctx = { ...app.context(), cwd: dir, hasUI: false };
	try {
		await app.start(ctx);
		writeFileSync(join(root, "file.txt"), "local commit\n");
		const inspected = (await app.callTool("pi_git_commit", { projectPath: root, action: "inspect", target: "main" }, ctx)).details as { inspectionId: string };
		await app.callTool("pi_git_commit", { projectPath: root, action: "commit", inspectionId: inspected.inspectionId, ownedPaths: ["file.txt"], message: "fix: local work" }, ctx);
		assert.equal(pushes, 0, "standalone commit never publishes");
		await assert.rejects(app.callTool("pi_git_pr", { projectPath: root, base: "release" }, ctx), /differs from current PR base/);
		writeFileSync(join(root, "file.txt"), "published work\n");
		const launched = await app.callTool("pi_git_pr", { projectPath: root, base: "main" }, ctx);
		assert.match(String((launched.details as { handoff: string }).handoff), /End this turn/);
		const handoff = (await app.beforeSettle(ctx))?.entries?.[0];
		assert.ok(handoff && "content" in handoff);
		assert.match(String(handoff.content), /pi-pr-publish-work/);
		await assert.rejects(app.callTool("pi_git_commit", { projectPath: root, action: "inspect", target: "main" }, ctx), /active PR route/);
		await app.callTool("pi_pr_publish_work", { projectPath: root, runId: routeRunId, action: "inspect" }, ctx);
		await app.callTool("pi_pr_publish_work", { projectPath: root, runId: routeRunId, action: "commit", ownedPaths: ["file.txt"], message: "fix: publish work" }, ctx);
		await app.callTool("pi_pr_publish_work", { projectPath: root, runId: routeRunId, action: "validate", checks: [] }, ctx);
		await app.callTool("pi_pr_publish_work", { projectPath: root, runId: routeRunId, action: "publish" }, ctx);
		assert.equal(pushes, 1);
		assert.equal(git("ls-remote", bare, "refs/heads/feature/pr").split("\t")[0], git("rev-parse", "HEAD"));
		assert.equal(await app.beforeSettle(ctx), undefined, "merge-ready PR is not merged by create/update authorization");
		assert.ok(app.notifications.some(({ message }) => /authorization stops before merge/.test(message)));
	} finally { await app.shutdown(ctx); }
});
