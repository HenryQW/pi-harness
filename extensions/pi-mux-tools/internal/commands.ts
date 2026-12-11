import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extensionConfigDir, registerConfigReporting } from "@henryqw/pi-config-store";
import { createHerdrToolsConfigStore } from "./config.ts";
import { showCommandOutput, showCommandText } from "./command-output.ts";
import { selectCommandOutput } from "./command-select.ts";
import { checkoutAdmission, checkoutKey, HerdrRequestError, requestHerdr, withWorktreeLock, type CheckoutAdmission } from "@henryqw/pi-mux";
import { cancelJob, inventoryJobs, jobId, listJobs, outputTail, privateDirectory, pruneExpired, pruneJob, readJob, readPrivate, readPublishedSpec, recordNonDispatch, recordRunnerNotStarted, recoveryDiagnostic, releaseJob, runnerLogTail, terminal, userReleased, validateSpec, waitForCommandStoreLock, withCommandRemovalGuard, writePrivate, type Job, type JobSpec } from "./command-state.ts";
import { currentPlace, herdrOnly } from "./mux.ts";

const runner = fileURLToPath(new URL("../dist/command-runner.js", import.meta.url));
// The pane closes when the runner exits, so the runner's own messages go to a private log in the job directory.
// The redirect also keeps a failure before the runner's first line, such as a module that does not load.
// Only the log is private: the command gets the inherited file mode mask back.
const runnerLauncher = 'mask=$(umask) && umask 077 && exec >>"$3/runner.log" 2>&1 && umask "$mask" && exec "$@"';
const completionType = "background-command-completion";
const agePruneBatch = 25;
const pruneWarning = "Another Pi session may still need it. Pi cannot prove that all readers have finished. Deletion cannot be undone. Only output.log is deleted; identity, completion, delivery, and audit records remain.";
export const commandParameters = Type.Object({
	action: Type.String({ enum: ["launch", "list", "status", "cancel"] }),
	command: Type.Optional(Type.String({ minLength: 1, maxLength: 16_384 })),
	access: Type.Optional(Type.String({ enum: ["read", "write"] })),
	id: Type.Optional(Type.String()),
}, { additionalProperties: false });
type Request = { action: string; command?: string; access?: string; id?: string };
export function validateRequest(input: Request): void {
	if (input.action === "launch") {
		if (!input.command?.trim() || input.command.includes("\0") || input.command.length > 16_384 || !["read", "write"].includes(input.access ?? "") || input.id !== undefined) throw new Error("launch requires command and access (read or write), without id.");
	} else if (input.action === "list") {
		if (input.command !== undefined || input.access !== undefined || input.id !== undefined) throw new Error("list takes no command, access, or id.");
	} else if (input.action === "status" || input.action === "cancel") {
		jobId(input.id);
		if (input.command !== undefined || input.access !== undefined) throw new Error("status and cancel take only id.");
	} else throw new Error("Unknown background command action.");
}
export interface CommandPolicy { runtimeMs: number; outputBytes: number; concurrency: number; retainedJobs: number }

function assertMainLaunch(): void {
	// Pi Subagent sets the Role tool flag for all workers and the lease for Herdr workers.
	if (process.env.PI_SUBAGENT_PROCESS_LEASE !== undefined || process.argv.some((arg) => arg === "--pi-subagent-role-tools" || arg.startsWith("--pi-subagent-role-tools="))) {
		throw new Error("Managed background command launches are Main-only. Delegated workers must use commands within their assigned runtime.");
	}
}

