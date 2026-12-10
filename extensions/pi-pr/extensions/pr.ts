import { randomUUID } from "node:crypto";
import { GitCommitter } from "./git-commit.ts";
import { GitConflicts } from "./git-conflict.ts";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	isBashToolResult,
	stripFrontmatter,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { type ConfigLoad, registerConfigReporting } from "@henryqw/pi-config-store";
import { createHerdrClient } from "@henryqw/pi-mux";
import { createRexClient, currentRexBlock, inspectRexBlock, inspectRexSession, renameRexSession, resolveMultiplexer } from "@henryqw/pi-mux";
import { spawnBounded, type Exec } from "@henryqw/pi-process";
import { Type, type Static, type TObject, type TSchema, type TUnion } from "typebox";
import { Check, Errors } from "typebox/value";
import { PullRequestCiFixer, StaleCiCollect, type PullRequestCiFixOptions } from "./pr-ci.ts";
import { PullRequestCommentSweep, StaleSweepStart, type PullRequestCommentSweepOptions } from "./pr-comment-sweep.ts";
import { needsFeedbackAttention } from "./pr-feedback-attention.ts";
import {
	createPrCommandHandler,
	isSameConfirmedMerge,
	REFRESH_ATTEMPTS,
	REFRESH_DELAY_MS,
	WORKFLOW_ROUTES,
	type PrCommandDependencies,
	type PrCommandInvocation,
	type PublicationRequest,
	type WorkflowPromptIdentity,
} from "./pr-command.ts";
import { PullRequestCreator, type CreatePullRequestOptions } from "./pr-create.ts";
import { mergeGitHubPullRequest } from "./pr-merge.ts";
import { PullRequestWorkPublisher } from "./pr-publish-work.ts";
import { applyRulesetBypass, deriveNamedPullRequestVerdict, isRulesetBypassCandidate, type NamedPullRequestVerdict } from "./pr-routing.ts";
import { createPrPolicyStore, DEFAULT_PR_POLICY, PrRun, type PrPolicy } from "./pr-run.ts";
import {
	GitHubHostKeyError,
	GitHubRateLimitError,
	GitHubRepositoryLookupError,
	loadCurrentPullRequest,
	loadNamedPullRequest,
	linkInferredPullRequest,
	readRulesetBypass,
	type NamedPullRequest,
	parsePullRequestObservation,
	pullRequestObservation,
	cloneCurrentPullRequest,
	type CurrentPullRequest,
	samePullRequestObservation,
	type PullRequestObservation,
} from "./pr-github.ts";
import { canonicalWorktree, extensionExecApi, isRecord, UndeclaredConflictEdits } from "./pr-execution.ts";
import {
	discoveryIssueDetails,
	formatPrFooter,
	formatPrWidget,
	projectPrDisplay,
	unavailablePrDisplay,
	type PrDisplay,
} from "./pr-ui.ts";
import { inspectVerifiedRebaseRecovery, PullRequestBranchUpdater, type UpdateBranchOptions } from "./pr-update-branch.ts";

const MAX_STALE_REDISCOVERIES = 2;
const STALE_PR_REFRESH_MS = 2 * 60_000;
const POLL_MIN_MS = 30_000;
const POLL_MAX_MS = 5 * 60_000;
const TRANSIENT_FOOTERS = new Set(["CI running", "Codex review pending", "mergeability pending"]);
const ROUTING_SPINNER_INTERVAL_MS = 80;
const ROUTING_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ROUTING_WIDGET_TEXT = "Checking pull request…";
const HERDR_TIMEOUT_MS = 10_000;
const MAX_STATUS_WAIT_MINUTES = 60;
export const discoveryExec: Exec = (command, args, options) => command === "git" && ["fetch", "ls-remote"].includes(args[0] ?? "")
	? spawnBounded("env", ["SSH_ASKPASS_REQUIRE=never", "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=", command, ...args], options)
	: spawnBounded(command, args, options);
const UI_KEY = "pi-pr";
const OBSERVATION_ENTRY = "pi-pr-observation";
const GH_PR_CREATE = /(?:^|[;&|]\s*|\n\s*)gh\s+pr\s+create(?=\s|$|[;&|])/;
const GIT_COMMIT = /(?:^|[;&|]\s*|\n\s*)git\s+commit(?=\s|$|[;&|])/;
const GIT_PUSH = /(?:^|[;&|]\s*|\n\s*)git\s+push(?=\s|$|[;&|])/;
const DELEGATED_TOOLS = new Set(["delegate_task"]);
const CLOSED = { additionalProperties: false } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const ProjectPath = Type.Optional(Type.String({ minLength: 1, description: "Path to a Git worktree or any directory inside it. Relative paths use the session directory. Defaults to the session directory; does not search child repositories." }));
const RouteRunId = Type.String({ minLength: 36, maxLength: 36, pattern: UUID.source });
const ResolvedPaths = Type.Array(Type.String({ minLength: 1, maxLength: 4_096 }), { minItems: 1, maxItems: 128 });
const OwnedPaths = Type.Array(Type.String({ minLength: 1, maxLength: 4_096 }), { maxItems: 128 });
const SweepGuard = Type.Object({
	epoch: Type.Integer({ minimum: 1 }),
	runId: Type.String({ minLength: 1, maxLength: 128 }),
	generation: Type.Integer({ minimum: 1 }),
	fingerprint: Type.String({ minLength: 64, maxLength: 64 }),
}, CLOSED);
const SweepLedgerEntry = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 1_024 }),
	kind: Type.Union([
		Type.Literal("conversation_comment"), Type.Literal("review"), Type.Literal("thread"), Type.Literal("thread_comment"),
	]),
	disposition: Type.Union([Type.Literal("addressed"), Type.Literal("non-actionable"), Type.Literal("blocked")]),
	note: Type.String({ maxLength: 2_048 }),
	commit: Type.Optional(Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" })),
}, CLOSED);
const SweepLedger = Type.Array(SweepLedgerEntry, { maxItems: 1_000 });
const SweepChecks = Type.Array(Type.Object({
	command: Type.String({ minLength: 1, maxLength: 1_024 }),
	args: Type.Array(Type.String({ maxLength: 4_096 }), { maxItems: 256 }),
}, CLOSED), { maxItems: 32 });

// Strict OpenAI-compatible endpoints reject a parameters root without type "object", and Claude Code
// drops tools whose root is a union. Register a flat object root derived from the per-action variants
// and enforce the exact variant at execution (also after any before_tool argument replacement).
function flatRoot(actions: TUnion<TObject[]>): TObject {
	const properties = new Map<string, TSchema[]>();
	const requiredCount = new Map<string, number>();
	for (const variant of actions.anyOf) {
		for (const [key, schema] of Object.entries(variant.properties)) {
			const seen = properties.get(key) ?? [];
			if (!seen.some((candidate) => JSON.stringify(candidate) === JSON.stringify(schema))) seen.push(schema);
			properties.set(key, seen);
			if (variant.required?.includes(key)) requiredCount.set(key, (requiredCount.get(key) ?? 0) + 1);
		}
	}
	return Type.Object({ projectPath: ProjectPath, ...Object.fromEntries([...properties].map(([key, schemas]) => {
		const schema = schemas.length === 1 ? schemas[0]! : Type.Union(schemas);
		return [key, requiredCount.get(key) === actions.anyOf.length ? schema : Type.Optional(schema)];
	})) }, CLOSED);
}

function checkedAction<T extends TUnion<TObject[]>>(actions: T, args: unknown): Static<T> & { projectPath?: string } {
	if (!isRecord(args)) throw new Error("Tool arguments must be an object");
	const { projectPath, ...action } = args;
	if (projectPath !== undefined && !Check(ProjectPath, projectPath)) throw new Error("Invalid projectPath");
	if (Check(actions, action)) return args as Static<T> & { projectPath?: string };
	const issue = [...Errors(actions, action)][0];
	throw new Error(`Tool arguments do not match one action${issue ? `: ${issue.message}` : ""}`);
}

