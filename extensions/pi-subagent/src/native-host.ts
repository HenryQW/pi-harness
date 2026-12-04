import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { extensionConfigDir } from "@henryqw/pi-config-store";
import { exactDirectAnswer, assertSettledDirectSession } from "./direct-herdr.ts";
import type { EphemeralExecutorPool } from "./ephemeral.ts";

import { PI_SUBAGENT_PROCESS_LEASE, isProcessLeaseIdentity, processLeaseIdentity, scanProcessLease } from "./process-lease.ts";
import { runProcess } from "./process.ts";
import { buildChangesetTaskPrompt, type CoordinatorRuntime, type HostRuntime, type InFlightTaskCandidateInspector, type OperationContext, type WorkerResult } from "./runner.ts";
import { isCleanCommitted, type NativeAllocationIntent, type TaskAttempt } from "./schema.ts";

type Input<K extends keyof HostRuntime> = Parameters<NonNullable<HostRuntime[K]>>[0];
const legacy = (attempt: TaskAttempt) => attempt.allocations.some((item) => item.kind === "workspace" || item.kind === "worker_tab" || item.kind === "agent");
const native = (attempt: TaskAttempt) => attempt.allocations.find((item): item is NativeAllocationIntent => item.kind === "native" && item.status === "owned");
const worktree = (attempt: TaskAttempt) => {
	const record = attempt.allocations.find((item) => item.kind === "worktree" && item.status === "owned");
	if (record?.kind !== "worktree" || !record.worktree) throw new Error("Native worker requires its exact owned worktree.");
	return record.worktree;
};
const turns = new Map<string, AbortController>();

/** New checked tasks own a session and process lease. Saved Herdr allocations retain their original recovery authority. */
export class NativeHostRuntime implements HostRuntime {
	private readonly directory: string;
	private readonly previous: HostRuntime;
	private readonly coordinator: CoordinatorRuntime;
	private readonly executor: EphemeralExecutorPool;
	private readonly git: InFlightTaskCandidateInspector;
	constructor(previous: HostRuntime, coordinator: CoordinatorRuntime, executor: EphemeralExecutorPool, git: InFlightTaskCandidateInspector, agentDir?: string) {
		this.directory = join(extensionConfigDir("pi-subagent", agentDir), "native-workers");
		this.previous = previous;
		this.coordinator = coordinator;
		this.executor = executor;
		this.git = git;
	}

	allocationKinds(attempt: TaskAttempt) { return legacy(attempt) ? ["workspace", "worker_tab", "agent"] as const : ["native"] as const; }

