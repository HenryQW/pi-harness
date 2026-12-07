import { expandChainTask, prerequisitePacket, type AnswerReference } from "./prerequisite-evidence.ts";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { posix } from "node:path";
import { DISPLAY_TEXT_CONTRACT } from "@henryqw/pi-subagent";
import { PROFILE_NAMES } from "@henryqw/pi-task-models";
import { Type, type Static } from "typebox";
import { Check, Errors } from "typebox/value";
import { runProcess } from "../dist/process.js";
import { runGit } from "../dist/git-process.js";
import { RepositorySelectionSchema, parseRepositorySelection, type RepositorySelection } from "../dist/workspace-scope.js";

export const MAX_WORKFLOW_ENTRIES = 8;

const TASK_NAME_MAX_LENGTH = 29;
const TaskNameSchema = Type.String({
	minLength: 1,
	maxLength: TASK_NAME_MAX_LENGTH,
	description: "Short display name",
	pattern: DISPLAY_TEXT_CONTRACT.pattern,
});

const RoleSchema = Type.String({ minLength: 1, pattern: DISPLAY_TEXT_CONTRACT.pattern, description: "Configured Subagent role name" });
const TaskSchema = Type.String({ minLength: 1, description: "Bounded task packet" });
const ModelSchema = Type.String({ minLength: 1, pattern: DISPLAY_TEXT_CONTRACT.pattern, description: "Override provider/model" });
const ModelClassSchema = Type.Enum(PROFILE_NAMES, { type: "string", description: "Task model profile" });
const DirectKindSchema = Type.Enum(["text"], { type: "string" });
/** Main's honest per-task classification; only `write` reserves the checkout. Nothing enforces `read`. */
export const DIRECT_ACCESS = ["read", "write"] as const;
export type DirectAccess = (typeof DIRECT_ACCESS)[number];
const ACCESS_GUIDANCE = `Declare "write" when the task may change files, Git state, or external resources, otherwise "read". "read" is not enforced (no sandbox): it skips checkout admission and runs concurrently.`;
const AccessSchema = Type.Enum(DIRECT_ACCESS, { type: "string", description: "Use write for any potential mutation. Read is unsandboxed." });
export const DIRECT_ISOLATION = ["worktree"] as const;
const IsolationSchema = Type.Enum(DIRECT_ISOLATION, { type: "string", description: "Run every write task in its own Git worktree and branch. Writers then run in parallel without checkout admission; Pi cherry-picks each succeeded branch into Main's checkout. Not for chain or repositories." });
const DryRunSchema = Type.Boolean({ description: "Validate and preview without launching." });
const ContinueFromSchema = Type.String({ pattern: "^D[1-9][0-9]*\\.[1-9][0-9]*$", description: "Resume the same Role and saved session, such as D7.1." });

const PathsSchema = Type.Array(Type.String({ minLength: 1 }), {
	minItems: 1,
	maxItems: 32,
	description: "Direct writes only. Report scope globs relative to the repo. Omit for reads.",
});

export const VERIFICATION_LIMITS = { checks: 3, args: 32, argLength: 1024, criterionLength: 1000, timeoutMs: 2_147_483_647, outputBytes: 8192 } as const;
const VerificationSchema = Type.Object({
	criteria: Type.String({ minLength: 1, maxLength: VERIFICATION_LIMITS.criterionLength, description: "Acceptance criteria for the writer and correction." }),
	checks: Type.Array(Type.Object({
		executable: Type.String({ minLength: 1, maxLength: VERIFICATION_LIMITS.argLength }),
		args: Type.Array(Type.String({ maxLength: VERIFICATION_LIMITS.argLength }), { maxItems: VERIFICATION_LIMITS.args }),
		timeoutMs: Type.Integer({ minimum: 1, maximum: VERIFICATION_LIMITS.timeoutMs, description: "Requested check deadline in milliseconds, capped by the configured worker maximum runtime." }),
	}, { additionalProperties: false }), { minItems: 1, maxItems: VERIFICATION_LIMITS.checks }),
}, { additionalProperties: false, description: "Writer acceptance checks; exit zero passes. At most one correction follows a definite failure." });