export class CommandManager {
	readonly root: string;
	readonly admission: CheckoutAdmission;
	readonly request: typeof requestHerdr;
	constructor(root: string, admission: CheckoutAdmission, request = requestHerdr) {
		for (const method of ["install", "guard", "restore", "release", "complete", "reserve"] as const) {
			if (typeof admission[method] !== "function") throw new Error("The active checkout coordinator cannot protect managed commands. Reload with the current Pi Mux package before command actions.");
		}
		this.root = root; this.admission = admission; this.request = request;
		admission.guard("background-commands", async (checkouts) => { await this.refresh(checkouts); });
	}
	async refresh(checkouts?: readonly string[]): Promise<Job[]> {
		const jobs = await listJobs(this.root, checkouts);
		for (const job of jobs) {
			const owner = `command:${job.spec.id}`;
			if (job.released) { this.admission.complete(owner); }
			else if (job.spec.access === "write" && !terminal(job.state)) {
				this.admission.restore(owner, job.spec.checkout);
			} else if (terminal(job.state)) { this.admission.complete(owner); }
			else { this.admission.release(owner); }
		}
		// Removed records are not proof of termination. Keep their restored ownership.
		return jobs;
	}
	async launch(input: { command: string; access: "read" | "write"; callId: string; callEntryId: string; sessionId: string; sessionFile: string | null; cwd: string; checkout: string }, policy: CommandPolicy, signal?: AbortSignal): Promise<Job> {
		assertMainLaunch();
		if (currentPlace()?.kind === "rex") throw new Error(herdrOnly("Background commands"));
		const workspaceId = process.env.HERDR_WORKSPACE_ID;
		const socketPath = process.env.HERDR_SOCKET_PATH;
		if (process.env.HERDR_ENV !== "1" || !workspaceId || !socketPath?.startsWith("/")) throw new Error("Background commands require a local Herdr pane and HERDR_SOCKET_PATH.");
		if (signal?.aborted) throw new Error("Command launch aborted before dispatch.");
		const id = randomUUID();
		const spec: JobSpec = { ...input, runtimeMs: policy.runtimeMs, outputBytes: policy.outputBytes, version: 1, id, token: randomUUID(), workspaceId, socketPath, createdAt: Date.now() };
		validateSpec(spec);
		await privateDirectory(this.root, true);
		const prepared = await waitForCommandStoreLock(this.root, signal, async () => {
			if (signal?.aborted) throw new Error("Command launch aborted before dispatch.");
			const jobs = await this.refresh();
			const duplicate = jobs.find((job) => job.spec.sessionId === input.sessionId && job.spec.callId === input.callId);
			if (duplicate) return { job: duplicate, fresh: false };
			if (jobs.filter(job => !job.pruned).length >= policy.retainedJobs) throw new Error("Command record limit reached; use /commands to inspect finished output and explicitly confirm pruning.");
			if (jobs.filter((job) => !terminal(job.state) && !job.released).length >= policy.concurrency) throw new Error("Command concurrency limit reached; wait for owned commands to stop.");
			const dir = join(this.root, id);
			const release = await this.admission.reserve(`command:${id}`, input.checkout);
			try {
				await mkdir(dir, { mode: 0o700 });
				await writePrivate(join(dir, "spec.json"), spec);
				if (input.access === "read") release();
			} catch (error) { release(); throw error; }
			return { job: await readJob(dir), fresh: true };
		});
		if (!prepared.fresh) return prepared.job;
		const { job } = prepared;
		// Once the specification exists, no transport or process outcome can cause another launch.
		try {
			if (await userReleased(job.dir, job.spec)) return await this.get(job.spec.id);
			if (signal?.aborted) throw new HerdrRequestError("aborted", "Command launch aborted before dispatch.", false);
			const response = await this.request("layout.apply", {
				workspace_id: workspaceId, focus: false,
				root: { type: "pane", cwd: input.cwd, command: ["/bin/sh", "-c", runnerLauncher, "pi-command-runner", process.execPath, runner, job.dir], env: {} },
			}, { signal });
			const layout = response.layout as { workspace_id?: unknown; tab_id?: unknown; root?: { type?: unknown; pane_id?: unknown } } | undefined;
			if (response.type !== "layout_apply" || layout?.workspace_id !== workspaceId || typeof layout.tab_id !== "string" || layout.root?.type !== "pane" || typeof layout.root.pane_id !== "string") throw new Error("Herdr did not return the exact command terminal identity.");
			await writePrivate(join(job.dir, "dispatch.json"), { id: job.spec.id, token: job.spec.token, workspaceId, tabId: layout.tab_id, paneId: layout.root.pane_id });
		} catch (error) {
			if (!await recordNonDispatch(job, error)) await writePrivate(join(job.dir, "uncertain.json"), { id: job.spec.id, token: job.spec.token });
		}
		await this.refresh([input.checkout]);
		return await readJob(job.dir);
	}
	async get(id: string): Promise<Job> { return await readJob(join(this.root, jobId(id))); }
	// A dispatched runner that never claimed its job and whose pane Herdr no longer has cannot start a shell after the seal.
	// Only Herdr's pane_not_found answer is evidence. Any other answer or transport error keeps ownership unknown.
	async sealUnstarted(job: Job): Promise<Job> {
		if (job.claim || job.nonDispatch || !job.dispatch || job.state !== "unknown") return job;
		try {
			await this.request("pane.get", { pane_id: job.dispatch.paneId }, { socketPath: job.spec.socketPath, timeoutMs: 2000 });
			return job;
		} catch (error) {
			if (!(error instanceof HerdrRequestError) || error.code !== "pane_not_found") return job;
		}
		if (!await recordRunnerNotStarted(job, job.dispatch)) return await this.get(job.spec.id);
		this.admission.complete(`command:${job.spec.id}`);
		return await this.get(job.spec.id);
	}
	async cancel(id: string, expected?: JobSpec, check: () => void = () => {}): Promise<void> {
		const dir = join(this.root, jobId(id));
		await privateDirectory(dir);
		const spec = await readPublishedSpec(this.root, dir);
		if (expected && JSON.stringify(spec) !== JSON.stringify(expected)) throw new Error("Command identity or scope changed; cancellation was not sent.");
		check();
		await cancelJob({ dir, spec }, check);
	}
	async release(spec: JobSpec, confirmed: boolean, check: () => void): Promise<void> {
		await releaseJob(join(this.root, jobId(spec.id)), spec, confirmed, check);
		// This seals admission against a recovery scan that read the old state.
		this.admission.complete(`command:${spec.id}`);
	}
	async guardRemoval<T>(checkout: string, operation: (descriptor: number) => Promise<T>): Promise<T> {
		const key = await realpath(checkout);
		return await withCommandRemovalGuard(this.root, key, async (descriptor) => {
			const release = await this.admission.reserve(`done:${randomUUID()}`, key);
			try { return await operation(descriptor); }
			finally { release(); }
		});
	}

