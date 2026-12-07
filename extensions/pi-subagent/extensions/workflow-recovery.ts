import { claimOwner, ownerAlive } from "./direct-owner.ts";
import { Check } from "typebox/value";
import { ExecutionPolicySnapshotSchema, type ExecutionPolicySnapshot } from "../dist/schema.js";
import { prerequisitePacket, answerReference, expandChainTask, type AnswerReference } from "./prerequisite-evidence.ts";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completionDetails, DIRECT_OUTBOX_ANCHOR, DIRECT_RESULT_TYPE, type DirectCompletion } from "./direct-outbox.ts";
import { utf8Prefix } from "../dist/ephemeral.js";
import { hasWriter, isDependencyGraph, parseWorkflow, type ParsedWorkflow } from "./workflow.ts";
import { formatWorkflowResult, workerOutputForMain, type WorkflowTransportEntry } from "./result-transport.ts";

const LIMIT = 1024 * 1024;
const JOURNAL_FILE_LIMIT = 2 * LIMIT + 128;
const INPUT_LIMIT = 64 * 1024;
const TEXT_LIMIT = 4096;
const ID = /^direct-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MARKER = /\n\n\[subagent-recovery (direct-[0-9a-f-]+) ([0-7])\]$/;
const INTENT = "subagent-workflow-recovery";

type Scope = { sessionId: string; sessionFile: string; anchor: string; originEntry?: string };
type Step = {
	state: "pending" | "started" | "succeeded" | "failed";
	output?: string;
	complete?: boolean;
	answerFile?: string;
	fullAnswer?: AnswerReference;
	turns: Array<{ phase: "worker" | "correction"; output: string; complete: boolean }>;
	checks: Array<{ phase: string; state: "started" | "finished"; code?: number; output?: string }>;
	/** A worktree writer's retained worktree, saved before its worker starts. */
	worktree?: WorktreeIdentity;
};
export type WorktreeIdentity = { path: string; branch: string; baseCommit: string };
type Journal = { version: 1; taskId: string; scope: Scope; cwd: string; owner: { host: string; pid: number }; workflow: ParsedWorkflow; policy?: ExecutionPolicySnapshot; steps: Step[]; stopped: boolean };

const dir = (file: string) => `${file}.subagent-recovery`;
const pathFor = (file: string, id: string) => join(dir(file), `${id}.json`);
const bytes = (s: string) => Buffer.byteLength(s);
const bounded = (s: string, n = TEXT_LIMIT) => utf8Prefix(s, n);
const digest = (j: Journal) => createHash("sha256").update(JSON.stringify(j)).digest("hex");