const CommitActions = Type.Union([
	Type.Object({ action: Type.Literal("inspect"), target: Type.String({ minLength: 1, maxLength: 1_024 }) }, CLOSED),
	Type.Object({ action: Type.Literal("commit"), inspectionId: RouteRunId, ownedPaths: OwnedPaths, message: Type.String({ minLength: 1, maxLength: 16_384 }) }, CLOSED),
]);
const UpdateBranchActions = Type.Union([
	Type.Object({ runId: RouteRunId, action: Type.Literal("rebase") }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("continue"), resolvedPaths: ResolvedPaths }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("publish") }, CLOSED),
]);
const CreateActions = Type.Union([
	Type.Object({ runId: RouteRunId, action: Type.Literal("prepare") }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("inspect") }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("commit"), ownedPaths: OwnedPaths, message: Type.String({ minLength: 1, maxLength: 256 }) }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("verify") }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("push") }, CLOSED),
	Type.Object({
		runId: RouteRunId,
		action: Type.Literal("publish"),
		title: Type.String({ minLength: 1, maxLength: 256 }),
		body: Type.String({ maxLength: 65_536 }),
	}, CLOSED),
]);
const SweepActions = Type.Union([
	Type.Object({ runId: RouteRunId, action: Type.Literal("start") }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("resume") }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("show"), guard: SweepGuard, id: Type.String({ minLength: 1, maxLength: 1_024 }) }, CLOSED),
	Type.Object({
		runId: RouteRunId,
		action: Type.Literal("record"),
		guard: SweepGuard,
		ledger: SweepLedger,
		ownedPaths: Type.Optional(OwnedPaths),
	}, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("commit"), guard: SweepGuard, message: Type.String({ minLength: 1, maxLength: 256 }) }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("adopt"), guard: SweepGuard, head: Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" }), outsidePaths: OwnedPaths }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("validate"), guard: SweepGuard, checks: SweepChecks }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("publish"), guard: SweepGuard }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("refresh"), guard: SweepGuard }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("resolve"), guard: SweepGuard }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("finalize"), guard: SweepGuard, checks: SweepChecks }, CLOSED),
]);
const WorkActions = Type.Union([
	Type.Object({ runId: RouteRunId, action: Type.Literal("inspect") }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("commit"), ownedPaths: OwnedPaths, message: Type.String({ minLength: 1, maxLength: 256 }) }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("validate"), checks: SweepChecks }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("publish") }, CLOSED),
]);
const PublicationParameters = Type.Object({
	projectPath: ProjectPath,
	scope: Type.Optional(Type.Union([Type.Literal("publication"), Type.Literal("update-branch"), Type.Literal("lifecycle")])),
	base: Type.Optional(Type.String({ minLength: 1, maxLength: 1_024, pattern: "^[^\\s\\x00]+$" })),
	allowUpstream: Type.Optional(Type.Boolean()),
}, CLOSED);
const NamedStatusParameters = Type.Object({
	projectPath: ProjectPath,
	number: Type.Integer({ minimum: 1 }),
	waitMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_STATUS_WAIT_MINUTES, description: "Keep reading while the verdict is wait, for at most this many minutes" })),
}, CLOSED);
const NamedMergeParameters = Type.Object({
	projectPath: ProjectPath,
	number: Type.Integer({ minimum: 1 }),
	headOid: Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" }),
}, CLOSED);
const FixCiActions = Type.Union([
	Type.Object({ runId: RouteRunId, action: Type.Literal("collect") }, CLOSED),
	Type.Object({ runId: RouteRunId, action: Type.Literal("publish") }, CLOSED),
]);

const ConflictPath = Type.String({ minLength: 1, maxLength: 4_096 });
const ConflictBlock = Type.Integer({ minimum: 1 });
const ConflictActions = Type.Union([
	Type.Object({ action: Type.Literal("list"), path: Type.Optional(ConflictPath) }, CLOSED),
	Type.Object({ action: Type.Literal("show"), path: ConflictPath, block: ConflictBlock }, CLOSED),
	Type.Object({ action: Type.Literal("resolve"), path: ConflictPath, resolutions: Type.Array(Type.Object({
		block: ConflictBlock,
		id: Type.String({ pattern: "^[0-9a-f]{12}$" }),
		side: Type.Union([Type.Literal("@ours"), Type.Literal("@theirs"), Type.Literal("@both"), Type.Literal("@base")]),
	}, CLOSED), { minItems: 1, maxItems: 256 }) }, CLOSED),
]);

type UpdateBranchWorkflow = Pick<PullRequestBranchUpdater, "state" | "hasLiveConflict" | "recoveryLaunchAction" | "rebase" | "continue" | "publish">;
type CreateWorkflow = Pick<PullRequestCreator, "state" | "prepare" | "inspect" | "commit" | "verify" | "push" | "publish">;
type SweepWorkflow = Pick<PullRequestCommentSweep, "recoveryLaunchAction" | "start" | "resume" | "show" | "record" | "adopt" | "validate" | "commit" | "publish" | "refresh" | "resolve" | "finalize">;
type FixCiWorkflow = Pick<PullRequestCiFixer, "collect" | "publish">;

type WorkflowContextBase = {
	runId: string;
	sessionGeneration: number;
	worktree: string;
	controller: AbortController;
	usedSinceSettlement: boolean;
	queuedPrompt?: WorkflowPromptIdentity;
	failed: boolean;
	completed: boolean;
	staleRediscoveries: number;
	run: PrRun;
	entryHead: string | null;
	publication?: PublicationRequest;
};
type WorkflowContext =
	| (WorkflowContextBase & { route: "update-branch"; workflow: UpdateBranchWorkflow; authority: CurrentPullRequest; replan?: string })
	| (WorkflowContextBase & { route: "create"; workflow: CreateWorkflow })
	| (WorkflowContextBase & { route: "publish-work"; workflow: PullRequestWorkPublisher; authority: CurrentPullRequest; replan?: string })
	| (WorkflowContextBase & { route: "sweep"; workflow: SweepWorkflow; authority: CurrentPullRequest; replan?: string })
	| (WorkflowContextBase & { route: "fix-ci"; workflow: FixCiWorkflow; authority: CurrentPullRequest; replan?: string });
// What a settlement ended: a workflow invocation, a used helper, and whether either was a create run.
type WorkflowSettlement = { workflow: boolean; helper: boolean; create: boolean };
const mergeSettlements = (left: WorkflowSettlement | undefined, right: WorkflowSettlement): WorkflowSettlement => ({
	workflow: right.workflow || (left?.workflow ?? false),
	helper: right.helper || (left?.helper ?? false),
	create: right.create || (left?.create ?? false),
});

type PullRequestExtensionDependencies = {
	loadCurrentPullRequest?: typeof loadCurrentPullRequest;
	createPrCommandHandler?: typeof createPrCommandHandler;
	needsFeedbackAttention?: typeof needsFeedbackAttention;
	inspectSweepRecovery?: NonNullable<PrCommandDependencies["inspectSweepRecovery"]>;
	inspectBranchRecovery?: NonNullable<PrCommandDependencies["inspectBranchRecovery"]>;
	createBranchUpdater?: (options: UpdateBranchOptions) => UpdateBranchWorkflow;
	createPullRequestCreator?: (options: CreatePullRequestOptions) => CreateWorkflow;
	createCommentSweep?: (options: PullRequestCommentSweepOptions) => SweepWorkflow;
	createCiFixer?: (options: PullRequestCiFixOptions) => FixCiWorkflow;
	createWorkPublisher?: (options: ConstructorParameters<typeof PullRequestWorkPublisher>[0]) => PullRequestWorkPublisher;
	syncLocalHead?: PrCommandDependencies["syncLocalHead"];
	loadPrPolicy?: () => ConfigLoad<PrPolicy>;
	loadNamedPullRequest?: typeof loadNamedPullRequest;
	readRulesetBypass?: typeof readRulesetBypass;
	/** Test override for the named PR mergeability re-read delay. */
	refreshDelayMs?: number;
	/** Test override for the named PR status wait sleep; the budget still follows `waitMinutes`. */
	statusPollMs?: number;
	canonicalWorktree?: (cwd: string, signal?: AbortSignal) => Promise<string>;
	newRunId?: () => string;
	now?: () => number;
};

function toolResult(value: unknown) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(value) }],
		details: value,
	};
}

function namedStatus(pullRequest: NamedPullRequest, verdict: NamedPullRequestVerdict) {
	return {
		...verdict,
		number: pullRequest.number,
		url: pullRequest.url.href,
		lifecycle: pullRequest.lifecycle,
		baseRef: pullRequest.base.ref,
		headOid: pullRequest.head.oid,
		mergeable: pullRequest.mergeable,
		mergeStateStatus: pullRequest.mergeStateStatus,
		reviewDecision: pullRequest.reviewDecision,
		failingChecks: pullRequest.checks.filter(({ outcome }) => outcome === "failure").map(({ name }) => name),
		pendingChecks: pullRequest.checks.filter(({ outcome }) => outcome === "running").map(({ name }) => name),
		codex: pullRequest.conditions.codex?.status ?? "disabled",
		unresolvedThreads: pullRequest.unresolvedThreads,
	};
}

function parseWorkspaceLabel(response: Record<string, unknown>, workspaceId: string): string {
	const result = response.result;
	const workspace = isRecord(result) && isRecord(result.workspace) ? result.workspace : undefined;
	if (!workspace || workspace.workspace_id !== workspaceId) {
		throw new Error("workspace get returned a different workspace_id");
	}
	const label = workspace.label;
	if (typeof label !== "string" || !label.trim()) {
		throw new Error("workspace get returned an empty label");
	}
	return label;
}