	async recoverRemoval(checkout: string, ctx: ExtensionContext, check: () => void): Promise<boolean> {
		if (!ctx.hasUI) throw new Error("Command recovery requires a user interface; worktree removal is blocked.");
		const key = await realpath(checkout);
		const candidates = (await inventoryJobs(this.root)).filter(item => item.spec?.checkout === key && (!item.job || (!terminal(item.job.state) && !item.job.released)));
		check();
		if (!candidates.length) throw new Error("No command with verified checkout identity can be recovered here. Inspect /commands; worktree removal stays blocked.");
		for (const item of candidates) {
			const action = await selectCommandOutput(ctx, `Command ${item.spec!.id} blocks checkout removal.`, ["Keep protection", "Cancel and recheck", "Recheck proof"]);
			check();
			if (action !== "Cancel and recheck" && action !== "Recheck proof") return false;
			if (!await recoverCommand(this, item.spec!, ctx, check, action === "Cancel and recheck")) return false;
		}
		return true;
	}
}

async function recoverCommand(manager: CommandManager, spec: JobSpec, ctx: ExtensionContext, check: () => void, cancelFirst = false): Promise<boolean> {
	if (!ctx.hasUI) throw new Error("Command recovery requires a user interface; protection stays held.");
	if (cancelFirst) { await manager.cancel(spec.id, spec, check); ctx.ui.notify("Cancellation requested. This is not proof of termination.", "info"); }
	const listed = (await inventoryJobs(manager.root)).find(entry => entry.id === spec.id);
	if (listed?.job && JSON.stringify(listed.spec) === JSON.stringify(spec)) await manager.sealUnstarted(listed.job);
	const current = (await inventoryJobs(manager.root)).find(entry => entry.id === spec.id);
	check();
	if (!current?.spec || JSON.stringify(current.spec) !== JSON.stringify(spec)) throw new Error("Command identity or scope cannot be verified; protection stays held.");
	if (current.job && terminal(current.job.state)) { await manager.refresh([spec.checkout]); check(); ctx.ui.notify(`Verified completion: ${current.job.state}.`, "info"); return true; }
	if (current.job?.released) { ctx.ui.notify("released by user, termination unproved", "warning"); return true; }
	const risk = `Termination is unproved for ${spec.id}. A live command could still write. Release can permit both Pi writes and checkout removal at ${JSON.stringify(spec.checkout)}. All records and output stay saved.`;
	const confirmed = await selectCommandOutput(ctx, `Release protection despite this risk?\n${risk}`, ["No", "Yes"]);
	check();
	if (confirmed !== "Yes") return false;
	await manager.release(spec, true, check);
	ctx.ui.notify("released by user, termination unproved. A live command could still write; Pi writes and checkout removal can now proceed if no other owner blocks them.", "warning");
	return true;
}