export const DelegationSchema = Type.Object({
	role: RoleSchema,
	name: TaskNameSchema,
	task: TaskSchema,
	access: AccessSchema,
	paths: Type.Optional(PathsSchema),
	verification: Type.Optional(VerificationSchema),
	continueFrom: Type.Optional(ContinueFromSchema),
	kind: Type.Optional(DirectKindSchema),
	model: Type.Optional(ModelSchema),
	modelClass: Type.Optional(ModelClassSchema),
}, { additionalProperties: false });

const GraphDelegationSchema = Type.Object({
	...DelegationSchema.properties,
	dependsOn: Type.Optional(Type.Array(TaskNameSchema, { maxItems: MAX_WORKFLOW_ENTRIES - 1, description: "Names of prerequisite tasks" })),
}, { additionalProperties: false });

export const DirectWorkflowSchema = Type.Object({
	mode: Type.Literal("direct"),
	wait: Type.Optional(Type.Boolean({ description: "Direct mode only. Return the result in this call." })),
	repositories: Type.Optional(RepositorySelectionSchema),
	isolation: Type.Optional(IsolationSchema),
	role: Type.Optional(RoleSchema),
	name: Type.Optional(TaskNameSchema),
	task: Type.Optional(TaskSchema),
	access: Type.Optional(AccessSchema),
	paths: Type.Optional(PathsSchema),
	verification: Type.Optional(VerificationSchema),
	continueFrom: Type.Optional(ContinueFromSchema),
	kind: Type.Optional(DirectKindSchema),
	model: Type.Optional(ModelSchema),
	modelClass: Type.Optional(ModelClassSchema),
	tasks: Type.Optional(Type.Array(GraphDelegationSchema, { minItems: 1, maxItems: MAX_WORKFLOW_ENTRIES })),
	chain: Type.Optional(Type.Array(DelegationSchema, { minItems: 1, maxItems: MAX_WORKFLOW_ENTRIES })),
}, { additionalProperties: false, description: "Direct mode: exactly one compact single, tasks, or chain workflow" });

const CancelSchema = Type.Object({
	mode: Type.Literal("cancel"),
	id: Type.String({ description: "Cancellation only. Use the workflow ID returned by Pi. Omit id when starting a worker.", pattern: "^direct-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$" }),
}, { additionalProperties: false });

// Parse each mode with its strict schema; expose a plain object root to tool providers.
export const DelegateTaskParameters = Type.Object({
	...DirectWorkflowSchema.properties,
	mode: Type.Enum(["direct", "cancel"], { type: "string", description: "For direct, use a single role/name/task/access packet OR tasks OR chain. Put packet fields only inside the selected array for batches. Omit unused fields." }),
	id: Type.Optional(CancelSchema.properties.id),
	dryRun: Type.Optional(DryRunSchema),
}, { additionalProperties: false });

export type Delegation = Static<typeof GraphDelegationSchema> & { kind: "text" };
export type WorkflowMode = "single" | "parallel" | "chain";
export type ParsedWorkflow = (
	| { mode: "single"; delegations: [Delegation] }
	| { mode: "parallel"; delegations: Delegation[] }
	| { mode: "chain"; delegations: Delegation[] }) & { repositories?: RepositorySelection; wait?: true; isolation?: "worktree" };
export type ParsedDelegateTask = ({ mode: "cancel"; id: string } | { mode: "direct"; workflow: ParsedWorkflow }) & { dryRun: boolean };

type DirectInput = Static<typeof DirectWorkflowSchema>;
const DELEGATION_KEYS = ["role", "name", "task", "access", "paths", "verification", "continueFrom", "kind", "model", "modelClass"] as const;

function text(value: string, path: string): string {
	const normalized = value.trim();
	if (!normalized || value.includes("\0")) throw new Error(`${path} must be non-empty text without NUL.`);
	return normalized;
}

function normalizeTaskName(value: string, path: string): string {
	const normalized = value.trim();
	if (!normalized) throw new Error(`${path} must be non-empty text.`);
	return normalized;
}

