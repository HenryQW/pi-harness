import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PreparedRoleLaunch } from "@henryqw/pi-subagent";
import { exactDirectAnswer, directTaskReader } from "../dist/direct-herdr.js";
import { materializeTransientLaunch } from "../dist/launch-runtime.js";
import { EphemeralSubagentError, utf8Prefix, type EphemeralSubagentExecutor, type EphemeralSubagentActivityEvent } from "../dist/ephemeral.js";
import { PI_SUBAGENT_PROCESS_LEASE, processLeaseIdentity, type ProcessLeaseIdentity } from "../dist/process-lease.js";

export type NativeSession = { sessionFile: string; leasePath: string; leaseIdentity: ProcessLeaseIdentity; turn: string; cwd: string; role: string };

/** Run a direct task with the active Pi executor and retain its exact native session. */
export async function runNativeDirect(input: {
	executor: EphemeralSubagentExecutor;
	signal: AbortSignal;
	cwd: string;
	role: string;
	task: string;
	answerBytes: number;
	write: boolean;
	requireSuccess: boolean;
	onProcessEnd: (reason: "not-started" | "exited") => void;
	onSpawn?: (session: NativeSession, pid: number) => void;
	/** `cwd` overrides the launch directory, such as a worktree created during preparation. */
	prepare: () => Promise<PreparedRoleLaunch & { cwd?: string }>;
	source?: NativeSession;
	onSession: (session: NativeSession) => void;
	onTokens: (tokens: number) => void;
	onActivity: (event: EphemeralSubagentActivityEvent) => void;
	onUsage: (usage: { totalTokens: number; cost: { total: number } }) => void;
}): Promise<{ text: string; inline: string; answerFile?: string }> {
	let transient: Awaited<ReturnType<typeof materializeTransientLaunch>> | undefined;
	// The worker inherits this descriptor at spawn, so the lease names the live worker from its first instruction.
	// Main closes its own copy when the worker process ends, before any lease scan can see Main as a holder.
	let descriptor: number | undefined;
	const closeDescriptor = () => { if (descriptor !== undefined) { const fd = descriptor; descriptor = undefined; closeSync(fd); } };
	let session!: NativeSession;
	let prompt = "";
	try {
		const result = await input.executor.run({ signal: input.signal, retryReadOnlySpawn: !input.write, onProcessEnd: (reason) => { closeDescriptor(); input.onProcessEnd(reason); }, onSpawn: (pid) => input.onSpawn?.(session, pid), onTokens: input.onTokens, onActivity: input.onActivity, prepare: async () => {
			const prepared = await input.prepare();
			input.signal.throwIfAborted();
			const cwd = prepared.cwd ?? input.cwd;
			const directory = input.source ? dirname(input.source.sessionFile) : await mkdtemp(join(tmpdir(), "pi-subagent-native-"));
			const turn = randomBytes(16).toString("hex");
			const leasePath = input.source?.leasePath ?? join(directory, "process.lease");
			if (!input.source) await writeFile(leasePath, "", { flag: "wx", mode: 0o600 });
			const leaseIdentity = await processLeaseIdentity(leasePath, input.source?.leaseIdentity);
			closeDescriptor();
			descriptor = openSync(leasePath, constants.O_RDONLY | constants.O_NOFOLLOW);
			const opened = fstatSync(descriptor, { bigint: true });
			if (String(opened.dev) !== leaseIdentity.device || String(opened.ino) !== leaseIdentity.inode) throw new Error("Opened process lease differs from its saved identity.");
			session = { sessionFile: input.source?.sessionFile ?? join(directory, "session.jsonl"), leasePath, leaseIdentity, turn, cwd, role: input.role };
			let task = input.task;
			const reader = directTaskReader(task, prepared.tools);
			if (reader) {
				const taskFile = join(directory, `task-${turn}.md`);
				await writeFile(taskFile, task, { flag: "wx", mode: 0o600 });
				task = `Use ${reader} to read the complete task packet at ${JSON.stringify(taskFile)} before acting. If you cannot read it in full, stop and report blocked work.`;
			}
			const access = input.write
				? 'Declared access: write. Preserve unrelated work. Do not create or manage worktrees, change branches, push, or perform external mutations without explicit authorization.'
				: "Declared access: read. Do not change files, Git state, or external resources; if the task needs changes, stop and report that instead. Do not create or manage worktrees, change branches, push, or perform external mutations.";
			const completion = input.requireSuccess ? ' Return exactly one JSON object: {"outcome":"succeeded","answer":"summary"}. Use outcome "failed" or "blocked" when the complete task or requested checks did not succeed.' : "";
			prompt = `Task: ${task}\n\n${access}${completion}\n\nDirect shared-checkout boundary: use only your Role's resources for the explicitly authorized task.\n\nTurn identity: ${turn}`;
			transient = await materializeTransientLaunch({ launch: prepared, prompt: prepared.systemPrompt, promptArgIndex: prepared.promptArgIndex }, input.signal);
			const args = transient.launch.args.filter((arg) => arg !== "--no-session");
			if (args.length !== transient.launch.args.length - 1) throw new Error("Role launch must contain exactly one --no-session option.");
			input.signal.throwIfAborted();
			input.onSession(session);
			return { launch: { args: [...args, "--session", session.sessionFile], env: { ...prepared.env, [PI_SUBAGENT_PROCESS_LEASE]: leasePath } }, task: prompt.slice(6), cwd, leaseFd: descriptor };
		} });
		if (result.usage) input.onUsage(result.usage);
		if (result.outcome !== "success") throw new Error(result.errorMessage || result.stderr || `Native Pi exited with ${result.exitCode} (${result.stopReason ?? "unknown"}).`);
		const info = await stat(session.sessionFile);
		if (info.size > 16 * 1024 * 1024) throw new Error(`Native Pi session exceeds 16 MiB; inspect ${session.sessionFile}.`);
		const text = exactDirectAnswer(await readFile(session.sessionFile, "utf8"), prompt, input.requireSuccess);
		const bytes = Buffer.byteLength(text);
		if (bytes <= input.answerBytes) return { text, inline: text };
		const answerFile = join(dirname(session.sessionFile), `answer-${session.turn}.md`);
		await writeFile(answerFile, text, { flag: "wx", mode: 0o400, flush: true });
		return { text, inline: `${utf8Prefix(text, input.answerBytes)}\n\n[Answer truncated to ${input.answerBytes} of ${bytes} bytes; full answer saved]`, answerFile };
	} catch (error) {
		if (error instanceof EphemeralSubagentError && error.usage) input.onUsage(error.usage);
		throw error;
	} finally {
		try { closeDescriptor(); } finally { if (transient) await transient.cleanup(); }
	}
}