function recovery(job: Job): string | null {
	return job.released ? terminal(job.state) ? "released by user; completion later verified" : "released by user, termination unproved" : null;
}
function age(time: number): string {
	const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000));
	return minutes < 1 ? "now" : minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
}
// Records that hold or can hold a checkout come first: unverified, then unknown, then live, then finished.
function rank(item: { job?: Job }): number {
	return !item.job ? 0 : terminal(item.job.state) || item.job.released ? 3 : item.job.state === "unknown" ? 1 : 2;
}
function summary(job: Job) {
	return { id: job.spec.id, state: job.state, recovery: recovery(job), outputPruned: job.pruned === true, access: job.spec.access, checkout: job.spec.checkout,
		sessionId: job.spec.sessionId, runnerId: job.claim?.runnerId ?? null, workspaceId: job.spec.workspaceId,
		tabId: job.claim?.tabId ?? null, paneId: job.claim?.paneId ?? null, outputPath: job.outputPath,
		exitCode: job.result?.exitCode ?? null, signal: job.result?.signal ?? null, failure: job.nonDispatch?.reason ?? job.result?.failure ?? null };
}
const summarySchema = Type.Object({
	id: Type.String(), state: Type.String(), recovery: Type.Union([Type.String(), Type.Null()]), outputPruned: Type.Boolean(), access: Type.String(), checkout: Type.String(), sessionId: Type.String(),
	runnerId: Type.Union([Type.String(), Type.Null()]), workspaceId: Type.String(), tabId: Type.Union([Type.String(), Type.Null()]),
	paneId: Type.Union([Type.String(), Type.Null()]), outputPath: Type.String(), exitCode: Type.Union([Type.Number(), Type.Null()]), failure: Type.Union([Type.String(), Type.Null()]), signal: Type.Union([Type.String(), Type.Null()]),
});