function normalizePaths(value: Static<typeof DelegationSchema>, path: string): string[] | undefined {
	if (value.paths === undefined) return;
	if (value.access !== "write") throw new Error(`${path}.paths requires access "write"; it declares where a write task may change files.`);
	return value.paths.map((glob, index) => {
		const normalized = text(glob, `${path}.paths[${index}]`);
		if (normalized.startsWith("/") || normalized.split("/").includes("..")) throw new Error(`${path}.paths[${index}] must be a repo-relative glob without .. segments.`);
		return normalized;
	});
}

function normalizeDelegation(value: Static<typeof GraphDelegationSchema>, path: string): Delegation {
	const paths = normalizePaths(value, path);
	if (value.verification && value.access !== "write") throw new Error(`${path}.verification requires access "write".`);
	if (value.verification) {
		text(value.verification.criteria, `${path}.verification.criteria`);
		for (const check of value.verification.checks) {
			text(check.executable, `${path}.verification.checks.executable`);
			if (check.args.some((arg) => arg.includes("\0"))) throw new Error("Verification arguments cannot contain NUL.");
		}
	}
	return {
		role: text(value.role, `${path}.role`),
		name: normalizeTaskName(value.name, `${path}.name`),
		task: text(value.task, `${path}.task`),
		access: value.access,
		...(value.dependsOn === undefined ? {} : { dependsOn: value.dependsOn.map((name, index) => normalizeTaskName(name, `${path}.dependsOn[${index}]`)) }),
		...(paths === undefined ? {} : { paths }),
		...(value.verification === undefined ? {} : { verification: value.verification }),
		...(value.continueFrom === undefined ? {} : { continueFrom: value.continueFrom }),
		kind: "text",
		...(value.model === undefined ? {} : { model: text(value.model, `${path}.model`) }),
		...(value.modelClass === undefined ? {} : { modelClass: value.modelClass }),
	};
}

function hasDelegation(value: DirectInput): value is DirectInput & Static<typeof DelegationSchema> {
	return Object.hasOwn(value, "role") && Object.hasOwn(value, "name") && Object.hasOwn(value, "task");
}

function requireAccess(value: unknown, path: string): void {
	if (!value || typeof value !== "object") return; // The schema rejects non-object tasks.
	const { access } = value as { access?: unknown };
	if (!DIRECT_ACCESS.some((candidate) => candidate === access)) {
		throw new Error(`${path}.access must be ${DIRECT_ACCESS.map((candidate) => JSON.stringify(candidate)).join(" or ")}${access === undefined ? " (missing)" : `, got ${JSON.stringify(access)}`}. ${ACCESS_GUIDANCE}`);
	}
}

function workflowMode(value: unknown): WorkflowMode | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const single = DELEGATION_KEYS.some((key) => Object.hasOwn(value, key));
	const parallel = Object.hasOwn(value, "tasks");
	const chain = Object.hasOwn(value, "chain");
	if (Number(single) + Number(parallel) + Number(chain) !== 1) throw new Error("direct workflow must select exactly one of single, tasks, or chain.");
	return single ? "single" : parallel ? "parallel" : "chain";
}