	private address(attempt: TaskAttempt) {
		if (!/^[A-Za-z0-9_-]{16,128}$/.test(attempt.correlationToken)) throw new Error("Invalid native worker token.");
		return join(this.directory, attempt.correlationToken, `generation-${attempt.allocationGeneration}`, "process.lease");
	}
	private check(intent: NativeAllocationIntent, attempt: TaskAttempt, workerId = intent.agentName) {
		if (intent.leasePath !== this.address(attempt) || intent.agentName !== `native-${attempt.correlationToken}` || intent.agentName !== workerId
			|| intent.token !== attempt.correlationToken || intent.generation !== attempt.allocationGeneration || intent.worktreeCwd !== worktree(attempt).cwd || legacy(attempt)) throw new Error("Native worker identity changed.");
	}
	async planHostAllocation(input: Input<"planHostAllocation">, ctx: OperationContext) {
		if (input.kind !== "native") return this.previous.planHostAllocation(input, ctx);
		ctx.signal.throwIfAborted();
		return { kind: "native" as const, agentName: `native-${input.attempt.correlationToken}`, leasePath: this.address(input.attempt), worktreeCwd: worktree(input.attempt).cwd };
	}
	async allocateHost(input: Input<"allocateHost">, ctx: OperationContext) {
		const { intent, attempt } = input;
		if (intent.kind !== "native") return this.previous.allocateHost(input, ctx);
		this.check(intent, attempt);
		ctx.signal.throwIfAborted();
		const dir = dirname(intent.leasePath);
		await mkdir(dirname(dir), { mode: 0o700, recursive: true });
		if (await realpath(dirname(dir)) !== dirname(dir)) throw new Error("Native worker directory is not canonical.");
		await mkdir(dir, { mode: 0o700 });
		await (await open(intent.leasePath, "wx", 0o600)).close();
		await (await open(join(dir, "session.jsonl"), "wx", 0o600)).close();
		return { kind: "native" as const, outcome: "owned" as const, leaseIdentity: JSON.stringify(await processLeaseIdentity(intent.leasePath)) };
	}
	async reconcileHostAllocation(input: Input<"reconcileHostAllocation">, ctx: OperationContext) {
		if (input.intent.kind !== "native") return this.previous.reconcileHostAllocation(input, ctx);
		this.check(input.intent, input.attempt);
		try { await lstat(dirname(input.intent.leasePath)); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "native" as const, outcome: "absent" as const }; throw error; }
		return { kind: "native" as const, outcome: "possible" as const, failure: "Native session directory exists. Inspect retained evidence before recovery." };
	}
	private async identity(intent: NativeAllocationIntent) {
		const expected: unknown = JSON.parse(intent.leaseIdentity ?? "null");
		if (!isProcessLeaseIdentity(expected) || await realpath(intent.leasePath) !== intent.leasePath) throw new Error("Original native process lease is unavailable.");
		return processLeaseIdentity(intent.leasePath, expected);
	}
	private async holders(intent: NativeAllocationIntent, ctx: OperationContext, pid?: number) {
		await this.identity(intent);
		const holders = await scanProcessLease(intent.leasePath, (args) => runProcess("lsof", args, { cwd: intent.worktreeCwd, timeoutMs: 3000, signal: ctx.signal }), pid);
		await this.identity(intent);
		return holders;
	}
	async runWorker(input: Input<"runWorker">, ctx: OperationContext): Promise<WorkerResult> {
		if (legacy(input.attempt)) return this.previous.runWorker(input, ctx);
		const intent = native(input.attempt);
		if (!intent || input.task.kind !== "changeset") throw new Error("Missing owned native changeset worker.");
		this.check(intent, input.attempt, input.workerId);
		const dir = dirname(intent.leasePath), sessionFile = join(dir, "session.jsonl");
		if (turns.has(intent.leasePath)) throw new Error("Native worker already has an active turn.");
		const controller = new AbortController();
		turns.set(intent.leasePath, controller);
		const signal = AbortSignal.any([ctx.signal, controller.signal]);
		let launch: Awaited<ReturnType<CoordinatorRuntime["acquireLaunch"]>> | undefined;
		let descriptor: Awaited<ReturnType<typeof open>> | undefined;
		const ordinal = input.attempt.prompts.length;
		const task = `${buildChangesetTaskPrompt({ ...input, task: input.task, worktreeCwd: intent.worktreeCwd })}\n\nTurn identity: ${intent.token}:${ordinal}`;
		try {
			const policy = input.policy;
			if (!policy) throw new Error("Native worker requires the saved execution policy.");
			let maxTurns = policy.maxTurns;
			let maxTokens = policy.maxTokens;
			if (ordinal > 1) {
				await this.identity(intent);
				const info = await lstat(sessionFile);
				if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error("Invalid retained native session.");
				await assertSettledDirectSession(sessionFile, `${intent.token}:${ordinal - 1}`);
				for (const line of (await readFile(sessionFile, "utf8")).trimEnd().split("\n")) {
					const entry = JSON.parse(line);
					if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
					maxTurns--;
					if (maxTokens !== undefined) {
						const tokens = entry.message.usage?.totalTokens;
						if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error("Cannot verify saved native worker usage.");
						maxTokens -= tokens;
					}
				}
				if (maxTurns <= 0 || (maxTokens !== undefined && maxTokens <= 0)) return { outcome: "blocked", diagnostic: "Native worker session budget is exhausted." };
			}
			const executor = this.executor.withLimits({ maxConcurrency: policy.maxSubagents, maxTurns, maxTokens,
				timeout: { idleMs: policy.childIdleMs, maxMs: policy.childMaxMs } });
			const result = await executor.run({ signal, prepare: async () => {
				if ((await this.holders(intent, { ...ctx, signal })).length) throw new Error("Native worker lease is still in use.");
				const stat = await lstat(sessionFile);
				if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.() || stat.size > 16 * 1024 * 1024) throw new Error("Native session is not a bounded private file.");
				if (ordinal === 1 && stat.size) throw new Error("New native session already contains a turn.");

				launch = await this.coordinator.acquireLaunch(input.task.role, input.task.modelClass, { ...ctx, signal });
				const prepared = launch.launch;
				const args = prepared.args.filter((arg) => arg !== "--no-session");
				if (prepared.role !== input.task.role || prepared.modelClass !== input.task.modelClass || args.length + 1 !== prepared.args.length) throw new Error("Native Role launch differs from saved request.");
				descriptor = await open(intent.leasePath, constants.O_RDONLY | constants.O_NOFOLLOW);
				const original = await this.identity(intent), actual = await descriptor.stat({ bigint: true });
				if (String(actual.dev) !== original.device || String(actual.ino) !== original.inode) throw new Error("Opened lease differs from the saved allocation.");
				return { launch: { args: [...args, "--session", sessionFile], env: { ...prepared.env, [PI_SUBAGENT_PROCESS_LEASE]: intent.leasePath } }, cwd: intent.worktreeCwd, task, leaseFd: descriptor.fd };
			} });
			launch?.launch.onFallbackUse?.();
			if (result.outcome !== "success") return { outcome: "unknown", diagnostic: result.errorMessage || "Native worker did not complete its turn." };
			if ((await lstat(sessionFile)).size > 16 * 1024 * 1024) throw new Error("Native session exceeds 16 MiB.");
			exactDirectAnswer(await readFile(sessionFile, "utf8"), `Task: ${task}`);
			const inspection = await this.git.inspectInFlightTaskCandidate({ ...input, root: worktree(input.attempt).repoRoot }, ctx);
			if (!inspection.valid) return { outcome: "unknown", diagnostic: "Native worker checkout no longer matches its owner." };
			if (!inspection.clean) return { outcome: "uncommitted", diagnostic: "Native worker finished with uncommitted changes." };
			if (!isCleanCommitted(inspection.candidate) || (!input.workspacePaths && inspection.candidate.head === input.preCandidate.head)) return { outcome: "blocked", diagnostic: "Native worker finished without a new committed candidate." };
			return { outcome: "candidate", candidate: inspection.candidate };
		} finally {
			try { await descriptor?.close(); await launch?.cleanup(); } finally { turns.delete(intent.leasePath); }
		}
	}
	async reconcileWorkerTermination(input: Input<"reconcileWorkerTermination">, ctx: OperationContext) {
		if (legacy(input.attempt)) return this.previous.reconcileWorkerTermination(input, ctx);
		const intent = native(input.attempt);
		if (!intent) throw new Error("Missing native worker identity.");
		this.check(intent, input.attempt, input.workerId);
		for (let scan = 0; scan < 2; scan++) {
			if (scan) await sleep(50, undefined, { signal: ctx.signal });
			if (turns.has(intent.leasePath) || (await this.holders(intent, ctx)).length) return { outcome: "active" as const };
		}
		return { outcome: "terminated" as const };
	}
	async terminateWorker(input: Input<"terminateWorker">, ctx: OperationContext) {
		if (legacy(input.attempt)) return this.previous.terminateWorker(input, ctx);
		const intent = native(input.attempt);
		if (!intent) throw new Error("Missing native worker identity.");
		this.check(intent, input.attempt, input.workerId);
		const turn = turns.get(intent.leasePath);
		turn?.abort();
		// The executor owns the local process group and the parent copy of its descriptor.
		const deadline = Date.now() + Math.min(ctx.timeoutMs ?? 5000, 5000);
		while (turn && turns.get(intent.leasePath) === turn && Date.now() < deadline) {
			await sleep(50, undefined, { signal: ctx.signal });
		}
		if (turns.has(intent.leasePath)) return { outcome: "unknown" as const, failure: "Local native worker is still settling." };
		for (const [signal, delay] of [["SIGTERM", 250], ["SIGKILL", 100]] as const) {
			const holders = await this.holders(intent, ctx);
			if (!holders.length) break;
			for (const pid of holders) {
				if (pid === process.pid || turns.has(intent.leasePath)) return { outcome: "unknown" as const, failure: "The coordinator owns the native worker lease." };
				if (!(await this.holders(intent, ctx, pid)).includes(pid)) continue;
				ctx.signal.throwIfAborted();
				try { process.kill(pid, signal); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
			}
			await sleep(delay, undefined, { signal: ctx.signal });
		}
		const result = await this.reconcileWorkerTermination(input, ctx);
		if (result.outcome === "unknown") return result;
		return result.outcome === "active" ? { outcome: "unknown" as const, failure: "A process still holds the native worker lease." } : { outcome: "terminated" as const };
	}
	async cleanupHost(input: Input<"cleanupHost">, ctx: OperationContext) {
		if (legacy(input.attempt)) return this.previous.cleanupHost(input, ctx);
		return { outcome: "absent" as const };
	}
}