export function registerCommands(pi: ExtensionAPI): CommandManager {
	const admission = checkoutAdmission(pi);
	const manager = new CommandManager(join(extensionConfigDir("pi-herdr-tools"), "commands"), admission);
	admission.install(pi);
	const store = createHerdrToolsConfigStore();
	const reporter = registerConfigReporting(pi, [store]);
	pi.registerTool({
		name: "background_command", label: "Background command", parameters: commandParameters,
		description: "Main-only launch of an already authorized, bounded noninteractive local shell command in its own Herdr terminal; list, inspect output, or cancel it. Declare write access if it can change files, Git state, or external resources. Read access is not enforced; no sandbox. Do not detach processes or use remote or interactive jobs. Unknown launch or ownership is not permission to retry. Status and cancel remain available while checkout writes are blocked.",
		outputSchema: Type.Object({ jobs: Type.Array(summarySchema), totalJobs: Type.Number(), output: Type.Optional(Type.String()), runnerLog: Type.Optional(Type.String()) }),
		async execute(callId, input, signal, _update, ctx) {
			validateRequest(input);
			let jobs: Job[];
			let output: string | undefined, runnerLog: string | undefined;
			if (input.action === "launch") {
				assertMainLaunch();
				const loaded = store.loadSync(); reporter.report(ctx, store, loaded);
				if (loaded.status !== "ok") throw new Error("Background command config is disabled; repair it before launch.");
				const sessionId = ctx.sessionManager.getSessionId();
				const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
				// The latest assistant call entry owns direct and nested calls, even after sibling results move the leaf.
				const callEntry = ctx.sessionManager.getBranch().reverse().find((entry) => entry.type === "message" && entry.message.role === "assistant" &&
					entry.message.content.some((part) => part.type === "toolCall"));
				if (!callEntry) throw new Error("Background command launch requires its assistant tool-call entry on the current branch.");
				const cwd = await realpath(ctx.cwd);
				const checkout = await checkoutKey(pi, ctx);
				if (sessionId !== ctx.sessionManager.getSessionId() || !ctx.sessionManager.getBranch().some((entry) => entry.id === callEntry.id)) throw new Error("Command launch session or branch changed before dispatch.");
				jobs = [await manager.launch({ command: input.command!, access: input.access as "read" | "write", callId, callEntryId: callEntry.id,
					sessionId, sessionFile, cwd, checkout }, loaded.value, signal)];
			} else if (input.action === "list") jobs = await manager.refresh();
			else {
				if (input.action === "cancel") await manager.cancel(input.id!);
				const job = await manager.get(input.id!);
				jobs = [job]; output = await outputTail(job); runnerLog = await runnerLogTail(job) || undefined;
			}
			const structuredContent = { jobs: jobs.sort((a, b) => Number(terminal(a.state)) - Number(terminal(b.state)) || b.spec.createdAt - a.spec.createdAt).slice(0, 20).map(summary), totalJobs: jobs.length, ...(output === undefined ? {} : { output }), ...(runnerLog === undefined ? {} : { runnerLog }) };
			const isError = jobs.some((job) => ["failed", "cancelled", "timeout", "output_limit", "unknown"].includes(job.state));
			return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], details: undefined, structuredContent, isError };
		},
	});
	let lifecycle = 0;
	let pruning: Promise<void> | undefined;
	const pruneScanTasks = new Set<Promise<void>>();
	let pruneScan: { ctx: ExtensionContext; generation: number; sessionId: string; leaf: string | null; phase: "scanning" | "ready" | "reviewing"; eligible: Job[]; skipped: string[]; task?: Promise<void> } | undefined;
	const invalidatePruneScan = () => {
		if (!pruneScan) return;
		const scan = pruneScan;
		pruneScan = undefined;
		scan.ctx.ui.setStatus("commands-prune", undefined);
	};
	const pending = new Set<string>();
	pi.registerCommand("commands", {
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "prune", description: "Scan or review finished outputs for confirmed deletion" },
				{ value: "pruned", description: "Inspect retained receipts for deleted output" },
			];
			return items.filter(({ value }) => value.startsWith(prefix.trimStart()))
				.map((item) => ({ ...item, label: item.value, value: prefix.slice(0, prefix.length - prefix.trimStart().length) + item.value }));
		},
		description: "Inspect commands; use prune to scan or review finished outputs, or pruned to inspect receipts",
		async handler(args, ctx) {
			const showPruned = args.trim() === "pruned", batchPrune = args.trim() === "prune";
			if (args.trim() && !showPruned && !batchPrune) throw new Error("Usage: /commands [prune|pruned]");
			if (batchPrune && !ctx.hasUI) throw new Error("/commands prune requires a user interface for selection and confirmation.");
			if (batchPrune && pruning) { ctx.ui.notify("A confirmed pruning operation is still running.", "info"); return; }
			const generation = lifecycle, sessionId = ctx.sessionManager.getSessionId(), leaf = ctx.sessionManager.getLeafId();
			const check = () => {
				if (generation !== lifecycle || sessionId !== ctx.sessionManager.getSessionId() || leaf !== ctx.sessionManager.getLeafId()) {
					throw new Error("Session, branch, or command lifecycle changed; reopen /commands.");
				}
			};
			const checkPrune = (spec: JobSpec) => {
				check();
				if (!ctx.isIdle() || ctx.hasPendingMessages() || pending.has(spec.id) ||
					(spec.sessionId === sessionId && !ctx.sessionManager.getBranch().some(entry => entry.id === spec.callEntryId))) {
					throw new Error("Pruning requires an idle session, no local pending delivery or active follow-up, and the launch on the current branch.");
				}
			};
			const checkPruneScope = async (spec: JobSpec) => {
				checkPrune(spec);
				if (spec.sessionId !== sessionId) {
					try { await lstat(spec.checkout); }
					catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
						checkPrune(spec);
						return;
					}
					throw new Error("A different launching session has an existing checkout; output is preserved.");
				}
			};
			if (batchPrune) {
				if (pruneScan && (pruneScan.generation !== generation || pruneScan.sessionId !== sessionId || pruneScan.leaf !== leaf)) {
					pruneScan = undefined;
					ctx.ui.setStatus("commands-prune", undefined);
				}
				if (!pruneScan) {
					const scan = { ctx, generation, sessionId, leaf, phase: "scanning" as "scanning" | "ready" | "reviewing", eligible: [] as Job[], skipped: [] as string[], task: undefined as Promise<void> | undefined };
					pruneScan = scan;
					ctx.ui.setStatus("commands-prune", "Scanning command outputs...");
					scan.task = (async () => {
						const inventory = (await inventoryJobs(manager.root)).filter(item => !item.job?.pruned);
						for (const item of inventory) {
							check();
							if (pruneScan !== scan) return;
							try {
								if (!item.job || !terminal(item.job.state)) throw new Error("Completion is not verified.");
								await checkPruneScope(item.job.spec);
								const delivered = await readPrivate(join(item.job.dir, "delivered.json")) as { id?: unknown; runnerId?: unknown } | undefined;
								if (delivered?.id !== item.job.spec.id || delivered.runnerId !== (item.job.claim?.runnerId ?? null)) throw new Error("Completion delivery is pending or unverified.");
								scan.eligible.push(item.job);
							} catch (error) { scan.skipped.push(`${item.id ?? "Unverified record"}: ${error instanceof Error ? error.message : "Cannot verify output."}`); }
						}
						check();
						if (pruneScan !== scan) return;
						scan.phase = "ready";
						ctx.ui.setStatus("commands-prune", "Command prune ready · /commands prune");
						ctx.ui.notify("Command prune scan ready. Run /commands prune to review it. No output was deleted.", "info");
					})().catch(error => {
						if (pruneScan === scan && generation === lifecycle) ctx.ui.notify(`Command prune scan stopped: ${error instanceof Error ? error.message : "Unknown error."}`, "warning");
					}).finally(() => {
						pruneScanTasks.delete(scan.task!);
						if (pruneScan === scan && scan.phase === "scanning") { pruneScan = undefined; ctx.ui.setStatus("commands-prune", undefined); }
					});
					pruneScanTasks.add(scan.task);
					return;
				}
				const scan = pruneScan;
				if (scan.phase !== "ready") { ctx.ui.notify("Command prune scan or review is still running.", "info"); return; }
				scan.phase = "reviewing";
				const { eligible, skipped } = scan;
				try {
					if (skipped.length) ctx.ui.notify(`Skipped ${skipped.length} output(s):\n${skipped.join("\n")}`, "warning");
					if (!eligible.length) { ctx.ui.notify("No eligible finished outputs to prune.", "info"); return; }
					const selected = new Set<Job>();
					const label = (job: Job) => `${job.spec.id} (${job.state}) · ${JSON.stringify(job.outputPath)}`;
					for (;;) {
						const rows = eligible.map(job => `${selected.has(job) ? "[x]" : "[ ]"} ${label(job)}`);
						const review = `Review selection (${selected.size})`;
						const answer = await selectCommandOutput(ctx, `Prune finished outputs · ${selected.size} selected`, ["Cancel", "Select all", "Clear selection", ...rows, review], { searchable: true });
						check();
						if (!answer || answer === "Cancel") return;
						if (answer === review) break;
						if (answer === "Select all") for (const job of eligible) selected.add(job);
						else if (answer === "Clear selection") selected.clear();
						else {
							const job = eligible[rows.indexOf(answer)];
							if (job && !selected.delete(job)) selected.add(job);
						}
					}
					if (!selected.size) return;
					const chosen = eligible.filter(job => selected.has(job));
					// Keep the exact selection in scrollable rows, not an unbounded dialog title.
					for (;;) {
						const answer = await selectCommandOutput(ctx, `Delete these ${chosen.length} saved output(s)? Select an output to inspect its path.\n${pruneWarning}`,
							["Keep output", ...chosen.map(label), "Delete output despite this risk"]);
						check();
						if (!answer || answer === "Keep output") return;
						if (answer === "Delete output despite this risk") break;
						const job = chosen.find(job => label(job) === answer);
						if (job) {
							if (ctx.mode === "tui") await showCommandText(ctx, "Selected output", label(job));
							else ctx.ui.notify(`Selected output: ${label(job)}`, "info");
							check();
						}
					}
					if (pruning) { ctx.ui.notify("A confirmed pruning operation is still running.", "info"); return; }
					ctx.ui.setStatus("commands-prune", "Pruning command outputs...");
					pruning = (async () => {
						const outcomes: string[] = [];
						let removed = 0, failed = 0, retained = 0;
						for (const job of chosen) {
							try { await checkPruneScope(job.spec); }
							catch (error) { retained++; outcomes.push(`Skipped ${job.spec.id}: ${error instanceof Error ? error.message : "Eligibility could not be confirmed."}`); continue; }
							try {
								await pruneJob(job.dir, job.spec, () => checkPrune(job.spec), () => checkPruneScope(job.spec));
								removed++; outcomes.push(`Pruned ${job.spec.id}`);
							} catch (error) { failed++; outcomes.push(`Failed ${job.spec.id}: ${error instanceof Error ? error.message : "Output removal could not be confirmed."}`); }
						}
						ctx.ui.notify(`Pruned ${removed}; skipped ${retained}; failed ${failed}.\n${outcomes.join("\n")}\nUse /commands pruned to inspect retained records.`, failed || retained ? "warning" : "info");
					})().catch(error => ctx.ui.notify(`Pruning stopped: ${error instanceof Error ? error.message : "Unknown error."}`, "error"))
						.finally(() => { ctx.ui.setStatus("commands-prune", undefined); pruning = undefined; });
					return;
				} finally {
					if (pruneScan === scan) { pruneScan = undefined; if (!pruning) ctx.ui.setStatus("commands-prune", undefined); }
				}
			}
			const inventory = (await inventoryJobs(manager.root)).filter(item => showPruned ? item.job?.pruned : !item.job?.pruned)
				.sort((a, b) => rank(a) - rank(b) || (b.spec?.createdAt ?? 0) - (a.spec?.createdAt ?? 0));
			check();
			if (!ctx.hasUI) {
				process.stdout.write(JSON.stringify(inventory.map(item => item.job ? summary(item.job) : { id: item.id, category: item.category, diagnostic: item.diagnostic })) + "\n");
				return;
			}
			if (!inventory.length) { ctx.ui.notify(showPruned ? "No pruned command receipts." : "No unpruned commands. Use /commands pruned to inspect receipts.", "info"); return; }
			const rows = inventory.map((item, index) => `${index + 1}. ${item.id ?? "Unverified record"} ${item.job ? [item.job.state, recovery(item.job)].filter(Boolean).join("; ") : item.category}${item.job?.pruned ? " (output pruned)" : ""}${item.spec ? ` · ${age(item.spec.createdAt)}` : ""}`);
			const searchText = inventory.map((item, index) => `${rows[index]} ${item.spec?.command ?? ""} ${item.spec?.checkout ?? ""}`);
			const selected = await selectCommandOutput(ctx, showPruned ? "Pruned command receipts" : "Background commands", rows, { searchable: true, searchText });
			check();
			if (!selected) return;
			const item = inventory[Number(selected.split(".")[0]) - 1];
			if (!item?.spec) { ctx.ui.notify("Command identity and checkout scope cannot be verified. No cancellation, release, or pruning is permitted. Records and locks are preserved.", "error"); return; }
			const spec = item.spec, dir = join(manager.root, spec.id);
			const action = await ctx.ui.select(`${spec.id}: ${item.job?.state ?? item.category}`, ["Show output",
				...(!terminal(item.job?.state ?? "unknown") ? [...(item.job?.released ? [] : ["Cancel and recheck"]), "Recheck proof"] : []),
				...(item.job && terminal(item.job.state) && !item.job.pruned ? ["Prune finished output"] : [])]);
			check();
			if (action === "Show output") {
				const job = item.job ?? { spec, dir, state: "unknown" as const, outputPath: join(dir, "output.log") };
				const output = await outputTail(job);
				check();
				const runnerLog = await runnerLogTail(job) || undefined;
				const metadata = JSON.stringify({ ...summary(job), diagnostic: item.diagnostic, runnerLog }, null, 2);
				if (ctx.mode === "tui") await showCommandOutput(ctx, metadata, output);
				else ctx.ui.notify(`${metadata}\n${output}`, "info");
				check();
			} else if (action === "Prune finished output") {
				await checkPruneScope(spec);
				const answer = await ctx.ui.select(`Delete saved output for ${spec.id}? ${pruneWarning}`, ["Keep output", "Delete output despite this risk"]);
				await checkPruneScope(spec);
				if (answer !== "Delete output despite this risk") return;
				await pruneJob(dir, spec, () => checkPrune(spec), () => checkPruneScope(spec));
				ctx.ui.notify("Output has been pruned. The command is hidden from the default list. Use /commands pruned to inspect its retained records.", "info");
			} else if (action === "Cancel and recheck" || action === "Recheck proof") {
				await recoverCommand(manager, spec, ctx, check, action === "Cancel and recheck");
			}
		},
	});
	let context: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let scanning: Promise<void> | undefined;
	let pruneDue = 0;
	const warnings = new Set<string>();
	const report = (ctx: ExtensionContext, error: unknown, job?: Job) => {
		if (context !== ctx) return;
		const detail = recoveryDiagnostic(error) ?? (job ? `Command ${job.spec.id}: delivery (unverified_state).` : undefined);
		const key = detail && warnings.size < 3 ? detail : "generic";
		if (warnings.has(key)) return;
		warnings.add(key);
		const message = `${key === "generic" ? "Background command recovery or delivery failed." : detail} Inspect /commands and its private state directory; do not retry unknown jobs.`;
		if (ctx.hasUI) ctx.ui.notify(message, "error"); else process.stderr.write(message + "\n");
	};
	const scan = async () => {
		const ctx = context;
		if (!ctx) return;
		try {
			for (let job of await manager.refresh([await checkoutKey(pi, ctx)])) {
				if (context !== ctx) return;
				try { job = await manager.sealUnstarted(job); } catch (error) { report(ctx, error, job); continue; }
				if (!terminal(job.state) || job.spec.sessionId !== ctx.sessionManager.getSessionId()) continue;
				try { await withWorktreeLock(join(job.dir, "spec.json"), async () => {
					job = await manager.get(job.spec.id);
					if (job.pruned || !terminal(job.state)) return;
					if (context !== ctx || job.spec.sessionId !== ctx.sessionManager.getSessionId() || !ctx.isIdle() || ctx.hasPendingMessages()) return;
					const delivered = await readPrivate(join(job.dir, "delivered.json"));
					if (delivered !== undefined) {
						const value = delivered as { id?: string; runnerId?: string } | null;
						if (value?.id !== job.spec.id || value.runnerId !== (job.claim?.runnerId ?? null)) throw new Error("Foreign completion delivery record.");
					}
					const recorded = ctx.sessionManager.getEntries().some((entry) => entry.type === "custom_message" && entry.customType === completionType &&
						(entry.details as { id?: string; runnerId?: string } | undefined)?.id === job.spec.id &&
						(entry.details as { runnerId?: string | null }).runnerId === (job.claim?.runnerId ?? null));
					if (context !== ctx || job.spec.sessionId !== ctx.sessionManager.getSessionId() || !ctx.isIdle() || ctx.hasPendingMessages()) return;
					if (recorded) {
						if (delivered === undefined) await writePrivate(join(job.dir, "delivered.json"), { id: job.spec.id, runnerId: job.claim?.runnerId ?? null });
						pending.delete(job.spec.id);
						return;
					}
					if (delivered !== undefined) return;
					if (pending.has(job.spec.id) || !ctx.sessionManager.getBranch().some((entry) => entry.id === job.spec.callEntryId)) return;
					// Pi dispatches asynchronously and does not expose its completion or failure here.
					pending.add(job.spec.id);
					pi.sendMessage({ customType: completionType, content: `Background command ${job.spec.id}: ${job.state}. Output: ${job.outputPath}. Inspect the result and continue the existing request when appropriate.`, display: true, details: summary(job) }, { triggerTurn: true, deliverAs: "followUp" });
				}); } catch (error) { report(ctx, error, job); }
			}
		} catch (error) { report(ctx, error); }
		if (context !== ctx || Date.now() < pruneDue) return;
		pruneDue = Date.now() + 3_600_000;
		try {
			const loaded = store.loadSync();
			// A config issue can hide a disabled policy behind the default. Then nothing is deleted.
			if (loaded.status !== "ok" || loaded.issues.length || !loaded.value.pruneAfterDays) return;
			// A pass is short, so it does not delay completion delivery. A backlog continues after one minute.
			if (await pruneExpired(manager.root, Date.now() - loaded.value.pruneAfterDays * 86_400_000, agePruneBatch) === agePruneBatch) pruneDue = Date.now() + 60_000;
		} catch (error) { report(ctx, error); }
	};
	pi.on("session_start", async (_event, ctx) => {
		lifecycle++; invalidatePruneScan(); context = ctx;
		if (timer) clearInterval(timer);
		timer = setInterval(() => { if (!scanning) scanning = scan().finally(() => { scanning = undefined; }); }, 1000); timer.unref();
		await manager.refresh([await checkoutKey(pi, ctx)]);
	});
	pi.on("session_tree", () => { lifecycle++; invalidatePruneScan(); });
	pi.on("session_before_switch", () => { lifecycle++; invalidatePruneScan(); });
	pi.on("session_shutdown", async () => {
		lifecycle++;
		invalidatePruneScan();
		context = undefined;
		if (timer) clearInterval(timer);
		timer = undefined;
		await Promise.all([scanning, pruning, ...pruneScanTasks]);
	});
	return manager;
}