export function parseWorkflow(value: unknown): ParsedWorkflow {
	const mode = workflowMode(value);
	if (mode === "single") requireAccess(value, "workflow");
	else if (mode) {
		const items = (value as Record<string, unknown>)[mode === "parallel" ? "tasks" : "chain"];
		if (Array.isArray(items)) items.forEach((item, index) => requireAccess(item, `${mode === "parallel" ? "tasks" : "chain"}[${index}]`));
	}
	if (!Check(DirectWorkflowSchema, value)) {
		const issue = Errors(DirectWorkflowSchema, value)[0];
		throw new Error(`direct workflow must match the declared tool schema${issue ? ` at ${issue.instancePath || "/"}: ${issue.message}` : ""}. Direct mode returns task answers without checked integration in the shared checkout.`);
	}
	if (!mode) throw new Error("direct workflow must select exactly one of single, tasks, or chain.");
	const input = value as DirectInput;
	if (mode === "single" && !hasDelegation(input)) throw new Error("direct workflow requires role, name, task, and access.");
	const workflow: ParsedWorkflow = mode === "single" ? { mode, delegations: [normalizeDelegation(input as Static<typeof DelegationSchema>, "workflow")] }
		: mode === "parallel" ? { mode, delegations: input.tasks!.map((item, index) => normalizeDelegation(item, `tasks[${index}]`)) }
		: { mode, delegations: input.chain!.map((item, index) => normalizeDelegation(item, `chain[${index}]`)) };
	if (mode === "parallel" && workflow.delegations.some(({ dependsOn }) => dependsOn !== undefined)) validateGraph(workflow.delegations);
	if (input.wait) workflow.wait = true;
	if (input.isolation) {
		if (mode === "chain") throw new Error('isolation "worktree" is not available for chain; use tasks with dependsOn for ordered writers.');
		if (input.repositories) throw new Error('isolation "worktree" is not available with repositories; it isolates writers of the current checkout only.');
		if (!hasWriter(workflow)) throw new Error('isolation "worktree" requires at least one task with access "write"; readers already share the checkout.');
		// A dependent writer starts from its prerequisite writer's branch, so it can have only one.
		const writers = new Set(workflow.delegations.filter(({ access }) => access === "write").map(({ name }) => name));
		for (const task of workflow.delegations) {
			if (task.access === "write" && (task.dependsOn ?? []).filter((name) => writers.has(name)).length > 1) throw new Error(`isolation "worktree": writer ${task.name} depends on more than one writer; it can start from only one writer's branch.`);
		}
		workflow.isolation = input.isolation;
	}
	if (input.repositories) {
		workflow.repositories = parseRepositorySelection(input.repositories);
		if (workflow.delegations.some((task) => task.continueFrom || task.paths)) throw new Error("Selected direct repositories do not support continueFrom or paths; use the repository-labelled change report and explicit task scope.");
	}
	const continued = workflow.delegations.flatMap(({ continueFrom }) => continueFrom === undefined ? [] : [continueFrom]);
	if (new Set(continued).size !== continued.length) throw new Error("A direct request may continue each worker at most once.");
	return workflow;
}

/** Graph semantics apply only when a task explicitly supplies dependsOn. */
export const isDependencyGraph = (workflow: ParsedWorkflow): boolean =>
	workflow.mode === "parallel" && workflow.delegations.some(({ dependsOn }) => dependsOn !== undefined);

function validateGraph(delegations: readonly Delegation[]): void {
	const byName = new Map<string, Delegation>();
	for (const task of delegations) {
		if (byName.has(task.name)) throw new Error(`Duplicate task name ${JSON.stringify(task.name)} in dependency graph.`);
		byName.set(task.name, task);
	}
	for (const task of delegations) {
		const seen = new Set<string>();
		for (const name of task.dependsOn ?? []) {
			if (name === task.name) throw new Error(`Task ${JSON.stringify(task.name)} cannot depend on itself.`);
			if (seen.has(name)) throw new Error(`Duplicate dependency ${JSON.stringify(name)} for ${JSON.stringify(task.name)}.`);
			if (!byName.has(name)) throw new Error(`Unknown dependency ${JSON.stringify(name)} for ${JSON.stringify(task.name)}.`);
			seen.add(name);
		}
	}
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const visit = (name: string) => {
		if (visiting.has(name)) throw new Error(`Dependency cycle includes ${JSON.stringify(name)}.`);
		if (visited.has(name)) return;
		visiting.add(name);
		for (const dependency of byName.get(name)!.dependsOn ?? []) visit(dependency);
		visiting.delete(name);
		visited.add(name);
	};
	for (const name of byName.keys()) visit(name);
}

/** A task holds Main's checkout when it may write and does not run in its own worktree. */
export const holdsCheckout = (workflow: Pick<ParsedWorkflow, "isolation">, delegation: Pick<Delegation, "access">): boolean =>
	delegation.access === "write" && workflow.isolation !== "worktree";

/** Checkout admission, the serial writer loop, and graph writer exclusion apply only to checkout holders. */
export const writesCheckout = (workflow: ParsedWorkflow): boolean => workflow.delegations.some((delegation) => holdsCheckout(workflow, delegation));

/** Any writer, in Main's checkout or a worktree: success proof, termination proof, and no automatic restart dispatch. */
export const hasWriter = (workflow: Pick<ParsedWorkflow, "delegations">): boolean => workflow.delegations.some(({ access }) => access === "write");