function save(path: string, value: Journal, previous: Journal | undefined) {
	if (bytes(JSON.stringify(value)) > LIMIT) throw new Error("Recovery journal exceeds its size limit.");
	const data = JSON.stringify({ ...value, previous });
	if (bytes(data) > JOURNAL_FILE_LIMIT) throw new Error("Recovery journal exceeds its size limit.");
	mkdirSync(dir(value.scope.sessionFile), { recursive: true, mode: 0o700 });
	const temp = join(dir(value.scope.sessionFile), `.${randomUUID()}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(temp, "wx", 0o600);
		writeFileSync(fd, data);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, path);
		const parent = openSync(dir(value.scope.sessionFile), "r");
		try { fsyncSync(parent); } finally { closeSync(parent); }
	} finally {
		if (fd !== undefined) closeSync(fd);
		if (existsSync(temp)) unlinkSync(temp);
	}
}

function input(workflow: ParsedWorkflow) {
	const common = { ...(workflow.repositories ? { repositories: workflow.repositories } : {}), ...(workflow.isolation ? { isolation: workflow.isolation } : {}) };
	return workflow.mode === "single"
		? { mode: "direct", ...common, ...workflow.delegations[0] }
		: { mode: "direct", ...common, [workflow.mode === "chain" ? "chain" : "tasks"]: workflow.delegations };
}

function validStep(step: Step): boolean {
	if (!step || !["pending", "started", "succeeded", "failed"].includes(step.state)) return false;
	if (step.output !== undefined && (typeof step.output !== "string" || bytes(step.output) > TEXT_LIMIT + 3)) return false;
	if (step.fullAnswer && (step.fullAnswer.path !== step.answerFile || !/^[a-f0-9]{64}$/.test(step.fullAnswer.sha256) || !Number.isSafeInteger(step.fullAnswer.bytes) || step.fullAnswer.bytes < 0)) return false;
	if (step.complete !== undefined && typeof step.complete !== "boolean") return false;
	if (step.answerFile !== undefined && (typeof step.answerFile !== "string" || bytes(step.answerFile) > TEXT_LIMIT)) return false;
	if (step.worktree !== undefined && (!step.worktree || typeof step.worktree !== "object"
		|| [step.worktree.path, step.worktree.branch, step.worktree.baseCommit].some((value) => typeof value !== "string" || !value || bytes(value) > TEXT_LIMIT))) return false;
	if (!Array.isArray(step.turns) || step.turns.length > 2 || !Array.isArray(step.checks) || step.checks.length > 8) return false;
	if (step.turns.some((turn) => !turn
		|| !["worker", "correction"].includes(turn.phase)
		|| typeof turn.output !== "string"
		|| bytes(turn.output) > TEXT_LIMIT + 3
		|| typeof turn.complete !== "boolean")) return false;
	return !step.checks.some((check) => !check || typeof check.phase !== "string" || check.phase.length > 30
		|| !["started", "finished"].includes(check.state)
		|| (check.code !== undefined && !Number.isSafeInteger(check.code))
		|| (check.output !== undefined && (typeof check.output !== "string" || bytes(check.output) > TEXT_LIMIT + 3)));
}

function load(file: string, id: string, expected: unknown): Journal {
	if (!ID.test(id)) throw new Error("Invalid recovery identity.");
	const path = pathFor(file, id);
	if (statSync(path).size > JOURNAL_FILE_LIMIT) throw new Error("Recovery journal is too large.");
	const saved = JSON.parse(readFileSync(path, "utf8"));
	if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("Invalid recovery journal.");
	const { previous, ...current } = saved;
	const candidates: unknown[] = [current, previous];
	const j = candidates.find((candidate) => candidate && typeof candidate === "object" && digest(candidate as Journal) === expected) as Journal | undefined;
	if (!j) throw new Error("Recovery state does not match the saved branch; no work was dispatched.");
	if (bytes(JSON.stringify(j)) > LIMIT) throw new Error("Recovery journal is too large.");
	if (!j || j.version !== 1 || j.taskId !== id || !j.scope || j.scope.sessionFile !== file
		|| typeof j.scope.sessionId !== "string" || typeof j.scope.anchor !== "string" || typeof j.cwd !== "string"
		|| !j.owner || typeof j.owner.host !== "string" || !Number.isSafeInteger(j.owner.pid) || j.owner.pid < 1
		|| typeof j.stopped !== "boolean" || !j.workflow || !Array.isArray(j.workflow.delegations) || !Array.isArray(j.steps)) {
		throw new Error("Invalid recovery journal.");
	}
	if (j.policy !== undefined && !Check(ExecutionPolicySnapshotSchema, j.policy)) throw new Error("Invalid saved workflow policy.");
	const parsed = parseWorkflow(input(j.workflow));
	if (JSON.stringify(parsed) !== JSON.stringify(j.workflow) || j.steps.length !== parsed.delegations.length || j.steps.some((step) => !validStep(step))) {
		throw new Error("Invalid recovery state.");
	}
	return j;
}

function eligible(j: Journal) {
	if (j.steps.some((s, i) => (s.state === "started" || s.state === "failed") && j.workflow.delegations[i]!.access === "write")) return [];
	const graph = isDependencyGraph(j.workflow);
	return j.workflow.delegations.flatMap((d, i) => {
		if (d.access !== "read" || j.steps[i]!.state !== "pending" || d.continueFrom) return [];
		const earlierIncomplete = j.steps.slice(0, i).some((step) => step.state !== "succeeded");
		if (!graph && j.workflow.mode === "parallel" && hasWriter(j.workflow) && earlierIncomplete) return [];
		let task = d.task;
		let references: (AnswerReference | undefined)[] = [];
		if (j.workflow.mode === "chain" && i > 0) {
			const prior = j.steps[i - 1]!;
			if (prior.state !== "succeeded" || (task.includes("{previous}") && !prior.complete && !prior.fullAnswer)) return [];
			// Keep the compact template in the recovery packet. Expand it only for the child.
		}
		if (graph) {
			const deps = (d.dependsOn ?? []).map((name) => ({ name, index: j.workflow.delegations.findIndex((item) => item.name === name) }));
			if (deps.some(({ index }) => index < 0 || j.steps[index]!.state !== "succeeded")) return [];
			({ task, references } = prerequisitePacket(task, deps.map(({ name, index }) => {
				const step = j.steps[index]!;
				return { name, output: step.output ?? "", complete: step.complete === true, fullAnswer: step.fullAnswer };
			})));
		}
		const { dependsOn: _dependsOn, ...packet } = d;
		return [{
			index: i, references,
			packet: {
				mode: "direct", ...packet, task: `${task}\n\n[subagent-recovery ${j.taskId} ${i}]`,
				...(j.workflow.repositories ? { repositories: j.workflow.repositories } : {}),
			},
		}];
	});
}

function recoveredChainTask(template: string, prior?: Step): string {
	if (prior && !prior.complete && template.includes("{previous}")) {
		if (!prior.fullAnswer) throw new Error("The complete preceding chain answer is unavailable.");
		return expandChainTask(template, prior.fullAnswer);
	}
	return expandChainTask(template, prior?.output ?? "");
}

function branchState(ctx: ExtensionContext, entries = ctx.sessionManager.getBranch()) {
	const anchors = new Set<string>();
	const delivered = new Set<string>();
	const digests = new Map<string, unknown>();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === DIRECT_OUTBOX_ANCHOR) anchors.add(entry.id);
		if (entry.type === "custom" && entry.customType === INTENT) {
			const data = entry.data as { taskId?: unknown; digest?: unknown } | undefined;
			if (typeof data?.taskId === "string" && ID.test(data.taskId)) digests.set(data.taskId, data.digest);
		}
		if (entry.type === "custom_message" && entry.customType === DIRECT_RESULT_TYPE) {
			for (const detail of completionDetails(entry.details)) delivered.add(detail.taskId);
		}
	}
	return { anchors, delivered, digests };
}

export function createWorkflowRecovery(report: (message: string) => void) {
	const automaticAttempts = new Set<string>();
	const token = randomUUID();
	return {
		begin(scope: Scope, cwd: string, taskId: string, workflow: ParsedWorkflow, record: (type: string, data: unknown) => void, resumedRead = false, policy?: ExecutionPolicySnapshot) {
			const j: Journal = {
				version: 1, taskId, scope, cwd, owner: { host: hostname(), pid: process.pid }, workflow, ...(policy ? { policy } : {}),
				steps: workflow.delegations.map(() => ({ state: resumedRead ? "started" : "pending", turns: [], checks: [] })), stopped: false,
			};
			// A validated resumed single read already includes its recovery marker and prerequisite evidence.
			if (bytes(JSON.stringify(j)) > (resumedRead ? LIMIT - INPUT_LIMIT : INPUT_LIMIT)) throw new Error("Background workflow exceeds the recovery input limit.");
			let committed: Journal | undefined;
			let failed = false;
			let publishing = false;
			let stopPending = false;
			const persist = () => {
				if (failed || publishing) throw new Error("Recovery journal publication failed or is already in progress; workflow cannot continue.");
				publishing = true;
				try {
					const snapshot = structuredClone(j);
					save(pathFor(scope.sessionFile, taskId), snapshot, committed);
					record(INTENT, { taskId, digest: digest(snapshot) });
					committed = snapshot;
				} catch (error) { failed = true; throw error; }
				finally { publishing = false; }
				if (stopPending) { stopPending = false; persist(); }
			};
			persist();
			return {
				worktree(index: number, worktree: WorktreeIdentity) {
					j.steps[index]!.worktree = worktree;
					persist();
				},
				start(index: number, phase: string) {
					if (phase === "worker") j.steps[index]!.state = "started";
					else j.steps[index]!.checks.push({ phase, state: "started" });
					persist();
				},
				evidence(index: number, phase: "worker" | "correction", output: string) {
					j.steps[index]!.turns.push({ phase, output: bounded(output), complete: bytes(output) <= TEXT_LIMIT });
					persist();
				},
				check(index: number, code: number, output: string) {
					const check = j.steps[index]!.checks.at(-1)!;
					check.state = "finished";
					check.code = code;
					check.output = bounded(output);
					persist();
				},
				finish(index: number, success: boolean, output: string, answerFile?: string) {
					const step = j.steps[index]!;
					step.state = success ? "succeeded" : "failed";
					step.output = bounded(output);
					step.complete = bytes(output) <= TEXT_LIMIT;
					if (answerFile !== undefined) { step.answerFile = answerFile; step.fullAnswer = answerReference(answerFile, output); }
					persist();
				},
				stop() {
					j.stopped = true;
					if (publishing) { stopPending = true; return; }
					persist();
				},
			};
		},
		/** Resume only validated, unstarted reads. The original outbox receipt owns the final result. */
		automatic(ctx: ExtensionContext, dispatch: (packet: unknown, options: { requireSuccess: boolean; answerBytes: number }) => Promise<WorkflowTransportEntry>, complete: (scope: Scope, result: DirectCompletion) => void, record: (type: string, data: unknown) => void, inScope: () => boolean = () => true) {
			const file = ctx.sessionManager.getSessionFile();
			if (!file || !existsSync(dir(file))) return Promise.resolve();
			const jobs: Promise<void>[] = [];
			const branch = branchState(ctx);
			if (!branch.digests.size) return Promise.resolve();
			const session = branchState(ctx, ctx.sessionManager.getEntries());
			for (const [id, expected] of branch.digests) {
				const attempt = `${file}\0${id}`;
				if (branch.delivered.has(id) || automaticAttempts.has(attempt) || existsSync(join(`${file}.subagent-outbox`, `${id}.json`))) continue;
				try {
					if (session.digests.get(id) !== expected) continue;
					const j = load(file, id, expected);
					if (j.scope.sessionId !== ctx.sessionManager.getSessionId() || j.cwd !== ctx.cwd || !branch.anchors.has(j.scope.anchor) || j.stopped || ownerAlive(j.owner)) continue;
					if (!claimOwner(dir(file), `${id}.handoff`, token)) continue;
					if (existsSync(join(`${file}.subagent-outbox`, `${id}.json`))) continue;
					automaticAttempts.add(attempt);
					const launchBranch = ctx.sessionManager.getBranch().map(({ id }) => id);
					jobs.push((async () => {
						let committed = structuredClone(j);
						const recovered = new Map<number, WorkflowTransportEntry>();
						const share = Math.floor(TEXT_LIMIT / j.steps.length);
						let scopeChanged = false;
						let publicationError: unknown;
						const current = () => {
							const entries = ctx.sessionManager.getBranch();
							const state = branchState(ctx, entries);
							return inScope() && ctx.sessionManager.getSessionFile() === file && ctx.sessionManager.getSessionId() === j.scope.sessionId
								&& launchBranch.every((entry, index) => entries[index]?.id === entry)
								&& ctx.cwd === j.cwd && state.anchors.has(j.scope.anchor) && !state.delivered.has(id) && state.digests.get(id) === digest(committed);
						};
						const persist = () => {
							if (!current()) { scopeChanged = true; return false; }
							const snapshot = structuredClone(j);
							save(pathFor(file, id), snapshot, committed);
							record(INTENT, { taskId: id, digest: digest(snapshot) });
							committed = snapshot;
							return true;
						};
						try {
							while (current()) {
								const packets = eligible(j);
								if (!packets.length) break;
								// An existing claim has uncertain execution state, even if its owner died.
								for (const packet of packets) if (existsSync(join(dir(file), `${id}.${packet.index}.claimed`))) j.steps[packet.index]!.state = "started";
								const available = packets.filter(({ index }) => j.steps[index]!.state === "pending");
								if (!available.length) break;
								await Promise.all(available.map(async ({ index, packet }) => {
									let entry: WorkflowTransportEntry;
									try { entry = await dispatch(packet, { requireSuccess: isDependencyGraph(j.workflow) || hasWriter(j.workflow), answerBytes: share }); }
									catch (error) { entry = { id: `${id}:${index}`, index, name: j.workflow.delegations[index]!.name, role: j.workflow.delegations[index]!.role, status: "rejected", failure: String(error) }; }
									recovered.set(index, entry.assistantOutput ? { ...entry, assistantOutput: bounded(entry.assistantOutput, share) } : entry);
									const step = j.steps[index]!;
									const text = entry.assistantOutput ?? entry.failure ?? "";
									step.state = entry.status === "succeeded" ? "succeeded" : "failed";
									step.output = bounded(text);
									step.complete = bytes(text) <= TEXT_LIMIT;
									if (entry.answerFile !== undefined) { step.answerFile = entry.answerFile; step.fullAnswer = answerReference(entry.answerFile, text); }
									try { if (!publicationError) persist(); } catch (error) { publicationError = error; }
								}));
								if (scopeChanged || publicationError) break;
							}
							if (!current()) scopeChanged = true;
							const uncertain = Boolean(publicationError) || scopeChanged || j.steps.some((step) => step.state === "started") || hasWriter(j.workflow);
							const entries: WorkflowTransportEntry[] = j.workflow.delegations.map((d, index) => {
								const step = j.steps[index]!;
								const prior = recovered.get(index);
								return { ...prior, id: `${id}:${index}`, index, name: d.name, role: d.role,
									status: step.state === "succeeded" ? "succeeded" : step.state === "failed" || step.state === "started" ? "rejected" : "skipped",
									...(prior ? {} : step.state === "succeeded" ? { assistantOutput: bounded(step.output ?? "", share), ...(step.answerFile ? { answerFile: step.answerFile } : {}) } : { failure: `${step.state === "started" ? "Interrupted worker or check; termination is unproved and it was not replayed." : step.output ?? "No eligible unstarted read; inspect prerequisite and admission evidence."}${step.worktree ? ` Worktree retained: ${step.worktree.path} · branch ${step.worktree.branch}.` : ""}` }) };
							});
							const formatted = formatWorkflowResult(j.workflow.mode, entries);
							const blocked = j.steps.some((step) => step.state === "pending") ? "Some steps remain unstarted: their prerequisites, saved answer completeness, or writer admission do not permit automatic dispatch. Inspect the journal.\n" : "";
							const content = `${workerOutputForMain(formatted.text)}\n${uncertain ? "Recovery requires inspection: interrupted workers or writer admission may remain active. Do not replay uncertain work.\n" : ""}${scopeChanged ? "The session branch changed during recovery; remaining reads were not dispatched.\n" : ""}${publicationError ? `Recovery journal publication failed: ${String(publicationError)}. Remaining reads were not dispatched.\n` : ""}${blocked}Local recovery journal: ${pathFor(file, id)}`;
							complete({ ...j.scope, originEntry: launchBranch.at(-1) }, { customType: DIRECT_RESULT_TYPE, content, display: true, details: { ...formatted.details, taskId: id, outcome: formatted.failed || scopeChanged || publicationError ? "failed" : "completed", ...(uncertain ? { recovery: true as const } : {}) } });
						} catch (error) { report(`Workflow recovery ${id}.json: ${String(error)}`); }
						finally { automaticAttempts.delete(attempt); }
					})());
				} catch (error) { report(`Workflow recovery ${id}.json: ${String(error)}`); }
			}
			return Promise.all(jobs).then(() => undefined);
		},
		claim(ctx: ExtensionContext, workflow: ParsedWorkflow): { task: () => string; commit: () => void; policy?: ExecutionPolicySnapshot; uncertainWorkers: number; references: (AnswerReference | undefined)[] } | undefined {
			for (const d of workflow.delegations) {
				const match = MARKER.exec(d.task);
				if (!match) continue;
				const file = ctx.sessionManager.getSessionFile();
				if (!file || workflow.mode !== "single") throw new Error("Recovery packets require a saved session and a single task.");
				const { anchors, digests } = branchState(ctx);
				const session = branchState(ctx, ctx.sessionManager.getEntries());
				if (session.digests.get(match[1]!) !== digests.get(match[1]!)) throw new Error("Invalid or ineligible recovery packet on an earlier session branch.");
				const j = load(file, match[1]!, digests.get(match[1]!));
				const packet = eligible(j).find((item) => item.index === Number(match[2]));
				if (j.stopped || digests.get(j.taskId) !== digest(j) || ownerAlive(j.owner)
					|| !existsSync(join(dir(file), `${j.taskId}.handoff`)) || j.cwd !== ctx.cwd
					|| j.scope.sessionId !== ctx.sessionManager.getSessionId() || !anchors.has(j.scope.anchor)
					|| !packet || JSON.stringify(parseWorkflow(packet.packet)) !== JSON.stringify(workflow)) {
					throw new Error("Invalid or ineligible recovery packet.");
				}
				const target = join(dir(file), `${j.taskId}.${packet.index}.claimed`);
				if (existsSync(target)) throw new Error("Recovery packet was already claimed; do not repeat it.");
				const commit = () => {
					// Revalidate after asynchronous preflight, then atomically exclude other claimants.
					this.claim(ctx, workflow);
					try {
						mkdirSync(target, { mode: 0o700 });
						const parent = openSync(dir(file), "r");
						try { fsyncSync(parent); } finally { closeSync(parent); }
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Recovery packet was already claimed; do not repeat it.");
						throw error;
					}
				};
				let uncertainWorkers = 0;
				for (const [id, expected] of session.digests) {
					const other = id === j.taskId ? j : load(file, id, expected);
					if (other.scope.sessionId !== j.scope.sessionId || other.owner.pid === process.pid && other.owner.host === hostname()) continue;
					uncertainWorkers += other.steps.filter((step, index) => step.state === "started"
						|| (step.state === "pending" && existsSync(join(dir(file), `${id}.${index}.claimed`)))).length;
				}
				return { commit, policy: j.policy, uncertainWorkers, references: packet.references, task: () => j.workflow.mode === "chain"
					? recoveredChainTask(j.workflow.delegations[packet.index]!.task, j.steps[packet.index - 1])
					: d.task };
			}
		},
	};
}