/** The label with one `#<number> • ` prefix and no older PR labels, or undefined when it is already that. */
function pullRequestLabel(label: string, pullRequestNumber: number): string | undefined {
	const name = label
		.replace(/^(?:#[1-9][0-9]* • )+/, "")
		.replace(/(?: · PR #[1-9][0-9]*)+$/, "");
	if (!name.trim()) throw new Error("workspace label has no name after removing PR labels");
	const normalized = `#${pullRequestNumber} • ${name}`;
	return normalized === label ? undefined : normalized;
}

function latestObservation(ctx: ExtensionContext): PullRequestObservation | undefined {
	for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
		if (entry.type !== "custom" || entry.customType !== OBSERVATION_ENTRY) continue;
		const observation = parsePullRequestObservation(entry.data);
		if (observation !== null) return observation;
	}
}

export default function pullRequestExtension(
	pi: ExtensionAPI,
	dependencies: PullRequestExtensionDependencies = {},
): void {
	const policyStore = createPrPolicyStore();
	const policyReporter = registerConfigReporting(pi, [policyStore]);
	const herdr = createHerdrClient(pi.exec.bind(pi));
	const rex = createRexClient(pi.exec.bind(pi));
	const renameHerdrWorkspace = async (
		cwd: string,
		signal: AbortSignal,
		workspaceId: string,
		pullRequestNumber: number,
	): Promise<void> => {
		signal.throwIfAborted();
		const current = await herdr.json(["workspace", "get", workspaceId], {
			cwd,
			signal,
			timeout: HERDR_TIMEOUT_MS,
		});
		signal.throwIfAborted();
		const normalized = pullRequestLabel(parseWorkspaceLabel(current, workspaceId), pullRequestNumber);
		if (normalized === undefined) return;

		signal.throwIfAborted();
		await herdr.run(["workspace", "rename", workspaceId, normalized], {
			cwd,
			signal,
			timeout: HERDR_TIMEOUT_MS,
		});
		signal.throwIfAborted();
	};
	/** Rex mode: the session holding this pane takes the place of the Herdr workspace. */
	const renameRexSessionForPullRequest = async (
		cwd: string,
		signal: AbortSignal,
		block: string,
		pullRequestNumber: number,
	): Promise<void> => {
		const options = { cwd, signal, timeout: HERDR_TIMEOUT_MS };
		signal.throwIfAborted();
		const { sessionId } = await inspectRexBlock(rex, block, options);
		signal.throwIfAborted();
		const session = await inspectRexSession(rex, sessionId, options);
		if (!session.label.trim()) throw new Error("session inspect returned an empty label");
		const normalized = pullRequestLabel(session.label, pullRequestNumber);
		if (normalized === undefined) return;
		signal.throwIfAborted();
		await renameRexSession(rex, sessionId, normalized, options);
		signal.throwIfAborted();
	};

	const safeDiscoveryApi = (api: Pick<ExtensionAPI, "exec">, cwd: string, signal?: AbortSignal): Pick<ExtensionAPI, "exec"> => {
		const detached = extensionExecApi(discoveryExec, cwd, signal);
		return { exec: (command, args, options) =>
			command === "git" && ["fetch", "ls-remote"].includes(args[0] ?? "")
				? detached.exec(command, args, options) : api.exec(command, args, options),
		};
	};
	const discover: typeof loadCurrentPullRequest = dependencies.loadCurrentPullRequest ??
		((api, loadContext, inspectedLocal, observed) => loadCurrentPullRequest(
			safeDiscoveryApi(api, loadContext.cwd, loadContext.signal), loadContext, inspectedLocal, observed,
		));
	const createCommandHandler = dependencies.createPrCommandHandler ?? createPrCommandHandler;
	const createBranchUpdater = dependencies.createBranchUpdater ?? ((options) => new PullRequestBranchUpdater(options));
	const createPullRequestCreator = dependencies.createPullRequestCreator ?? ((options) => new PullRequestCreator(options));
	const createCommentSweep = dependencies.createCommentSweep ?? ((options) => new PullRequestCommentSweep(options));
	const createCiFixer = dependencies.createCiFixer ?? ((options) => new PullRequestCiFixer(options));
	const createWorkPublisher = dependencies.createWorkPublisher ?? ((options) => new PullRequestWorkPublisher(options));
	const resolveCanonicalWorktree = dependencies.canonicalWorktree ?? canonicalWorktree;
	const selectWorktree = async (ctx: ExtensionContext, projectPath?: string, signal?: AbortSignal): Promise<string> => {
		if (projectPath !== undefined && (!projectPath.trim() || projectPath.includes("\0"))) throw new Error("projectPath must name a project directory");
		const path = resolve(ctx.cwd, projectPath ?? ctx.cwd);
		try { return await resolveCanonicalWorktree(path, signal); }
		catch (error) {
			signal?.throwIfAborted();
			throw new Error(`Cannot select Git worktree at ${path}. Set projectPath to a Git worktree or a directory inside it; child repositories are not searched. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	};
	const newRunId = dependencies.newRunId ?? randomUUID;
	const now = dependencies.now ?? Date.now;
	let context: ExtensionContext | undefined;
	let observation: PullRequestObservation | undefined;
	const load: typeof loadCurrentPullRequest = async (api, loadContext, inspectedLocal) => {
		const generation = sessionGeneration;
		try {
			// The latest /pr policy also gates footer refreshes; the session default leaves the Codex gate off.
			const scoped = prRun.policy.codexReview
				? { cwd: loadContext.cwd, signal: loadContext.signal, rebaseBranch: loadContext.rebaseBranch, codexReview: true }
				: loadContext;
			const discovery = await discover(api, scoped, inspectedLocal, observation);
			if (generation !== sessionGeneration) return discovery;
			if (context?.cwd === loadContext.cwd && !loadContext.signal?.aborted) {
				lastDiscoveryOpen = discovery.kind === "current" && discovery.pullRequest.lifecycle === "open";
			}
			if (discovery.kind === "current") {
				const current = pullRequestObservation(discovery.pullRequest);
				if (current !== null && !samePullRequestObservation(observation, current)) {
					pi.appendEntry(OBSERVATION_ENTRY, current);
					observation = current;
				}
			}
			return discovery;
		} catch (error) {
			// Never retry exhausted quota from any discovery path.
			if (error instanceof GitHubRateLimitError && generation === sessionGeneration) stopPolling();
			if (error instanceof Error && error.message.includes("Host key verification failed")) throw new GitHubHostKeyError();
			throw error;
		} finally {
			// Failed checks also delay the next stale refresh.
			if (generation === sessionGeneration && context?.cwd === loadContext.cwd && !loadContext.signal?.aborted) {
				lastDiscoveryCompletedAt = now();
			}
		}
	};
	let sessionGeneration = 0;
	let active: AbortController | undefined;
	let queued = false;
	let reportedRefreshFailure: "generic" | "quota" | "host-key" | undefined;
	let displayEstablished = false;
	let lastDiscovery: "configured" | "inferred" | "absent" | "blocked" | "inactive" | undefined;
	let lastDiscoveryOpen = false;
	let lastDiscoveryCompletedAt: number | undefined;
	let lastBlockedIssueKey: string | undefined;
	let delegatedWorkPending = false;
	let pendingWorkspaceRename = false;
	let displayedWidget: PrDisplay | undefined;
	let commandGeneration = 0;
	let prRun = new PrRun();
	let workflowContext: WorkflowContext | undefined;
	let boundarySettlement: WorkflowSettlement | undefined;
	// A boundary settles a run only after a model turn could have continued it.
	let turnSinceBoundary = false;
	const endedRuns = new Map<string, { failed: boolean; scoped: boolean }>();
	const standaloneCommits = new Map<string, { committer: GitCommitter; controller: AbortController }>();
	const activeInvocations = new Map<number, "routing" | "resolved" | "create-workflow" | "workflow">();
	let widgetKind: "presentation" | "routing" = "presentation";
	let routingSpinnerFrame = 0;
	let routingSpinnerTimer: ReturnType<typeof setInterval> | undefined;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let pollKey: string | undefined;
	let pollDelay = POLL_MIN_MS;

	const stopRoutingSpinner = (): void => {
		if (routingSpinnerTimer !== undefined) clearInterval(routingSpinnerTimer);
		routingSpinnerTimer = undefined;
	};

	const stopPolling = (): void => {
		if (pollTimer !== undefined) clearTimeout(pollTimer);
		pollTimer = undefined;
		pollKey = undefined;
		pollDelay = POLL_MIN_MS;
	};

	// Idle sessions get no refresh events; poll transient status and repository lookup failures.
	const schedulePoll = (): void => {
		if (pollTimer !== undefined) clearTimeout(pollTimer);
		const generation = sessionGeneration;
		pollTimer = setTimeout(() => {
			pollTimer = undefined;
			if (generation !== sessionGeneration || pollKey === undefined) return;
			if (active || queued || activeInvocations.size > 0 || !context?.isIdle()) {
				schedulePoll();
				return;
			}
			pollDelay = Math.min(pollDelay * 2, POLL_MAX_MS);
			refreshInBackground();
		}, pollDelay);
		pollTimer.unref();
	};

	// Poll only a transient status that the footer actually shows, not one hidden behind a higher-priority status.
	const updatePolling = (discovery: Awaited<ReturnType<typeof loadCurrentPullRequest>>, display: PrDisplay): void => {
		const text = display.footer?.text;
		if (discovery.kind !== "current" || text === undefined || !TRANSIENT_FOOTERS.has(text)) {
			stopPolling();
			return;
		}
		const key = JSON.stringify([discovery.pullRequest.number, discovery.pullRequest.head.oid, text]);
		if (key !== pollKey) pollDelay = POLL_MIN_MS;
		pollKey = key;
		schedulePoll();
	};

	const clearWorkflow = (selected: WorkflowContext | undefined): void => {
		if (!selected || workflowContext !== selected) return;
		workflowContext = undefined;
		if (selected.sessionGeneration === sessionGeneration) {
			endedRuns.set(selected.runId, { failed: selected.failed || selected.controller.signal.aborted ||
				selected.route === "update-branch" && selected.workflow.state.phase === "blocked", scoped: selected.publication !== undefined });
		}
		selected.controller.abort();
	};

	const reserveWorkflow: NonNullable<PrCommandDependencies["reserveWorkflow"]> = async (reservation, ctx, invocation) => {
		invocation.assertCurrent();
		const worktree = await resolveCanonicalWorktree(ctx.cwd, ctx.signal);
		invocation.assertCurrent();
		if (worktree !== ctx.cwd) throw new Error("PR workflow worktree changed during reservation");
		if (workflowContext) throw new Error(`PR workflow ${workflowContext.runId} is still active`);
		const runId = newRunId();
		const common: WorkflowContextBase = {
			runId,
			sessionGeneration: invocation.sessionGeneration,
			worktree,
			controller: new AbortController(),
			usedSinceSettlement: false,
			failed: false,
			completed: false,
			staleRediscoveries: invocation.staleRediscoveries ?? 0,
			run: invocation.run,
			publication: invocation.publication,
			entryHead: reservation.route === "create" ? reservation.target.remoteOid : reservation.pullRequest.head.oid,
		};
		let selected: Extract<WorkflowContext, { route: "update-branch" | "sweep" }>;
		switch (reservation.route) {
			case "update-branch":
				selected = {
					...common,
					route: "update-branch",
					authority: cloneCurrentPullRequest(reservation.pullRequest),
					workflow: createBranchUpdater({
						cwd: worktree,
						authority: reservation.pullRequest,
						signal: common.controller.signal,
						run: common.run,
						loadCurrentPullRequest: load,
					}),
				};
				break;
			case "create":
				workflowContext = {
					...common,
					route: "create",
					workflow: createPullRequestCreator({
						preserveExistingMetadata: invocation.publication !== undefined,
						expectedBase: invocation.publication?.base,
						cwd: worktree,
						target: reservation.target,
						signal: common.controller.signal,
						run: common.run,
						loadCurrentPullRequest: load,
					}),
				};
				return { runId, action: "prepare" };
			case "publish-work":
				workflowContext = {
					...common,
					route: "publish-work",
					authority: cloneCurrentPullRequest(reservation.pullRequest),
					workflow: createWorkPublisher({ cwd: worktree, authority: reservation.pullRequest,
						signal: common.controller.signal, run: common.run, loadCurrentPullRequest: load }),
				};
				return { runId, action: "inspect" };
			case "sweep":
				selected = {
					...common,
					route: "sweep",
					authority: cloneCurrentPullRequest(reservation.pullRequest),
					workflow: createCommentSweep({
						cwd: worktree,
						authority: reservation.pullRequest,
						signal: common.controller.signal,
						run: common.run,
						// Only an explicit /pr permits the retry of unknown legacy checks.
						confirmLegacyChecks: async (head, checks) => ctx.hasUI && !invocation.publication && await ctx.ui.confirm("Retry unknown legacy checks?", `Confirm these commands are safe to repeat on published HEAD ${head}:\n${JSON.stringify(checks)}\nDeclining preserves recovery.`),
						loadCurrentPullRequest: load,
					}),
				};
				break;
			case "fix-ci":
				workflowContext = {
					...common,
					route: "fix-ci",
					authority: cloneCurrentPullRequest(reservation.pullRequest),
					workflow: createCiFixer({
						cwd: worktree,
						authority: reservation.pullRequest,
						signal: common.controller.signal,
						run: common.run,
						loadCurrentPullRequest: load,
					}),
				};
				return { runId, action: "collect" };
		}
		workflowContext = selected;
		try {
			const action = await selected.workflow.recoveryLaunchAction();
			invocation.assertCurrent();
			if (workflowContext !== selected) throw new Error("PR workflow session changed during recovery inspection");
			return { runId, action };
		} catch (error) {
			clearWorkflow(selected);
			throw error;
		}
	};

	const markWorkflowPromptQueued: NonNullable<PrCommandDependencies["markWorkflowPromptQueued"]> = (identity, queued) => {
		if (workflowContext?.runId !== identity.runId || workflowContext.route !== identity.route) {
			throw new Error("PR workflow reservation is wrong or stale");
		}
		workflowContext.queuedPrompt = queued ? identity : undefined;
	};

	const releaseWorkflow: NonNullable<PrCommandDependencies["releaseWorkflow"]> = (runId, invocation) => {
		const selected = workflowContext;
		if (
			selected?.runId === runId &&
			selected.sessionGeneration === invocation.sessionGeneration
		) clearWorkflow(selected);
	};

	const executeWorkflowAction = async <Route extends WorkflowContext["route"]>(
		runId: string,
		route: Route,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		projectPath: string | undefined,
		action: (selected: Extract<WorkflowContext, { route: Route }>) => Promise<unknown>,
	) => {
		signal?.throwIfAborted();
		const selected = workflowContext;
		if (!selected) {
			const ended = endedRuns.get(runId);
			throw new Error(ended && !ended.failed
				? `No PR workflow is active: this session's run ended at settlement. ${ended.scoped
					? "If the user's authorization still applies, start a fresh pi_git_pr entry with the same scope."
					: "For work already authorized by the user's original instruction, start a fresh pi_git_pr entry with the matching scope; no new approval is needed. A merge still needs the user's confirmation."} It must inspect recovery before any mutation; never replay an uncertain action.`
				: ended?.failed
				? "No PR workflow is active: this session's run failed or was cancelled. Inspect its result and recovery journal before a fresh authorized entry; never replay an uncertain action."
				: "No PR workflow is active in this session; this runId is foreign or stale. Do not restart it or take over a parent or child run. Ask its owning session to continue.");
		}
		if (selected.runId !== runId) throw new Error("PR workflow runId is wrong or stale");
		if (selected.sessionGeneration !== sessionGeneration) throw new Error("PR workflow session is stale");
		if (selected.route !== route) throw new Error(`PR workflow route is ${selected.route}, not ${route}`);
		if (selected.route !== "create" && selected.replan) {
			throw new Error(`PR ${selected.route} run was cancelled; fresh routing is pending`);
		}
		const abortRun = () => selected.controller.abort(signal?.reason);
		if (signal?.aborted) abortRun();
		else signal?.addEventListener("abort", abortRun, { once: true });
		try {
			selected.controller.signal.throwIfAborted();
			const worktree = await selectWorktree(ctx, projectPath, selected.controller.signal);
			if (workflowContext !== selected || selected.sessionGeneration !== sessionGeneration) {
				throw new Error("PR workflow session changed during validation");
			}
			selected.controller.signal.throwIfAborted();
			if (worktree !== selected.worktree) throw new Error("PR workflow worktree is wrong or stale");
			selected.usedSinceSettlement = true;
			// A guarded action also acknowledges consumption of the exact reserved run.
			selected.queuedPrompt = undefined;
			const result = await action(selected as Extract<WorkflowContext, { route: Route }>);
			selected.failed = false;
			return toolResult(result);
		} catch (error) {
			if (!(error instanceof UndeclaredConflictEdits && selected.route === "update-branch" &&
				selected.workflow.state.phase === "conflict-awaiting-user" && !selected.controller.signal.aborted)) {
				selected.failed = true;
			}
			throw error;
		} finally {
			signal?.removeEventListener("abort", abortRun);
		}
	};

	pi.registerTool({
		name: "pi_git_commit",
		label: "Commit Scoped Work",
		description: "Inspect a local target and pending work, then commit reviewed paths. Never pushes. Read git-commit guidance first.",
		parameters: flatRoot(CommitActions),
		executionMode: "sequential",
		exposure: "model-only",
		async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
			const params = checkedAction(CommitActions, raw);
			if (workflowContext && workflowContext.route !== "fix-ci") throw new Error("Use the active PR route's commit action");
			const generation = sessionGeneration;
			const worktree = await selectWorktree(ctx, params.projectPath, signal);
			if (generation !== sessionGeneration) throw new Error("Commit session changed");
			if (workflowContext && workflowContext.worktree !== worktree) throw new Error("Commit worktree differs from the active PR workflow");
			let selected = standaloneCommits.get(worktree);
			if (!selected) {
				selected = { committer: new GitCommitter({ cwd: worktree }), controller: new AbortController() };
				standaloneCommits.set(worktree, selected);
			}
			const operationSignal = signal ? AbortSignal.any([signal, selected.controller.signal]) : selected.controller.signal;
			return toolResult(params.action === "inspect"
				? await selected.committer.inspect(params.target, operationSignal)
				: await selected.committer.commit(params.inspectionId, params.ownedPaths, params.message, operationSignal));
		},
	});

	pi.registerTool({
		name: "pi_pr_update_branch",
		label: "Update PR Branch",
		description: "Run one guarded action for the /pr branch-update route.",
		parameters: flatRoot(UpdateBranchActions),
		executionMode: "sequential",
		exposure: "model-only",
		async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
			const params = checkedAction(UpdateBranchActions, raw);
			return executeWorkflowAction(params.runId, "update-branch", ctx, signal, params.projectPath, async (selected) => {
				switch (params.action) {
					case "rebase":
					case "continue": {
						const result = params.action === "rebase"
							? await selected.workflow.rebase()
							: await selected.workflow.continue(params.resolvedPaths);
						if (result.kind === "stale" && result.aborted) {
							selected.completed = true; // One attempted update is enough, even if stale authority required an abort.
						} else if (result.kind === "stale") {
							selected.replan = result.reason;
							selected.authority = cloneCurrentPullRequest(result.authority);
						}
						return result;
					}
					case "publish": {
						const result = await selected.workflow.publish();
						selected.completed = true;
						return result;
					}
				}
			});
		},
	});

	pi.registerTool({
		name: "pi_pr_create",
		label: "Create Pull Request",
		description: "Run one guarded action for the /pr creation route.",
		parameters: flatRoot(CreateActions),
		executionMode: "sequential",
		exposure: "model-only",
		async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
			const params = checkedAction(CreateActions, raw);
			return executeWorkflowAction(params.runId, "create", ctx, signal, params.projectPath, async (selected) => {
				switch (params.action) {
					case "prepare": return await selected.workflow.prepare();
					case "inspect": return await selected.workflow.inspect();
					case "commit": return await selected.workflow.commit(params.ownedPaths, params.message);
					case "verify": return await selected.workflow.verify();
					case "push": return await selected.workflow.push();
					case "publish": {
						const result = await selected.workflow.publish(params.title, params.body);
						selected.completed = true;
						return result;
					}
				}
			});
		},
	});

	pi.registerTool({
		name: "pi_pr_publish_work",
		label: "Publish PR Work",
		description: "Inspect, commit, validate, and publish only reviewed local work for the /pr route.",
		parameters: flatRoot(WorkActions),
		executionMode: "sequential",
		exposure: "model-only",
		async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
			const params = checkedAction(WorkActions, raw);
			return executeWorkflowAction(params.runId, "publish-work", ctx, signal, params.projectPath, async (selected) => {
				switch (params.action) {
					case "inspect": return await selected.workflow.inspect();
					case "commit": {
						const result = await selected.workflow.commit(params.ownedPaths, params.message);
						// A committed diverged branch is synced onto the PR head by fresh routing before publication.
						if (result.diverged) selected.replan = "local work was committed on a HEAD diverged from the PR head; syncing before publication";
						return result;
					}
					case "validate": return await selected.workflow.validate(params.checks);
					case "publish": {
						const result = await selected.workflow.publish();
						selected.completed = true;
						return result;
					}
				}
			});
		},
	});

	pi.registerTool({
		name: "pi_pr_sweep",
		label: "Sweep PR Feedback",
		description: "Run one guarded action for the /pr feedback route.",
		parameters: flatRoot(SweepActions),
		executionMode: "sequential",
		exposure: "model-only",
		async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
			const params = checkedAction(SweepActions, raw);
			return executeWorkflowAction(params.runId, "sweep", ctx, signal, params.projectPath, async (selected) => {
				switch (params.action) {
					case "start": {
						try { return await selected.workflow.start(); }
						catch (error) {
							if (!(error instanceof StaleSweepStart)) throw error;
							selected.replan = error.message;
							return { kind: "stale", reason: error.message };
						}
					}
					case "resume": return await selected.workflow.resume();
					case "show": return await selected.workflow.show(params.guard, params.id);
					case "record": return await selected.workflow.record(params.guard, params.ledger, params.ownedPaths);
					case "adopt": return await selected.workflow.adopt(params.guard, params.head, params.outsidePaths);
					case "validate": return await selected.workflow.validate(params.guard, params.checks);
					case "commit": return await selected.workflow.commit(params.guard, params.message);
					case "publish": return await selected.workflow.publish(params.guard);
					case "refresh": return await selected.workflow.refresh(params.guard);
					case "resolve": return await selected.workflow.resolve(params.guard);
					case "finalize": {
						const result = await selected.workflow.finalize(params.guard, params.checks);
						selected.completed = true;
						return result;
					}
				}
			});
		},
	});

	pi.registerTool({
		name: "pi_pr_fix_ci",
		label: "Fix PR CI",
		description: "Run one guarded action for the /pr failed-CI route.",
		parameters: flatRoot(FixCiActions),
		executionMode: "sequential",
		exposure: "model-only",
		async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
			const params = checkedAction(FixCiActions, raw);
			return executeWorkflowAction(params.runId, "fix-ci", ctx, signal, params.projectPath, async (selected) => {
				switch (params.action) {
					case "collect": {
						try { return await selected.workflow.collect(); }
						catch (error) {
							if (!(error instanceof StaleCiCollect)) throw error;
							selected.replan = error.message;
							return { kind: "stale", reason: error.message };
						}
					}
					case "publish": {
						const result = await selected.workflow.publish();
						selected.completed = true;
						return result;
					}
				}
			});
		},
	});

	const conflicts = new GitConflicts();
	pi.registerTool({
		name: "git_conflict",
		label: "Resolve Git Conflicts",
		// Conflicts are rare; codemode lists the tool by name instead of declaring it in every request.
		exposure: "codemode",
		description: "Resolve Git conflict marker blocks without manual marker edits. list: unmerged paths (at most 100, or one given path) with numbered blocks, ids, and line ranges; a path without blocks needs a whole-file decision. show: one block's ours, base, and theirs sides. resolve: replace blocks of one file with @ours, @theirs, @both (ours then theirs), or @base (diff3/zdiff3 markers only); pass several resolutions in one call. Each resolution needs the block number and id from the latest list or resolve result; a changed block fails without writing. Block numbers change after a resolve, so use the returned remaining blocks. Never stages files.",
		parameters: flatRoot(ConflictActions),
		async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
			const params = checkedAction(ConflictActions, raw);
			const generation = sessionGeneration;
			const worktree = await selectWorktree(ctx, params.projectPath, signal);
			if (generation !== sessionGeneration) throw new Error("Conflict session changed");
			if (workflowContext && workflowContext.worktree !== worktree) throw new Error("Conflict worktree differs from the active PR workflow");
			switch (params.action) {
				case "list": return toolResult(await conflicts.list(worktree, params.path, signal));
				case "show": return toolResult(await conflicts.show(worktree, params.path, params.block, signal));
				case "resolve": return toolResult(await conflicts.resolve(worktree, params.path, params.resolutions, signal));
			}
		},
	});

	const setWidget = (ctx: ExtensionContext, display: PrDisplay | undefined): void => {
		stopRoutingSpinner();
		widgetKind = "presentation";
		if (display?.widget === undefined) {
			ctx.ui.setWidget(UI_KEY, undefined);
			return;
		}
		if (ctx.mode === "tui") {
			ctx.ui.setWidget(UI_KEY, (_tui, theme) => ({
				invalidate() {},
				render: (width) => formatPrWidget(display, theme, width)!,
			}));
			return;
		}
		ctx.ui.setWidget(UI_KEY, formatPrWidget(display));
	};

	const setRoutingWidget = (ctx: ExtensionContext): void => {
		if (widgetKind === "routing") return;
		stopRoutingSpinner();
		widgetKind = "routing";
		routingSpinnerFrame = 0;
		const update = (): void => {
			const frame = ROUTING_SPINNER_FRAMES[routingSpinnerFrame]!;
			if (ctx.mode === "tui") {
				ctx.ui.setWidget(UI_KEY, (_tui, theme) => ({
					invalidate() {},
					render(width) {
						if (width <= 0) return [];
						return [truncateToWidth(`${theme.fg("accent", frame)} ${ROUTING_WIDGET_TEXT}`, width)];
					},
				}));
				return;
			}
			ctx.ui.setWidget(UI_KEY, [`${frame} ${ROUTING_WIDGET_TEXT}`]);
		};
		update();
		if (ctx.mode !== "tui") return;

		let spinnerTimer: ReturnType<typeof setInterval>;
		spinnerTimer = setInterval(() => {
			if (routingSpinnerTimer !== spinnerTimer || widgetKind !== "routing") return;
			routingSpinnerFrame = (routingSpinnerFrame + 1) % ROUTING_SPINNER_FRAMES.length;
			update();
		}, ROUTING_SPINNER_INTERVAL_MS);
		routingSpinnerTimer = spinnerTimer;
	};

	const reconcileWidget = (ctx: ExtensionContext): void => {
		if ([...activeInvocations.values()].includes("routing")) {
			setRoutingWidget(ctx);
			return;
		}
		setWidget(ctx, activeInvocations.size > 0 ? undefined : displayedWidget);
	};

	const render = (
		ctx: ExtensionContext,
		discovery: Awaited<ReturnType<typeof loadCurrentPullRequest>>,
	): void => {
		if (discovery.kind === "inactive") {
			stopPolling();
			displayEstablished = true;
			lastDiscovery = "inactive";
			displayedWidget = undefined;
			ctx.ui.setStatus(UI_KEY, undefined);
			reconcileWidget(ctx);
			return;
		}
		const display = projectPrDisplay(discovery);
		updatePolling(discovery, display);
		const footer = formatPrFooter(display, ctx.ui.theme);
		displayedWidget = display.widget === undefined ? undefined : display;
		ctx.ui.setStatus(UI_KEY, footer);
		reconcileWidget(ctx);
		if (discovery.kind === "blocked") {
			const { key, message } = discoveryIssueDetails(discovery.issue);
			if (lastBlockedIssueKey !== key) {
				ctx.ui.notify(message, "warning");
				lastBlockedIssueKey = key;
			}
		} else {
			lastBlockedIssueKey = undefined;
		}
		displayEstablished = true;
		lastDiscovery = discovery.kind === "current"
			? discovery.pullRequest.target.provenance
			: discovery.kind === "none"
			? "absent"
			: discovery.kind;
	};

	const stop = (): void => {
		sessionGeneration += 1;
		for (const commit of standaloneCommits.values()) commit.controller.abort();
		standaloneCommits.clear();
		context = undefined;
		observation = undefined;
		queued = false;
		reportedRefreshFailure = undefined;
		displayEstablished = false;
		lastDiscovery = undefined;
		lastDiscoveryOpen = false;
		lastDiscoveryCompletedAt = undefined;
		lastBlockedIssueKey = undefined;
		delegatedWorkPending = false;
		pendingWorkspaceRename = false;
		displayedWidget = undefined;
		commandGeneration = 0;
		prRun = new PrRun();
		clearWorkflow(workflowContext);
		boundarySettlement = undefined;
		turnSinceBoundary = false;
		endedRuns.clear();
		activeInvocations.clear();
		stopRoutingSpinner();
		stopPolling();
		widgetKind = "presentation";
		active?.abort();
		active = undefined;
	};

	const reportRefreshFailure = (error: unknown): void => {
		const ctx = context;
		const category = error instanceof GitHubRateLimitError ? "quota" : error instanceof GitHubHostKeyError ? "host-key" : "generic";
		if (category === "quota") stopPolling();
		if (!ctx || reportedRefreshFailure === category || reportedRefreshFailure === "quota") return;
		reportedRefreshFailure = category;
		ctx.ui.notify(
			error instanceof GitHubRateLimitError || error instanceof GitHubHostKeyError ? error.message : "PR status refresh failed: status unavailable",
			"error",
		);
	};

	const reportRenameFailure = (ctx: ExtensionContext, kind: string, error: unknown): void => {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`${kind} rename failed: ${message.slice(0, 500)}`, "warning");
	};

	const refresh = async (): Promise<void> => {
		const ctx = context;
		if (!ctx || [...activeInvocations.values()].includes("create-workflow")) return;
		const generation = sessionGeneration;
		if (active) {
			queued = true;
			return;
		}

		const controller = new AbortController();
		const loadContext = { cwd: ctx.cwd, signal: controller.signal };
		active = controller;
		try {
			let discovery: Awaited<ReturnType<typeof loadCurrentPullRequest>>;
			try {
				discovery = await load(pi, loadContext);
				if (controller.signal.aborted || sessionGeneration !== generation) return;
			} catch (error) {
				// Keep an established footer. A refresh failure must not leave a stale action hint.
				if (!controller.signal.aborted && sessionGeneration === generation) {
					displayedWidget = undefined;
					reconcileWidget(ctx);
					if (!displayEstablished) {
						const unavailable = unavailablePrDisplay();
						ctx.ui.setStatus(UI_KEY, formatPrFooter(unavailable, ctx.ui.theme));
						displayEstablished = true;
					}
					// Retry repository lookup failures even when no transient footer was established.
					if (error instanceof GitHubRepositoryLookupError && pollKey === undefined) pollKey = "repository-lookup";
					else if (!(error instanceof GitHubRepositoryLookupError) && pollKey === "repository-lookup") stopPolling();
					if (pollKey !== undefined) schedulePoll();
					if (error instanceof GitHubRateLimitError) queued = false;
					reportRefreshFailure(error);
				}
				return;
			}
			if (controller.signal.aborted || sessionGeneration !== generation) return;
			render(ctx, discovery);
			reportedRefreshFailure = undefined;

			const pullRequest = discovery.kind === "current" ? discovery.pullRequest : undefined;
			if (pendingWorkspaceRename && pullRequest?.target.provenance === "configured") {
				pendingWorkspaceRename = false;
				const mode = resolveMultiplexer(process.env).mode;
				const workspaceId = process.env.HERDR_WORKSPACE_ID?.trim();
				const rexBlock = currentRexBlock(process.env);
				const rename = mode === "herdr" && process.env.HERDR_ENV === "1" && workspaceId
					? { kind: "Herdr workspace", run: () => renameHerdrWorkspace(ctx.cwd, controller.signal, workspaceId, pullRequest.number) }
					: mode === "rex" && rexBlock
						? { kind: "Rex session", run: () => renameRexSessionForPullRequest(ctx.cwd, controller.signal, rexBlock, pullRequest.number) }
						: undefined;
				if (rename) {
					try {
						await rename.run();
					} catch (error) {
						if (!controller.signal.aborted && sessionGeneration === generation) {
							reportRenameFailure(ctx, rename.kind, error);
						}
					}
				}
			}
		} finally {
			if (active !== controller) return;
			active = undefined;
			if (queued) {
				queued = false;
				refreshInBackground();
			}
		}
	};

	const refreshInBackground = (): void => {
		void refresh().catch(reportRefreshFailure);
	};

	const cancelRefresh = (): void => {
		active?.abort();
		active = undefined;
		queued = false;
	};

	pi.on("session_start", (_event, ctx) => {
		stop();
		observation = latestObservation(ctx);
		if (!ctx.hasUI) return;
		context = ctx;
		ctx.ui.setStatus(UI_KEY, undefined);
		ctx.ui.setWidget(UI_KEY, undefined);
		refreshInBackground();
	});

	pi.on("session_shutdown", stop);

	// Ends the run that a model stop leaves without a continuation. A live conflict stays for the user's resolution.
	const settleWorkflow = async (aborted: boolean): Promise<WorkflowSettlement | undefined> => {
		const selected = workflowContext;
		const helperSettled = selected?.usedSinceSettlement ?? false;
		if (selected && aborted) selected.failed = true;
		const retainConflict = selected?.route === "update-branch" && !selected.failed &&
			selected.workflow.state.phase === "conflict-awaiting-user" && !selected.completed && !selected.controller.signal.aborted && await selected.workflow.hasLiveConflict();
		if (selected !== workflowContext) return undefined;
		const settlement: WorkflowSettlement = { workflow: false, helper: helperSettled, create: helperSettled && selected?.route === "create" };
		for (const [invocation, phase] of activeInvocations) {
			if (phase !== "workflow" && phase !== "create-workflow") continue;
			if (!retainConflict) activeInvocations.delete(invocation);
			settlement.workflow = true;
			if (phase === "create-workflow") settlement.create = true;
		}
		if (selected) {
			if (retainConflict) selected.usedSinceSettlement = false;
			else clearWorkflow(selected);
		}
		return settlement;
	};

	pi.on("turn_start", () => { turnSinceBoundary = true; });

	pi.on("agent_before_settle", async (event, ctx) => {
		const turned = turnSinceBoundary;
		turnSinceBoundary = false;
		const selected = workflowContext;
		if (selected && event.outcome !== "completed") selected.failed = true;
		if (!selected || selected.sessionGeneration !== sessionGeneration) return;
		const replanning = selected.route !== "create" && selected.replan !== undefined;
		if (selected.failed || (!selected.completed && !selected.queuedPrompt && !replanning)) {
			if (!turned) return;
			// Another extension, such as a goal, can continue the agent past this boundary, and then
			// agent_settled does not fire. Settle here so that the stopped run cannot block a later entry.
			const settlement = await settleWorkflow(false);
			if (!settlement) return;
			boundarySettlement = mergeSettlements(boundarySettlement, settlement);
			if (ctx.hasUI) reconcileWidget(ctx);
			return;
		}
		const invocation = [...activeInvocations].find(([, phase]) => phase === "workflow" || phase === "create-workflow")?.[0];
		if (invocation === undefined) return;
		const generation = sessionGeneration;
		const stopReasons: string[] = [];
		// A model-started run has no later tool result, so its stop reason enters the session for one last turn.
		const reportStop = (reason: string) => ({
			entries: [...event.entries, {
				type: "custom_message" as const, customType: "pi-pr-stop", display: false,
				content: `PR routing stopped after ${selected.route}: ${reason} No PR workflow is active now.`,
			}],
			continue: true,
		});
		const callback: PrCommandInvocation = Object.assign((next: string) => {
			if (generation !== sessionGeneration) return;
			activeInvocations.set(invocation, next === "create" ? "create-workflow" : "workflow");
			reconcileWidget(ctx);
		}, {
			sessionGeneration: generation,
			run: selected.run,
			publication: selected.publication,
			onStop(reason: string) { stopReasons.push(reason); },
			onDiscovery(discovery: Awaited<ReturnType<typeof loadCurrentPullRequest>>) {
				if (discovery.kind === "blocked") stopReasons.push(discoveryIssueDetails(discovery.issue).message);
			},
			staleRediscoveries: selected.staleRediscoveries + (replanning ? 1 : 0),
			replanAuthority: replanning ? selected.authority : undefined,
			assertCurrent() {
				if (generation !== sessionGeneration) throw new Error("PR workflow session changed during continuation");
			},
		});
		try {
			if (await resolveCanonicalWorktree(selected.worktree, ctx.signal) !== selected.worktree) throw new Error("PR continuation worktree changed");
			callback.assertCurrent();
			if (!selected.queuedPrompt) {
				if (replanning) {
					selected.controller.signal.throwIfAborted();
					ctx.signal?.throwIfAborted();
					if (selected.staleRediscoveries >= MAX_STALE_REDISCOVERIES) {
						throw new Error("stale-route rediscovery limit exhausted; no mutation was retried");
					}
					callback.assertCurrent();
					selected.controller.signal.throwIfAborted();
					ctx.ui.notify(`PR ${selected.route} cancelled: ${selected.replan}; rediscovering (${callback.staleRediscoveries}/${MAX_STALE_REDISCOVERIES})`, "info");
				} else selected.run.complete(selected.route, selected.entryHead);
				if (selected.route === "create") pendingWorkspaceRename = true;
				clearWorkflow(selected);
				if (selected.completed && selected.publication?.scope === "update-branch") return;
				activeInvocations.set(invocation, "routing");
				reconcileWidget(ctx);
				const next = await commandHandler("", { ...ctx, cwd: selected.worktree }, callback);
				if (generation !== sessionGeneration) return;
				if (WORKFLOW_ROUTES.has(next) && workflowContext !== undefined) {
					activeInvocations.set(invocation, next === "create" ? "create-workflow" : "workflow");
					if (next === "create") ctx.ui.setStatus(UI_KEY, undefined);
					reconcileWidget(ctx);
				}
			}
			const pending = workflowContext;
			const identity = pending?.queuedPrompt;
			if (!identity) {
				// The other scopes stop at a boundary that their skill already names.
				if (pending || selected.publication?.scope !== "lifecycle" || !stopReasons.length) return;
				// The run is over, so the last turn can start a fresh entry.
				activeInvocations.delete(invocation);
				refreshInBackground();
				return reportStop(`${stopReasons.join(". ")}.`);
			}
			const body = stripFrontmatter(await readFile(identity.path, { encoding: "utf8", signal: ctx.signal })).trim();
			callback.assertCurrent();
			pending.controller.signal.throwIfAborted();
			ctx.signal?.throwIfAborted();
			if (workflowContext !== pending) throw new Error("PR workflow changed during continuation");
			// Native boundary continuation does not emit before_agent_start. Handoff consumes
			// this exact launch even if the model never calls its helper before settlement.
			pending.queuedPrompt = undefined;
			return {
				entries: [...event.entries, {
					type: "custom_message" as const, customType: "pi-pr-workflow", display: false,
					content: `<skill name="${identity.skill.slice("skill:".length)}" location="${identity.path}">\nReferences are relative to ${dirname(identity.path)}.\n\n${body}\n</skill>\n\nrunId=${identity.runId} action=${identity.action} projectPath=${JSON.stringify(pending.worktree)}`,
					details: identity,
				}],
				continue: true,
			};
		} catch (error) {
			if (generation === sessionGeneration) {
				if (workflowContext) workflowContext.failed = true;
				clearWorkflow(workflowContext);
				activeInvocations.delete(invocation);
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`PR continuation stopped: ${message}`, "warning");
				if (selected.publication && !ctx.signal?.aborted) return reportStop(`${message}.`);
			}
		} finally {
			if (generation === sessionGeneration && !workflowContext) {
				clearWorkflow(workflowContext);
				// Settlement refreshes successful continuations; failed discovery must not retry immediately.
				if (activeInvocations.has(invocation)) activeInvocations.set(invocation, "workflow");
				reconcileWidget(ctx);
			}
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (!ctx.isIdle()) return;
		const generation = sessionGeneration;
		const settled = await settleWorkflow(event.aborted);
		if (!settled || generation !== sessionGeneration) return;
		// A boundary settlement defers its display refresh to this idle point.
		const { workflow: workflowSettled, helper: helperSettled, create: createSettled } = mergeSettlements(boundarySettlement, settled);
		boundarySettlement = undefined;
		if (!ctx.hasUI || !context) return;
		const delegatedRefresh = delegatedWorkPending && lastDiscovery !== "inactive";
		delegatedWorkPending = false;
		if (!workflowSettled && !helperSettled && !delegatedRefresh) {
			if (!active && !queued && lastDiscoveryOpen && lastDiscoveryCompletedAt !== undefined &&
				now() - lastDiscoveryCompletedAt >= STALE_PR_REFRESH_MS) refreshInBackground();
			return;
		}
		cancelRefresh();
		if (createSettled) pendingWorkspaceRename = true;
		await refresh().catch(reportRefreshFailure);
	});

	pi.on("tool_result", (event, ctx) => {
		if (!ctx.hasUI || event.isError || lastDiscovery === "inactive") return;
		if (DELEGATED_TOOLS.has(event.toolName)) delegatedWorkPending = true;
		if (event.toolName === "pi_git_commit" && event.input.action === "commit") {
			refreshInBackground();
			return;
		}
		if (!isBashToolResult(event)) return;
		const command = event.input.command;
		if (typeof command === "string" && (GH_PR_CREATE.test(command) || GIT_COMMIT.test(command) || GIT_PUSH.test(command))) {
			refreshInBackground();
		}
	});

	const commandHandler = createCommandHandler(pi, {
		loadCurrentPullRequest: async (api, loadContext, inspectedLocal) => {
			const generation = sessionGeneration;
			const discovery = await load(api, loadContext, inspectedLocal);
			// Show fresh route discovery before settlement, without refreshing helper preflights.
			if (generation === sessionGeneration && context?.cwd === loadContext.cwd &&
				!loadContext.signal?.aborted && discovery.kind === "current") render(context, discovery);
			return discovery;
		},
		linkInferredPullRequest: (api, ctx, inferred, options) =>
			linkInferredPullRequest(safeDiscoveryApi(api, ctx.cwd, ctx.signal), ctx, inferred, options),
		needsFeedbackAttention: dependencies.needsFeedbackAttention,
		syncLocalHead: dependencies.syncLocalHead,
		inspectBranchRecovery: dependencies.inspectBranchRecovery ?? (async (pullRequest, ctx) => {
			const worktree = await resolveCanonicalWorktree(ctx.cwd, ctx.signal);
			return await inspectVerifiedRebaseRecovery(pullRequest, { cwd: worktree, signal: ctx.signal });
		}),
		inspectSweepRecovery: dependencies.inspectSweepRecovery ?? (async (pullRequest, ctx) => {
			const worktree = await resolveCanonicalWorktree(ctx.cwd, ctx.signal);
			const sweep = createCommentSweep({ cwd: worktree, authority: pullRequest, signal: ctx.signal, loadCurrentPullRequest: load });
			return await sweep.recoveryLaunchAction() === "resume";
		}),
		reserveWorkflow,
		markWorkflowPromptQueued,
		releaseWorkflow,
	});
	const loadPolicy = (ctx: ExtensionContext): PrPolicy => {
		const policy = (dependencies.loadPrPolicy ?? (() => policyStore.loadSync()))();
		policyReporter.report(ctx, policyStore, policy);
		return policy.status === "ok" ? policy.value : DEFAULT_PR_POLICY;
	};
	const launch = async (ctx: ExtensionContext, publication?: PublicationRequest, projectPath?: string) => {
			const generation = sessionGeneration;
			ctx.signal?.throwIfAborted();
			if (workflowContext?.route === "update-branch" && workflowContext.workflow.state.phase === "conflict-awaiting-user") {
				const selected = workflowContext;
				const live = await selected.workflow.hasLiveConflict();
				if (workflowContext !== selected || selected.sessionGeneration !== sessionGeneration) {
					throw new Error("PR workflow session changed during conflict inspection");
				}
				if (live) {
					throw new Error(`PR conflict run ${selected.runId} is still active; continue it in its owning session`);
				}
				selected.failed = true;
				clearWorkflow(selected);
				activeInvocations.clear();
			}
			if (publication && (workflowContext || activeInvocations.size)) throw new Error("A PR invocation is still active");
			cancelRefresh();
			prRun = new PrRun(loadPolicy(ctx));
			const invocation = ++commandGeneration;
			activeInvocations.set(invocation, "routing");
			reconcileWidget(ctx);
			const routeResolved = (_nextStep?: unknown): void => {
				if (sessionGeneration !== generation || activeInvocations.get(invocation) !== "routing") return;
				activeInvocations.set(invocation, "resolved");
				reconcileWidget(ctx);
			};
			let observed: Awaited<ReturnType<typeof loadCurrentPullRequest>> | undefined;
			const stopReasons: string[] = [];
			const commandInvocation: PrCommandInvocation = Object.assign(routeResolved, {
				sessionGeneration: generation,
				run: prRun,
				publication,
				onStop(reason: string) { stopReasons.push(reason); },
				onDiscovery(discovery: Awaited<ReturnType<typeof loadCurrentPullRequest>>) { observed = discovery; },
				assertCurrent() {
					ctx.signal?.throwIfAborted();
					if (sessionGeneration !== generation) {
						throw new Error("PR command session changed during dispatch");
					}
				},
			});
			let nextStep: Awaited<ReturnType<typeof commandHandler>>;
			let selectedContext = false;
			try {
				const worktree = await selectWorktree(ctx, projectPath, ctx.signal);
				commandInvocation.assertCurrent();
				if ((workflowContext && workflowContext.worktree !== worktree) ||
					(activeInvocations.size > 1 && context?.cwd !== worktree)) throw new Error("A PR invocation is still active in another worktree");
				ctx = { ...ctx, cwd: worktree };
				if (context && ctx.hasUI) {
					if (context.cwd !== worktree) {
						stopPolling();
						displayedWidget = undefined;
						displayEstablished = false;
						lastDiscoveryCompletedAt = undefined;
						lastDiscoveryOpen = false;
						lastBlockedIssueKey = undefined;
						pendingWorkspaceRename = false;
						reportedRefreshFailure = undefined;
						ctx.ui.setStatus(UI_KEY, undefined);
					}
					context = ctx;
				}
				selectedContext = true;
				nextStep = await commandHandler("", ctx, commandInvocation);
				routeResolved();
			} catch (error) {
				if (sessionGeneration === generation) {
					cancelRefresh();
					activeInvocations.delete(invocation);
					if (error instanceof GitHubRateLimitError) {
						displayedWidget = undefined;
						reconcileWidget(ctx);
						reportRefreshFailure(error);
					} else {
						reconcileWidget(ctx);
						if (selectedContext) refreshInBackground();
					}
				}
				throw error;
			}
			if (sessionGeneration !== generation) return;
			cancelRefresh();
			if (WORKFLOW_ROUTES.has(nextStep)) {
				activeInvocations.set(invocation, nextStep === "create" ? "create-workflow" : "workflow");
				if (nextStep === "create") ctx.ui.setStatus(UI_KEY, undefined);
				reconcileWidget(ctx);
			} else {
				activeInvocations.delete(invocation);
				refreshInBackground();
			}
			return { nextStep,
				...(observed?.kind === "current" ? { url: observed.pullRequest.url.href } : {}),
				...(observed?.kind === "blocked" ? { blocker: discoveryIssueDetails(observed.issue).message } : {}),
				...(stopReasons.length ? { reason: stopReasons.join(". ") } : {}),
				...(WORKFLOW_ROUTES.has(nextStep) ? { handoff: "End this turn. The reserved package skill will enter this session at settlement; do not call another PR entry or guess a run ID." } : {}),
			};
	};
	pi.registerCommand("pr", {
		description: "Run the current branch pull request lifecycle: /pr [projectPath]",
		handler: async (args, ctx) => { if (ctx.hasUI && context) await launch(ctx, undefined, args.trim() || undefined); },
	});
	pi.registerTool({
		name: "pi_git_pr",
		label: "Create or Update PR",
		description: "Start a guarded PR workflow in this session. Default scope publication permits only authorized creation or local publication. Scope update-branch requires an explicit conflict/base-update order and permits only bounded refresh, one base update and its checked publication, then stop. This scope never creates, links, syncs, publishes unrelated local work, repairs feedback/CI, or merges the PR. Scope lifecycle requires authorization to bring the PR to merge-ready: it also runs feedback sweeps, CI repair, base updates, and CI/review waits, then stops with a reason. Without the agentMerge setting, no scope merges the PR. With agentMerge, scope lifecycle merges a ready PR without confirmation. base must match the current PR or creation base. allowUpstream needs explicit repository-local upstream consent and is not for update-branch. Read git-pr guidance first.",
		parameters: PublicationParameters,
		executionMode: "sequential",
		exposure: "model-only",
		async execute(_id, raw, signal, _update, ctx) {
			if (!Check(PublicationParameters, raw)) throw new Error("Invalid PR publication request");
			if (raw.scope === "update-branch" && raw.allowUpstream !== undefined) {
				throw new Error("Branch update does not permit upstream settings; omit allowUpstream");
			}
			return toolResult(await launch({ ...ctx, signal: signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal ?? ctx.signal },
				{ base: raw.base, allowUpstream: raw.allowUpstream === true, scope: raw.scope }, raw.projectPath));
		},
	});

	const loadNamed = dependencies.loadNamedPullRequest ?? loadNamedPullRequest;
	const readBypass = dependencies.readRulesetBypass ?? readRulesetBypass;
	// Like /pr, re-read while GitHub computes mergeability; a result still pending after that waits.
	const evaluateNamed = async (number: number, cwd: string, signal: AbortSignal | undefined, policy: PrPolicy) => {
		for (let refreshes = 0; ; refreshes += 1) {
			const pullRequest = await loadNamed(pi, { cwd, signal, codexReview: policy.codexReview }, number);
			if (pullRequest.conditions.mergeability !== "pending" || refreshes >= REFRESH_ATTEMPTS) {
				let verdict = deriveNamedPullRequestVerdict(pullRequest.lifecycle, pullRequest.conditions, pullRequest.unresolvedThreads.blocking);
				// Rulesets are read only when a bypass could make the PR ready.
				if (isRulesetBypassCandidate(verdict, pullRequest.mergeStateStatus)) {
					verdict = applyRulesetBypass(verdict, await readBypass(pi, { cwd, signal }, pullRequest), policy.mergeMethod);
				}
				return { pullRequest, status: namedStatus(pullRequest, verdict) };
			}
			await delay(dependencies.refreshDelayMs ?? REFRESH_DELAY_MS, undefined, { signal });
		}
	};
	pi.registerTool({
		name: "pi_pr_status",
		label: "Check Named PR",
		description: "Read the readiness of one pull request in this repository's origin by number: verdict ready, wait, or block with reasons, head OID, checks, Codex review gate, and unresolved P0/P1 and other threads. With waitMinutes, keep reading while the verdict is wait and return at the first ready or block verdict, or when the time ends; use this instead of repeated calls. Read-only; never changes the local checkout.",
		parameters: NamedStatusParameters,
		executionMode: "sequential",
		annotations: { readOnlyHint: true },
		exposure: "model-only",
		async execute(_id, raw, signal, _update, ctx) {
			if (!Check(NamedStatusParameters, raw)) throw new Error("Invalid named PR status request");
			const operationSignal = signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal ?? ctx.signal;
			const worktree = await selectWorktree(ctx, raw.projectPath, operationSignal);
			const policy = loadPolicy(ctx);
			let { status } = await evaluateNamed(raw.number, worktree, operationSignal, policy);
			if (raw.waitMinutes === undefined) return toolResult({ ...status, projectPath: worktree });
			const budgetMs = raw.waitMinutes * 60_000;
			let waitedMs = 0;
			while (status.verdict === "wait" && waitedMs < budgetMs) {
				const interval = Math.min(policy.ciPollSeconds * 1_000, budgetMs - waitedMs);
				await delay(dependencies.statusPollMs ?? interval, undefined, { signal: operationSignal });
				// A read can take seconds while GitHub computes mergeability, so reads count against the time too.
				const readStarted = now();
				({ status } = await evaluateNamed(raw.number, worktree, operationSignal, policy));
				waitedMs += interval + (now() - readStarted);
			}
			return toolResult({ ...status, projectPath: worktree, waitedSeconds: Math.round(waitedMs / 1_000) });
		},
	});
	pi.registerTool({
		name: "pi_pr_merge",
		label: "Merge Named PR",
		description: "Merge one ready pull request in this repository's origin by number at headOid from pi_pr_status, after the user confirms in this session. With the agentMerge setting, it merges a ready PR without confirmation and without an interactive UI. Refuses when the PR is not ready, its head changed, or confirmation is needed and no interactive UI is available. The confirmation names any ruleset bypass that the merge uses. Never runs local checkout checks.",
		parameters: NamedMergeParameters,
		executionMode: "sequential",
		exposure: "model-only",
		async execute(_id, raw, signal, _update, ctx) {
			if (!Check(NamedMergeParameters, raw)) throw new Error("Invalid named PR merge request");
			const operationSignal = signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal ?? ctx.signal;
			const generation = sessionGeneration;
			const worktree = await selectWorktree(ctx, raw.projectPath, operationSignal);
			const policy = loadPolicy(ctx);
			const { pullRequest: current, status } = await evaluateNamed(raw.number, worktree, operationSignal, policy);
			const refused = (reason: string) => toolResult({ merged: false, reason, status });
			if (status.verdict !== "ready") return refused(`PR #${current.number} is not ready`);
			if (current.head.oid !== raw.headOid) return refused(`PR #${current.number} head is ${current.head.oid}, not the requested ${raw.headOid}`);
			if (!policy.agentMerge && !ctx.hasUI) return refused(`PR #${current.number} merge needs confirmation in an interactive session`);
			// agentMerge replaces the confirmation; the fresh readiness check below still runs.
			const confirmed = policy.agentMerge || await ctx.ui.confirm(
				`Merge PR #${current.number}?`,
				`${current.url.href}\nHead ${current.head.oid.slice(0, 12)} into ${current.base.ref} with ${policy.mergeMethod}.` +
					(status.bypass ? `\nUses the ruleset bypass for ruleset ${status.bypass.rulesets.map(({ id }) => id).join(", ")} (${status.bypass.reason}).` : ""),
				{ signal: operationSignal },
			);
			if (!confirmed) return refused(`PR #${current.number} merge declined`);
			if (generation !== sessionGeneration || await resolveCanonicalWorktree(worktree, operationSignal) !== worktree) throw new Error("Named PR merge session or worktree changed");
			const fresh = await evaluateNamed(raw.number, worktree, operationSignal, policy);
			if (fresh.status.verdict !== "ready" || !isSameConfirmedMerge(current, fresh.pullRequest) || !isDeepStrictEqual(fresh.status.bypass, status.bypass)) {
				return toolResult({ merged: false, reason: `PR #${current.number} changed after confirmation`, status: fresh.status });
			}
			if (generation !== sessionGeneration) throw new Error("Named PR merge session changed");
			await mergeGitHubPullRequest({
				exec: (command, args, options) => pi.exec(command, args, { ...options, signal: operationSignal, timeout: 10_000 }),
				cwd: worktree,
				pullRequestId: current.id,
				hostname: current.host,
				mergeMethod: policy.mergeMethod,
				expectedHead: current.head.oid,
			});
			return toolResult({ merged: true, number: current.number, url: current.url.href, headOid: current.head.oid, mergeMethod: policy.mergeMethod });
		},
	});
}