/** `dryRun` is a tool-call option, not part of the direct workflow or the durable isolated request. */
export function parseDelegateTask(value: unknown): ParsedDelegateTask {
	if (value && typeof value === "object" && "mode" in value && value.mode === "cancel") {
		if (!Check(CancelSchema, value)) throw new Error("Cancellation requires only mode cancel and the exact direct workflow id.");
		return { mode: "cancel", id: (value as Static<typeof CancelSchema>).id, dryRun: false };
	}
	let dryRun = false;
	if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "dryRun")) {
		const { dryRun: option, ...rest } = value as Record<string, unknown>;
		if (typeof option !== "boolean") throw new Error(`delegate_task dryRun must be a boolean, got ${JSON.stringify(option)}.`);
		dryRun = option;
		value = rest;
	}
	if (value && typeof value === "object" && !Array.isArray(value) && (value as { mode?: unknown }).mode === "isolated") {
		throw new Error("Isolated delegation is retired. Use mode direct for a task in the existing checkout.");
	}
	return { mode: "direct", workflow: parseWorkflow(value), dryRun };
}

/** Main's checkout state: HEAD plus porcelain status and content identity of each dirty path. */
export type CheckoutSnapshot = { head?: string; entries: Map<string, string>; fingerprint: string };

export type ChangeReport = {
	/** Set when HEAD moved to a commit that does not descend from the launch HEAD. */
	headMove?: string;
	commits: Array<{ oid: string; subject: string }>;
	omittedCommits: number;
	paths: Array<{ path: string; outside?: true }>;
	omittedPaths: number;
};

export type CheckoutNote =
	| { kind: "repositories"; notes: Record<string, CheckoutNote | undefined> }
	| { kind: "changes"; report: ChangeReport }
	| { kind: "stale" }
	| { kind: "unavailable"; check: "change report" | "stale-read check"; reason: string };

export const CHANGE_REPORT_LIMITS = { commits: 10, paths: 20, subject: 120, reason: 500 } as const;

async function contentIdentity(path: string): Promise<string> {
	const stats = await lstat(path).catch(() => undefined);
	if (!stats) return "absent";
	if (stats.isSymbolicLink()) return `link ${await readlink(path)}`;
	if (!stats.isFile()) return "other";
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

// Background snapshots must not take index.lock while Main or a worker writes.
async function git(cwd: string, args: string[], codes = [0]) {
	const result = await runGit(["--no-optional-locks", ...args], cwd);
	if (!codes.includes(result.code)) throw new Error(`git ${args[0]} exited ${result.code}: ${result.stderr.trim() || "no diagnostic"}`);
	return result;
}

/** Snapshot the checkout that contains `cwd`; undefined outside a Git repository. Other Git failures throw. */
export async function snapshotCheckout(cwd: string): Promise<CheckoutSnapshot | undefined> {
	const top = await runGit(["--no-optional-locks", "rev-parse", "--show-toplevel"], cwd);
	if (top.code !== 0 && /not a git repository/i.test(top.stderr)) return undefined;
	const root = top.stdout.trim();
	if (top.code !== 0 || !root) throw new Error(`git rev-parse exited ${top.code}: ${top.stderr.trim() || "no diagnostic"}`);
	const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], [0, 1])).stdout.trim() || undefined;
	// Porcelain v2 includes index object IDs, modes and all conflict stages in one Git read.
	const status = await runProcess("git", ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all"], { cwd: root, timeoutMs: 30_000 });
	if (status.code !== 0 || status.killed || status.stdoutTruncated) throw new Error(`Incomplete Git status: ${status.stderr.trim() || "status failed or exceeded the output limit"}`);
	const fields = status.stdout.split("\0");
	const entries = new Map<string, string>();
	for (let index = 0; index < fields.length; index++) {
		const record = fields[index]!;
		if (!record || record.startsWith("# ") || record.startsWith("! ")) continue;
		// Fixed metadata fields precede the unescaped path, which can contain any whitespace.
		const pattern = { "1": /^((?:[^ ]+ ){8})([\s\S]+)$/, "2": /^((?:[^ ]+ ){9})([\s\S]+)$/, u: /^((?:[^ ]+ ){10})([\s\S]+)$/, "?": /^(\? )([\s\S]+)$/ }[record[0]!];
		const match = pattern?.exec(record);
		if (!match) throw new Error("Invalid Git status record");
		entries.set(match[2]!, match[1]!);
		if (record.startsWith("2 ")) {
			const original = fields[++index];
			if (!original) throw new Error("Missing original path in Git rename record");
			entries.set(original, match[1]!);
		}
	}
	for (const [path, metadata] of entries) entries.set(path, metadata + await contentIdentity(posix.join(root, path)));
	const fingerprint = createHash("sha256").update(JSON.stringify([head ?? null, [...entries].sort()])).digest("hex");
	return { ...(head === undefined ? {} : { head }), entries, fingerprint };
}

/** Commits and changed paths between two snapshots of the same checkout. */
export async function reportCheckoutChanges(cwd: string, before: CheckoutSnapshot, after: CheckoutSnapshot, declared?: readonly string[]): Promise<ChangeReport> {
	const changed = new Set([...before.entries.keys(), ...after.entries.keys()].filter((path) => before.entries.get(path) !== after.entries.get(path)));
	const report: ChangeReport = { commits: [], omittedCommits: 0, paths: [], omittedPaths: 0 };
	const short = (oid: string) => oid.slice(0, 12);
	if (before.head !== after.head && after.head === undefined) report.headMove = `HEAD moved from ${short(before.head!)} to an unborn branch`;
	else if (before.head !== after.head) {
		const range = before.head === undefined ? [after.head!] : [`${before.head}..${after.head}`];
		const total = Number((await git(cwd, ["rev-list", "--count", ...range, "--"])).stdout.trim());
		const log = (await git(cwd, ["log", "--no-show-signature", `--max-count=${CHANGE_REPORT_LIMITS.commits}`, "--format=%h%x00%s", ...range, "--"])).stdout;
		report.commits = log.split("\n").filter(Boolean).map((line) => {
			const [oid, subject = ""] = line.split("\0");
			return { oid: oid!, subject: Array.from(subject).slice(0, CHANGE_REPORT_LIMITS.subject).join("") };
		});
		report.omittedCommits = Math.max(0, total - report.commits.length);
		const names = before.head === undefined
			? await git(cwd, ["ls-tree", "-r", "--name-only", "-z", "--full-tree", after.head!])
			: await git(cwd, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", before.head, after.head!, "--"]);
		for (const path of names.stdout.split("\0")) if (path) changed.add(path);
		if (before.head !== undefined && (await git(cwd, ["merge-base", "--is-ancestor", before.head, after.head!], [0, 1])).code === 1) {
			report.headMove = `HEAD moved from ${short(before.head)} to ${short(after.head!)}, which does not descend from it`;
		}
	}
	const outside = (path: string) => declared !== undefined && !declared.some((glob) => posix.matchesGlob(path, glob));
	// Outside paths come first so the cap never hides them.
	const paths = [...changed].sort().map((path) => outside(path) ? { path, outside: true as const } : { path })
		.sort((left, right) => Number(Boolean(right.outside)) - Number(Boolean(left.outside)));
	report.paths = paths.slice(0, CHANGE_REPORT_LIMITS.paths);
	report.omittedPaths = paths.length - report.paths.length;
	return report;
}

/** Compare a task's launch snapshot with the checkout at its terminal outcome. Failures become a note, never a task failure. */
export async function checkoutNote(cwd: string, before: CheckoutSnapshot | Error | undefined, write: boolean, declared?: readonly string[]): Promise<CheckoutNote | undefined> {
	try {
		if (before instanceof Error) throw before;
		if (before === undefined) return;
		const after = await snapshotCheckout(cwd);
		if (after === undefined) throw new Error("the checkout is no longer a Git repository");
		if (write) return { kind: "changes", report: await reportCheckoutChanges(cwd, before, after, declared) };
		return after.fingerprint === before.fingerprint ? undefined : { kind: "stale" };
	} catch (error) {
		return { kind: "unavailable", check: write ? "change report" : "stale-read check", reason: Array.from(error instanceof Error ? error.message : String(error)).slice(0, CHANGE_REPORT_LIMITS.reason).join("") };
	}
}

export type WorkflowEntry = { id: string; index: number; delegation: Delegation; references?: (AnswerReference | undefined)[] };
export function identifyWorkflowEntries(toolCallId: string, workflow: ParsedWorkflow): WorkflowEntry[] {
	return workflow.delegations.map((delegation, index) => ({ id: `${toolCallId}:${workflow.mode}:${index}`, index, delegation }));
}

export type DelegationRunner = (entry: WorkflowEntry) => string | Promise<string>;

async function runEntry(entry: WorkflowEntry, run: DelegationRunner): Promise<string | undefined> {
	try {
		return await run(entry);
	} catch {
		return undefined;
	}
}

export async function runForegroundWorkflow(
	mode: WorkflowMode,
	entries: readonly WorkflowEntry[],
	run: DelegationRunner,
	signal?: AbortSignal,
	onInvalidTask?: (entry: WorkflowEntry, error: unknown) => void,
): Promise<void> {
	signal?.throwIfAborted();
	if (mode === "single" || mode === "parallel") {
		await Promise.all(entries.map((entry) => runEntry(entry, run)));
		signal?.throwIfAborted();
		return;
	}
	let previous = "";
	for (const entry of entries) {
		let task: string;
		try { task = expandChainTask(entry.delegation.task, previous); }
		catch (error) {
			if (!onInvalidTask) throw error;
			onInvalidTask(entry, error);
			break;
		}
		const selected = { ...entry, delegation: { ...entry.delegation, task } };
		const output = await runEntry(selected, run);
		signal?.throwIfAborted();
		if (output === undefined) break;
		previous = output;
	}
}

/** Dispatch a validated graph. A checkout holder waits for all workers and runs alone; other ready tasks can overlap. */
export async function runDependencyGraph(
	entries: readonly WorkflowEntry[],
	run: DelegationRunner,
	blocked: (entry: WorkflowEntry, prerequisites: readonly string[]) => void,
	signal?: AbortSignal,
	canDispatch: () => boolean = () => true,
	answerReferences: ReadonlyMap<string, AnswerReference> = new Map(),
	exclusive: (delegation: Delegation) => boolean = (delegation) => holdsCheckout({}, delegation),
): Promise<void> {
	const results = new Map<string, { success: true; output: string } | { success: false }>();
	const pending = new Set(entries);
	const running = new Map<WorkflowEntry, Promise<void>>();
	let writerRunning = false;
	const start = (entry: WorkflowEntry) => {
		pending.delete(entry);
		const dependencies = entry.delegation.dependsOn ?? [];
		const { task, references } = prerequisitePacket(entry.delegation.task, dependencies.map((name) => {
			const output = (results.get(name) as { success: true; output: string }).output;
			return { name, output, complete: true, fullAnswer: answerReferences.get(name) };
		}));
		const write = exclusive(entry.delegation);
		if (write) writerRunning = true;
		const promise = (async () => {
			try { results.set(entry.delegation.name, { success: true, output: await Promise.resolve().then(() => run({ ...entry, references, delegation: { ...entry.delegation, task } })) }); }
			catch { results.set(entry.delegation.name, { success: false }); }
			finally { running.delete(entry); if (write) writerRunning = false; }
		})();
		running.set(entry, promise);
	};
	while (pending.size || running.size) {
		if (!signal?.aborted) {
			let changed = true;
			while (changed) {
				changed = false;
				for (const entry of pending) {
					const dependencies = entry.delegation.dependsOn ?? [];
					const failed = dependencies.filter((name) => results.get(name)?.success === false);
					if (failed.length) {
						pending.delete(entry); results.set(entry.delegation.name, { success: false }); blocked(entry, failed); changed = true;
						continue;
					}
					if (!canDispatch() || !dependencies.every((name) => results.has(name)) || writerRunning) continue;
					if (exclusive(entry.delegation) && running.size) continue;
					start(entry); changed = true;
					if (writerRunning) break;
				}
			}
		}
		if (!running.size) break;
		await Promise.race(running.values());
	}
	signal?.throwIfAborted();
}
