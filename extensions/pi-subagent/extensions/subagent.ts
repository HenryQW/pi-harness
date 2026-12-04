import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { availableTaskModels, loadTaskModelsConfig, modelReference, type ProfileName, registerModelTask, registerTaskModelsConfigReporting, resolveAvailableModel, resolveConfiguredTaskRoute, type ResolvedTaskRoute, taskThinkingLevels } from "@henryqw/pi-task-models";
import { registerConfigReporting } from "@henryqw/pi-config-store";
import { capEphemeralSubagentOutput as capOutput, createEphemeralSubagentExecutor, createSubagentConfigStore, DEFAULT_SUBAGENT_CONFIG, DELEGATE_TASK, DIRECT_ROLE_TASKS, directRoleTask, findRole, formatDuration, loadRoleCatalog, prepareRoleLaunch, resolveRolePackageResources, resolveTaskRoute, ROLE_TOOL_POLICY_FLAG, type ExecutionPolicySnapshot, type Role } from "@henryqw/pi-subagent";
import { resolveExecutionPolicy } from "./config.ts";
import { captureFallbackWarning } from "./task-model-fallback.ts";
import { registerDirectAdmission } from "./admission.ts";
import { registerIsolatedExtension } from "./isolated.ts";
import { registerWorkspaceExtension } from "./workspace.ts";
import { resolveWorkspaceScope } from "../dist/workspace-scope.js";
import { directRef, registerSubagentCommand, type DirectDisplay, type DirectTask } from "./subagent-command.ts";
import { MODEL_CLASS_GUIDANCE } from "./model-class-policy.ts";
import { compactCost, compactTokens, ENTRY_STATUS_PRESENTATION, formatWorkflowResult, workerOutputForMain, type BackgroundWorkflowTransportDetails, type WorkflowTransportEntry } from "./result-transport.ts";
import { checkoutNote, DelegateTaskParameters, identifyWorkflowEntries, parseDelegateTask, runForegroundWorkflow, snapshotCheckout, writesCheckout, type CheckoutSnapshot, type ParsedWorkflow, type WorkflowEntry } from "./workflow.ts";
import { workspaceNeedsCollection } from "../dist/collection.js";
import { assertSettledDirectSession, createDirectHerdr, DirectAllocationError, directTaskReader, type DirectAllocation, type DirectHandle, type DirectTab, type DirectToolActivity, type DirectUsage } from "../dist/direct-herdr.js";
import { isProcessLeaseIdentity, processLeaseIdentity, scanProcessLease } from "../dist/process-lease.js";
import { setTimeout as sleep } from "node:timers/promises";
import { materializeTransientLaunch } from "../dist/launch-runtime.js";
import { runNativeDirect, type NativeSession } from "./direct-native.ts";
const WIDGET_KEY = "subagent-status";
const WIDGET_INTERVAL_MS = 1_000;
const MAX_WIDGET_ITEMS = 8;
const MAX_WIDGET_LINES = 6;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

type WidgetStatus = "working" | "success" | "failure";
type WidgetItem = {
	ref: string;
	role: string;
	model: string;
	thinkingLevel: string;
	taskId: string;
	name: string;
	startedAt: number;
	status: WidgetStatus;
	finishedAt?: number;
	tokens?: number;
	cost?: number;
	activity?: DirectToolActivity;
};

function roleBadge(role: string): string {
	const initial = Array.from(role)[0]!.toUpperCase();
	return `[${Array.from(initial)[0]!}]`;
}

function statusGlyph(status: WidgetStatus, spinnerIndex: number, theme: Theme): string {
	switch (status) {
		case "working": return theme.fg("accent", SPINNER_FRAMES[spinnerIndex % SPINNER_FRAMES.length]!);
		case "success": return theme.fg("success", "✓");
		case "failure": return theme.fg("error", "✗");
	}
}

function statusLabel(status: WidgetStatus): string {
	switch (status) {
		case "working": return "working";
		case "success": return "complete";
		case "failure": return "failed";
	}
}

function tokenLabel(tokens: number | undefined, cost: number | undefined): string {
	const label = tokens === undefined ? "— tok" : compactTokens(tokens);
	const price = compactCost(cost);
	return price === undefined ? label : `${label} · ${price}`;
}

function activityLabel(activity: DirectToolActivity | undefined): string | undefined {
	if (!activity) return undefined;
	const name = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 40);
	const parts: string[] = [];
	if (activity.pending.length) parts.push(`pending ${activity.pending.map(name).join(", ")}`);
	if (activity.latest?.durationMs !== undefined) {
		const ms = activity.latest.durationMs;
		parts.push(`last ${name(activity.latest.name)} ${ms < 1_000 ? `${Math.round(ms)}ms` : formatDuration(ms)} recorded`);
	}
	return parts.length ? parts.join(" · ") : undefined;
}

function renderWidgetRows(
	items: WidgetItem[],
	width: number,
	now: number,
	spinnerIndex: number,
	theme: Theme,
): string[] {
	const ordered = [...items].sort((a, b) =>
		(a.status === "failure" ? 0 : a.status === "working" ? 1 : 2)
		- (b.status === "failure" ? 0 : b.status === "working" ? 1 : 2));
	const visible = ordered.slice(0, ordered.length > MAX_WIDGET_LINES ? MAX_WIDGET_LINES - 1 : MAX_WIDGET_LINES);
	const lines = visible.map((item) => {
		const prefix = `${statusGlyph(item.status, spinnerIndex, theme)} ${theme.fg("accent", `${item.ref} ${item.role}`)} ${item.status === "working" ? "" : `${statusLabel(item.status)} · `}`;
		const metrics = [
			`${item.model}/${item.thinkingLevel}`,
			tokenLabel(item.tokens, item.cost),
			formatDuration((item.finishedAt ?? now) - item.startedAt),
		];
		const activity = activityLabel(item.activity);
		if (activity) metrics.push(activity); // Activity is the first metric removed on narrow rows.
		while (metrics.length && width - visibleWidth(prefix) - visibleWidth(` · ${metrics.join(" · ")}`) < 8) {
			if (metrics.length === 2) metrics.shift(); // Preserve measured tokens ahead of route details.
			else metrics.pop();
		}
		const suffix = metrics.length ? ` · ${theme.fg("muted", metrics.join(" · "))}` : "";
		const name = truncateToWidth(theme.fg("text", item.name), Math.max(0, width - visibleWidth(prefix) - visibleWidth(suffix)));
		return truncateToWidth(`${prefix}${name}${suffix}`, width);
	});
	const hidden = ordered.slice(visible.length);
	if (hidden.length) {
		const counts: Record<WidgetStatus, number> = { working: 0, success: 0, failure: 0 };
		for (const { status } of hidden) counts[status] += 1;
		lines.push(truncateToWidth(theme.fg("muted", [
			`… ${hidden.length} more`,
			...(["working", "success", "failure"] as const).flatMap((status) =>
				counts[status] ? [`${counts[status]} ${statusLabel(status)}`] : []),
		].join(" · ")), width));
	}
	return lines;
}

function replaceRouteModel(ctx: ExtensionContext, reference: string, route: ResolvedTaskRoute): ResolvedTaskRoute {
	const models = availableTaskModels(ctx);
	const model = resolveAvailableModel(models, reference);
	if (!model) {
		throw new Error(`Unknown delegate_task model: ${reference}. Available models: ${models.map((candidate) => modelReference(candidate)).join(", ") || "none"}.`);
	}
	const levels = taskThinkingLevels(ctx, model);
	if (!levels.includes(route.thinkingLevel)) {
		throw new Error(`delegate_task model ${modelReference(model)} cannot use route thinking ${route.thinkingLevel} in this session. Usable levels here: ${levels.join(", ") || "none"}.`);
	}
	return { model, thinkingLevel: route.thinkingLevel };
}

const DIRECT_RESULT_TYPE = "subagent-direct-result";
const DIRECT_STOP_TYPE = "subagent-direct-stopped";
const DIRECT_TAB_TYPE = "subagent-direct-tab";
const DIRECT_ALLOCATION_TYPE = "subagent-direct-allocation";
// Legacy records have no display metadata.
type DirectAllocationRecord = DirectAllocation & { taskId: string; entryId: string; failure: string; access?: "read" | "write"; display?: DirectDisplay };
// Records saved before continuation support lack turn, workspace, and checkout identity and cannot be continued.
type DirectTabRecord = Omit<DirectTab, "turn" | "workspaceId" | "cwd"> & Partial<Pick<DirectTab, "turn" | "workspaceId" | "cwd">>
	& { taskId: string; entryId: string; access?: "read" | "write"; display?: DirectDisplay };

function boundedError(error: unknown): Error {
	const message = capOutput(error instanceof Error ? error.message : String(error));
	return error instanceof Error && error.message === message ? error : new Error(message, { cause: error });
}

const READ_ACCESS_NOTICE = "Declared access: read. Do not change files, Git state, or external resources; if the task needs changes, stop and report that instead.";
const PARTIAL_OUTPUT_CHARS = 1_000;
const STOPPED_BY_USER = "Stopped by user from /subagent";

const roleSummary = (): string => {
	try {
		const { roles, errors } = loadRoleCatalog();
		return `${roles.map((role) => `${role.name}: ${role.description}${role.modelClass === undefined ? "" : ` (modelClass: ${role.modelClass})`}`).join("; ")}${errors.length ? `; ${errors.length} invalid Role file(s) excluded (see /subagent roles)` : ""}`;
	} catch (error) {
		return `configuration error: ${error instanceof Error ? error.message : String(error)}`;
	}
};

export default function subagentExtension(pi: ExtensionAPI): void {
	if (process.argv.includes(`--${ROLE_TOOL_POLICY_FLAG}`)) return;
	registerModelTask(pi, DELEGATE_TASK);
	for (const { role, ...fallback } of DIRECT_ROLE_TASKS) {
		let declaration = fallback as ReturnType<typeof directRoleTask>;
		try { declaration = directRoleTask(role); } catch { /* The config reporter handles disabled files at session start. */ }
		registerModelTask(pi, declaration);
	}
	pi.registerMessageRenderer(DIRECT_RESULT_TYPE, (message, { expanded, outputPad }, theme) => {
		const details = message.details as (BackgroundWorkflowTransportDetails & { tabs?: readonly DirectTabRecord[] }) | undefined;
		const content = typeof message.content === "string"
			? message.content
			: message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
		if (!details?.entries) return new Text(content, outputPad, 0);
		const count = details.entries.length;
		const subject = count === 1 ? "Direct subagent" : `${count} direct subagents`;
		const state = details.recovery ? "termination unverified; recovery needed" : details.outcome;
		const glyph = details.recovery ? "■" : details.outcome === "completed" ? "✓" : "✗";
		const color = details.recovery ? "warning" : details.outcome === "completed" ? "success" : "error";
		const rows = details.entries.map(({ name, role, status, summary }) => {
			const { glyph, fallback } = ENTRY_STATUS_PRESENTATION[status];
			return `${glyph} ${name} · ${role} — ${details.recovery ? fallback : summary || fallback}`;
		});
		const raw = content.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ");
		return new Text([
			theme.fg(color, `${glyph} ${subject} ${state}`),
			...rows,
			...(details.tabs?.length ? ["Recovery: /subagent (exact tabs and sessions)"] : []),
			...(expanded ? ["", raw] : []),
		].join("\n"), outputPad, 0);
	});
	const widgetItems = new Map<string, WidgetItem>();
	const tokenHandles = new Map<string, DirectHandle>();
	const samplingTokens = new Set<string>();
	const configStore = createSubagentConfigStore();
	const configReporter = registerConfigReporting(pi, [configStore]);
	const reportTaskModels = registerTaskModelsConfigReporting(pi);
	/** Report new issues before a lazy Role catalog, route, or policy read. */
	const reportConfig = (ctx: Pick<ExtensionContext, "hasUI" | "ui">): void => {
		configReporter.report(ctx, configStore, configStore.loadSync());
		reportTaskModels(ctx);
	};
	const loadedConfig = configStore.loadSync();
	// A disabled config blocks each delegation; the executor still needs finite limits.
	const initialPolicy = resolveExecutionPolicy(configStore.path, loadedConfig.status === "ok" ? loadedConfig
		: { status: "ok", source: loadedConfig.source, value: DEFAULT_SUBAGENT_CONFIG, issues: [] });
	const executorLimits = (policy: ExecutionPolicySnapshot) => ({
		maxConcurrency: policy.maxSubagents,
		maxTurns: policy.maxTurns,
		maxTokens: policy.maxTokens,
		timeout: { idleMs: policy.childIdleMs, maxMs: policy.childMaxMs },
	});
	const executor = createEphemeralSubagentExecutor(executorLimits(initialPolicy));
	// The isolated runner reads the policy lazily without a context, so each read reports through the session's.
	let latestCtx: ExtensionContext | undefined;
	const currentPolicy = (): ExecutionPolicySnapshot => {
		const loaded = configStore.loadSync();
		if (latestCtx) configReporter.report(latestCtx, configStore, loaded);
		const policy = resolveExecutionPolicy(configStore.path, loaded);
		// The executor took its limits from the defaults, which can be unlimited, so a repaired file needs a reload.
		if (loadedConfig.status === "disabled") {
			throw new Error(`${configStore.path} was disabled when the session started; run /reload to apply its execution limits.`);
		}
		return policy;
	};
	/**
	 * Before a deferred Role launch: report new issues, then revalidate so a now-disabled config blocks the child.
	 * The workflow keeps the limits that it admitted at entry (direct idle timeout and concurrency, or the durable
	 * isolated request's recorded policy); a limit change applies to the next workflow.
	 */
	const beforeRoleLaunch = (ctx: ExtensionContext): void => {
		reportConfig(ctx);
		currentPolicy();
	};
	const canWrite = (input: unknown): boolean => {
		try {
			const parsed = parseDelegateTask(input);
			return parsed.mode === "direct" && !parsed.dryRun && writesCheckout(parsed.workflow);
		} catch {
			return true;
		}
	};
	const directAdmission = registerDirectAdmission(pi, canWrite, async (input, ctx) => {
		if (!input || typeof input !== "object" || !Object.hasOwn(input, "repositories")) return [];
		const parsed = parseDelegateTask(input);
		if (parsed.mode !== "direct" || !parsed.workflow.repositories) return [];
		const scope = await resolveWorkspaceScope(ctx.cwd, parsed.workflow.repositories);
		return Object.values(scope.repositories).map(({ root }) => root);
	});
	const workspaceSurface = registerWorkspaceExtension(pi, currentPolicy);
	/** Resolve a Role's package resources and route for a direct Herdr launch. */
	const prepareDirectLaunch = async (role: Role, context: ExtensionContext, options: { modelClass?: ProfileName; model?: string }) => {
		const resources = await resolveRolePackageResources(role, context);
		const effectiveRole = { ...role, extensions: resources.extensions };
		const childContext = { ...context, modelRegistry: context.modelRegistry, scopedModels: [], isProjectTrusted: () => context.isProjectTrusted() };
		const route = prepareRoleLaunch(pi, childContext, { role: effectiveRole, task: directRoleTask(role.name),
			...(options.modelClass === undefined ? {} : { modelClass: options.modelClass }) });
		const prepared = options.model === undefined ? route : prepareRoleLaunch(pi, context, {
			role: effectiveRole, route: replaceRouteModel(childContext, options.model, route),
		});
		prepared.args.push("--no-prompt-templates", "--no-themes",
			...resources.skills.flatMap((path) => ["--skill", path]),
			...resources.prompts.flatMap((path) => ["--prompt-template", path]),
			...resources.themes.flatMap((path) => ["--theme", path]));
		return prepared;
	};
	const isolatedSurface = registerIsolatedExtension(pi, {
		executor,
		policy: initialPolicy,
		currentPolicy,
		beforeRoleLaunch,
		onFinished: (ctx) => automaticCollection(ctx),
	});
	const directTasks = new Map<string, {
		controller: AbortController; settled: Promise<void>; handles: DirectHandle[]; tabs: DirectTabRecord[];
		native?: true; nativeWrite?: true; nativeCurrent?: () => boolean; nativeDisplays?: DirectDisplay[];
		pendingResult?: (sessionId: string) => boolean;
		close?: (current: () => boolean, terminate?: boolean) => Promise<void>; closeScope?: () => boolean; allocation?: DirectAllocationRecord; recovery?: string;
		/** Saved sessions this task continues; claimed before any await so a second request cannot reuse them. */
		continues?: ReadonlySet<string>;
		/** Read workflows only: stop one running worker while siblings continue. */
		stopWorker?: { running(): string[]; stop(entryId: string, current: () => boolean): Promise<void> };
	}>();
	const sameTabs = (task: Pick<DirectTask, "tabs">, tabs: readonly DirectTabRecord[]) => task.tabs.length === tabs.length && task.tabs.every((tab, index) => {
		const saved = tabs[index]!;
		return tab.entryId === saved.entryId && tab.name === saved.name && tab.tabId === saved.tabId
			&& tab.paneId === saved.paneId && tab.sessionFile === saved.sessionFile;
	});
	let sessionEpoch = 0;
	let collectionEpoch = 0;
	let collecting: Promise<string[]> | undefined;
	let pendingCollection: (() => void) | undefined;
	pi.on("session_tree", () => { collectionEpoch++; });
	const collectTabs = async (ctx: ExtensionContext, manual: boolean, current: () => boolean): Promise<string[]> => {
		while (collecting) await collecting;
		if (!current()) return [];
		const work = async () => {
			const report: string[] = [];
			let triggered = manual;
			const workspaces = new Map<string, Promise<boolean>>();
			const eligible = (id: string) => {
				if (!workspaces.has(id)) workspaces.set(id, manual ? Promise.resolve(true) : workspaceNeedsCollection(pi, ctx.cwd, id).then((due) => { triggered ||= due; return due; }));
				return workspaces.get(id)!;
			};
			const records = ctx.sessionManager.getBranch().flatMap((entry) => entry.type === "custom" && entry.customType === DIRECT_TAB_TYPE
				? [entry.data as DirectTabRecord] : []);
			const seen = new Set<string>();
			for (const tab of records) {
				if (!current()) break;
				if (!tab.turn || !tab.workspaceId || !tab.cwd || seen.has(tab.tabId)) continue;
				seen.add(tab.tabId);
				const unowned = () => current() && !directTasks.has(tab.taskId)
					&& ![...directTasks.values()].some((task) => task.continues?.has(tab.sessionFile));
				if (!unowned() || !directAdmission.canUseRecordedTask(ctx)) continue;
				try {
					if (!await eligible(tab.workspaceId) || !unowned()) continue;
					const herdr = createDirectHerdr(pi, ctx.cwd, currentPolicy().childIdleMs);
					if (await herdr.collect(tab as DirectTab, unowned)) report.push(`${tab.tabId}: direct worker tab collected.`);
				} catch (error) { report.push(`${tab.tabId}: retained: ${boundedError(error).message}`); }
			}
			if (current()) {
				try { report.push(...await isolatedSurface.collectTabs(ctx.cwd, eligible, current)); }
				catch (error) { report.push(`Isolated tabs retained: ${boundedError(error).message}`); }
			}
			return triggered ? report : [];
		};
		collecting = work();
		try { return await collecting; } finally {
			collecting = undefined;
			const pending = pendingCollection;
			pendingCollection = undefined;
			pending?.();
		}
	};
	const automaticCollection = (ctx: ExtensionContext) => {
		if (process.env.HERDR_ENV !== "1") return;
		const epoch = sessionEpoch;
		const tree = collectionEpoch;
		const session = ctx.sessionManager.getSessionId();
		const branch = ctx.sessionManager.getBranch().map((entry) => entry.id);
		const existing = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));
		const current = () => epoch === sessionEpoch && tree === collectionEpoch && session === ctx.sessionManager.getSessionId()
			&& branch.every((id, index) => ctx.sessionManager.getBranch()[index]?.id === id)
			&& ctx.sessionManager.getBranch().slice(branch.length).every((entry) => !existing.has(entry.id));
		if (collecting) { pendingCollection = () => { if (current()) automaticCollection(ctx); }; return; }
		void collectTabs(ctx, false, current).then((report) => {
			if (current() && report.length && ctx.hasUI) ctx.ui.notify(capOutput(`Subagent Collection: closes only verified completed worker tabs.\n${report.join("\n")}`), "info");
		}).catch((error) => { if (current() && ctx.hasUI) ctx.ui.notify(`Subagent Collection failed: ${boundedError(error).message}`, "warning"); });
	};
	pi.events.on("pi-subagent:pending-result", (data) => {
		if (!data || typeof data !== "object" || !("sessionId" in data) || typeof data.sessionId !== "string"
			|| !("pending" in data) || typeof data.pending !== "boolean") return;
		const { sessionId } = data;
		if ([...directTasks.values()].some((task) => task.pendingResult?.(sessionId)) || isolatedSurface.hasPendingResult(sessionId) || workspaceSurface.hasPendingResult(sessionId)) {
			data.pending = true;
		}
	});
	// Shutdown still saves outgoing identities; only a session start defers records to its carry loop.
	let directRecordEpoch = 0;
	let directWorkflow = 0;
	/** Saved display workflow numbers anywhere in this session, by owning task. */
	const savedWorkflows = (ctx: ExtensionContext) => {
		const saved = new Map<number, string>();
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom") continue;
			if (entry.customType === "subagent-direct-native") {
				const record = entry.data as { ref?: string; taskId?: string } | undefined;
				const match = /^D([1-9]\d*)\.\d+$/.exec(record?.ref ?? "");
				if (match && record?.taskId) saved.set(Number(match[1]), record.taskId);
				continue;
			}
			if (entry.customType !== DIRECT_TAB_TYPE && entry.customType !== DIRECT_ALLOCATION_TYPE) continue;
			const record = entry.data as DirectTabRecord | undefined;
			if (record?.display) saved.set(record.display.workflow, record.taskId);
		}
		return saved;
	};
	// The in-memory counter also covers launches that have not saved a record yet.
	const nextWorkflow = (ctx: ExtensionContext) => (directWorkflow = Math.max(directWorkflow, ...savedWorkflows(ctx).keys()) + 1);
	async function closeDirect(task: Pick<DirectTask, "id" | "tabs">, current: () => boolean) {
		const local = directTasks.get(task.id);
		const closeTree = collectionEpoch;
		const owned = () => current() && closeTree === collectionEpoch && directTasks.get(task.id) === local;
		if (!owned() || !local?.close || !sameTabs(task, local.tabs)) throw new Error("Direct task ownership changed; reopen /subagent. Recorded-only tasks cannot release admission.");
		if (local.native && !local.nativeCurrent?.()) throw new Error("Native workflow scope changed.");
		if (local.native && !local.nativeWrite) {
			local.controller.abort();
			await local.settled;
			return "Native read workflow cancelled. Inspect its saved session before continuing.";
		}
		// Cancellation settles through the background finalizer; it must retain this
		// command's authority across every awaited identity/termination lookup too.
		local.closeScope = owned;
		local.controller.abort();
		await local.settled;
		// Automatic settlement may already have proved termination and released it.
		if (!current()) throw new Error("Direct task scope changed; reopen /subagent.");
		// Only this explicit Close may signal exact lease holders; automatic settlement only proves.
		if (directTasks.has(task.id)) await local.close(owned, true);
		return "All owned workers in this workflow stopped; checkout admission released. Dirty files, commits and session evidence preserved. Inspect changes before retrying work.";
	}
	const settlePrune = registerSubagentCommand(pi, {
		direct(ctx): DirectTask[] {
			const grouped = new Map<string, DirectTask & { workers: DirectDisplay[]; tabs: Array<DirectTask["tabs"][number]> }>();
			// Delivered results carry measured costs; running or undelivered workflows show none.
			const results = new Map<string, BackgroundWorkflowTransportDetails>();
			for (const entry of ctx.sessionManager.getBranch()) {
				const saved = entry.type === "custom_message" && entry.customType === DIRECT_RESULT_TYPE ? entry.details
					: entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "delegate_task" ? entry.message.details : undefined;
				const details = saved as BackgroundWorkflowTransportDetails | undefined;
				if (details?.taskId && details.outcome) results.set(details.taskId, details);
			}
			const entryCost = (taskId: string, entryId: string) => results.get(taskId)?.entries.find(({ id }) => id === entryId)?.cost;
			for (const entry of ctx.sessionManager.getEntries()) {
				if (entry.type !== "custom" || !entry.data || (entry.customType !== DIRECT_TAB_TYPE && entry.customType !== DIRECT_ALLOCATION_TYPE)) continue;
				const record = entry.data as DirectTabRecord | DirectAllocationRecord;
				// Incomplete saved evidence is reported by the journal row, not treated as a tab.
				const fields = entry.customType === DIRECT_TAB_TYPE ? ["taskId", "entryId", "name", "tabId", "paneId", "sessionFile"] : ["taskId", "label", "failure"];
				if (fields.some((key) => typeof (record as any)[key] !== "string")) continue;
				const local = directTasks.get(record.taskId);
				let task = grouped.get(record.taskId);
				if (!task) grouped.set(record.taskId, task = { id: record.taskId, name: record.taskId,
					status: local?.recovery ? "admission retained" : local ? "observed locally"
						// A recovery result did not prove worker termination, so it stays visible for recovery.
						: results.get(record.taskId)?.recovery ? "needs attention: worker termination unproved"
						: results.get(record.taskId)?.outcome ?? "recorded only; not proof of running or completion",
					...(results.get(record.taskId)?.cost === undefined ? {} : { cost: results.get(record.taskId)!.cost }),
					...(local?.recovery ? { recovery: local.recovery } : {}), canClose: Boolean(local?.close),
					...(local?.stopWorker ? { stoppable: local.stopWorker.running() } : {}), workers: [], tabs: [] });
				const { display } = record;
				if (display && !task.workers.some(({ worker }) => worker === display.worker)) task.workers.push(display);
				if (entry.customType === DIRECT_ALLOCATION_TYPE) {
					const { label, failure } = record as DirectAllocationRecord;
					if (!display) task.name = label;
					task.status = "allocation unverified; admission retained";
					task.recovery = failure;
					task.canClose = false;
				} else if (!task.tabs.some(({ tabId }) => tabId === record.tabId)) {
					const { entryId, name, tabId, paneId, sessionFile } = record as DirectTabRecord;
					const cost = entryCost(record.taskId, entryId);
					task.tabs.push({ entryId, name, tabId, paneId, sessionFile, ...(display ? { display } : {}), ...(cost === undefined ? {} : { cost }) });
				}
			}
			// Local ownership must remain visible even when its first tab write failed.
			for (const [id, local] of directTasks) {
				const task: NonNullable<ReturnType<typeof grouped.get>> = grouped.get(id) ?? { id, name: id, status: "observed locally", workers: [], tabs: [] };
				Object.assign(task, { status: local.allocation ? "allocation unverified; admission retained locally" : local.recovery ? "admission retained locally" : "observed locally", recovery: local.recovery,
					canClose: Boolean(local.close) && !local.allocation, tabs: [...local.tabs], workers: local.nativeDisplays ?? [...local.tabs, ...(local.allocation ? [local.allocation] : [])].flatMap(({ display }) => display ? [display] : []) });
				grouped.set(id, task);
			}
			const inventory = directAdmission.inventory(ctx);
			for (const record of inventory.records) {
				const task: NonNullable<ReturnType<typeof grouped.get>> = grouped.get(record.taskId) ?? { id: record.taskId, name: record.taskId, status: "", workers: [], tabs: [] };
				const local = directTasks.has(record.taskId);
				task.status = record.state === "held" ? local ? directTasks.get(record.taskId)!.allocation ? "allocation unverified; admission retained locally" : "admission retained locally" : "recovered admission retained"
					: "protection released by user; termination unproved";
				task.admission = { identity: `${record.sessionId}/${record.taskId}/${record.token}`, checkouts: record.checkouts,
					evidence: directAdmission.evidence(record, ctx), proof: directAdmission.hasProof(record, ctx),
					canRecover: record.state === "held" && !local && !inventory.failure };
				task.recovery = record.state === "released" ? "A worker may still change these checkouts. Inspect changes before new work."
					: local ? task.recovery ?? "Use local Close; saved records do not replace local authority."
					: task.admission.proof ? record.proof === "not-dispatched" ? "Saved proof: no external effect was dispatched."
						: "Saved proof: the local owner proved every effect stopped before release failed."
					: "Complete termination proof is unavailable. Saved records cannot stop workers. Only a warned human release can waive protection.";
				grouped.set(record.taskId, task);
			}
			if (inventory.failure) grouped.set("journal-failure", { id: "journal-failure", name: "Direct admission journal", status: "admission recovery blocked",
				recovery: `${inventory.failure} Reservation identity or scope may be unknown. Restore authoritative evidence; no session-wide waiver is available.`, workers: [], tabs: [] });
			for (const task of grouped.values()) task.workers.sort((a, b) => a.worker - b.worker);
			return [...grouped.values()];
		},
		async recoverDirect(task, ctx, current) {
			if (!ctx.hasUI || !current() || directTasks.has(task.id) || !task.admission?.canRecover) throw new Error("Use local Close for owned tasks; recovered release requires the current interactive session.");
			const record = directAdmission.inventory(ctx).records.find(({ taskId }) => taskId === task.id);
			if (!record || `${record.sessionId}/${record.taskId}/${record.token}` !== task.admission.identity) throw new Error("Direct reservation changed; reopen /subagent.");
			const owned = () => current() && !directTasks.has(task.id);
			const claim = directAdmission.claim(record, ctx, owned);
			try {
				const review = `Reservation: ${task.admission.identity}\nComplete checkout set:\n${record.checkouts.join("\n")}\nSaved resources:\n${directAdmission.evidence(record, ctx)}\n${task.recovery ?? ""}`;
				const proof = directAdmission.hasProof(record, ctx);
				if (proof) {
					if (!await ctx.ui.confirm("Release protection from saved proof", `${review}\nNo worker will be stopped, replayed, or deleted. Release this exact reservation?`) || !owned()) return "Protection retained.";
					claim.release("proved");
					return "Saved proof accepted; exact checkout reservation released. Files, commits and session evidence preserved.";
				}
				const warning = "Release protection despite unproved termination";
				const choice = await ctx.ui.select(`${review}\nA worker may still change ANY listed checkout. This does not stop workers or prove termination.`, ["Keep protection", warning]);
				if (!owned() || choice !== warning) return "Protection retained.";
				const typed = await ctx.ui.input(`Type the exact reservation identity to accept this risk: ${task.admission.identity}`);
				if (!owned() || typed !== task.admission.identity) return "Protection retained; identity confirmation did not match.";
				claim.release("user-unproved", typed);
				return "Protection released by user; worker termination remains unproved. A worker may still change any listed checkout. Inspect changes before new work. All evidence preserved.";
			} finally { claim.close(); }
		},
		closeDirect: (task, current) => closeDirect(task, current),
		async stopDirect(task, entryId, current) {
			const local = directTasks.get(task.id);
			if (!current() || !local?.stopWorker || !sameTabs(task, local.tabs)) throw new Error("Direct task ownership changed; reopen /subagent.");
			await local.stopWorker.stop(entryId, current);
			return "Worker stopped; pane absence and empty lease scans proved. Other workers continue; Main receives one result when the workflow finishes.";
		},
		async collect(ctx, current) {
			const report = await collectTabs(ctx, true, current);
			return capOutput(`Subagent Collection: closes only verified completed worker tabs.\n${report.length ? report.join("\n") : "No eligible tabs to close."}\nSessions, worktrees, candidates, and recovery evidence kept. Worktree deletion requires separate review and confirmation.`);
		},
		isolated: isolatedSurface.inventory,
		recover: (cwd) => isolatedSurface.recover(cwd),
		prunePlan: (cwd, current, progress) => isolatedSurface.prunePlan(cwd, current, progress),
		discardPlan: (cwd, request) => isolatedSurface.discardPlan(cwd, request),
		discard: (cwd, plan, current) => isolatedSurface.discard(cwd, plan, current),
		prune: (cwd, items, allowIgnored, force, current, progress) => isolatedSurface.prune(cwd, items, allowIgnored, force, current, progress),
		async inspectInTab(root, id, ctx, current) {
			const notices = await isolatedSurface.inspect(root, id);
			if (!current()) throw new Error("Session or branch changed before status inspection.");
			const snapshot = notices.join("\n");
			if (Buffer.byteLength(snapshot, "utf8") > 32_000) throw new Error("Status exceeds the 32 KiB inspection limit; use subagent_status for exact evidence.");
			reportConfig(ctx);
			const role = findRole(loadRoleCatalog(), "scout");
			const controller = new AbortController();
			const reportFallback = captureFallbackWarning(pi, ctx, current, controller.signal);
			const prepared = await prepareDirectLaunch(role, ctx, { modelClass: "fast" });
			const herdr = createDirectHerdr(pi, ctx.cwd, currentPolicy().childIdleMs);
			const taskId = `inspect-${id}-${randomUUID()}`;
			const display: DirectDisplay = { workflow: nextWorkflow(ctx), worker: 1, workers: 1, title: `Inspect ${id}`, role: role.name };
			const recordEpoch = directRecordEpoch;
			const handles: DirectHandle[] = [];
			const tabs: DirectTabRecord[] = [];
			let resolveSettled!: () => void;
			const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
			directTasks.set(taskId, { controller, settled, handles, tabs });
			try {
				const transient = await materializeTransientLaunch({ launch: prepared, prompt: prepared.systemPrompt,
					promptArgIndex: prepared.promptArgIndex }, controller.signal);
				let handle: DirectHandle;
				try {
					handle = await herdr.start(
						{ ...prepared, args: [...transient.launch.args] }, `i-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
						`${directRef(display)} ${display.title}`, `Analyze this saved, read-only status snapshot for request ${id}. Summarize blockers and safe next decisions; do not infer missing evidence. The subagent_status tool in Main remains authoritative for exact action identities.\n\n${READ_ACCESS_NOTICE}\n\n${snapshot}`,
						controller.signal, (tab) => {
							const record = { taskId, entryId: id, access: "read" as const, display, ...tab };
							if (recordEpoch === directRecordEpoch) pi.appendEntry(DIRECT_TAB_TYPE, record);
							tabs.push(record);
						});
				} catch (error) {
					throw new Error(`${error instanceof Error ? error.message : String(error)}. Inspection Role prompt retained at ${transient.launch.args[prepared.promptArgIndex + 1]} after uncertain start.`, { cause: error });
				}
				handles.push(handle);
				await transient.cleanup();
				if (!current() || controller.signal.aborted) {
					await handle.cancel();
					throw new Error(`Session changed during inspection launch; inspect Herdr tab ${handle.tabId}.`);
				}
				if (prepared.fallback) reportFallback(prepared.fallback);
				return { ref: directRef(display), tabId: handle.tabId, name: handle.name, sessionFile: handle.sessionFile };
			} finally {
				directTasks.delete(taskId);
				resolveSettled();
			}
		},
		roles(ctx) {
			const message = (error: unknown) => error instanceof Error ? error.message : String(error);
			let catalog: ReturnType<typeof loadRoleCatalog>;
			reportConfig(ctx);
			try { catalog = loadRoleCatalog(); } catch (error) { return { unavailable: message(error) }; }
			const roles = catalog.roles.map((role) => {
				let route: { model: string; thinking: string } | { error: string };
				try {
					const child = { scopedModels: [], modelRegistry: ctx.modelRegistry };
					const resolved = role.modelClass === undefined ? resolveConfiguredTaskRoute(child, directRoleTask(role.name)) : resolveTaskRoute(child, role.modelClass);
					route = { model: modelReference(resolved.model), thinking: resolved.thinkingLevel };
				} catch (error) { route = { error: message(error) }; }
				return { name: role.name, source: catalog.sources.get(role.name)!, modelClass: role.modelClass, route,
					tools: role.tools, extensions: role.extensions, skills: role.skills, mcps: role.mcps ?? [] };
			});
			return { roles, errors: catalog.errors.map((error) => error.message) };
		},
		canFollowup: (root, id, task) => isolatedSurface.canFollowup(root, id, task),
		enqueue: (root, id, task, text, current) => isolatedSurface.enqueue(root, id, task, text, current),
		drain: (root, id, task, current) => isolatedSurface.drain(root, id, task, current),
		epoch: () => sessionEpoch,
	});
	let widgetInstalled = false;
	let widgetTimer: ReturnType<typeof setInterval> | undefined;
	let spinnerIndex = 0;
	let widgetTicks = 0;
	let activeTui: TUI | undefined;
	const stopWidgetTimer = () => {
		if (!widgetTimer) return;
		clearInterval(widgetTimer);
		widgetTimer = undefined;
	};

	const requestWidgetRender = () => activeTui?.requestRender();

	const startWidgetTimer = () => {
		if (widgetTimer) return;
		widgetTimer = setInterval(() => {
			spinnerIndex = (spinnerIndex + 1) % SPINNER_FRAMES.length;
			requestWidgetRender();
			if (++widgetTicks % 2 !== 0) return;
			for (const [id, handle] of tokenHandles) {
				if (samplingTokens.has(id)) continue;
				samplingTokens.add(id);
				void handle.usage().then(({ tokens, cost }) => {
					const item = widgetItems.get(id);
					if (item?.status === "working" && tokenHandles.get(id) === handle) {
						item.tokens = tokens;
						item.cost = cost;
						item.activity = handle.activity;
						requestWidgetRender();
					}
				}).catch(() => { /* Usage is optional; never interrupt work for telemetry. */ })
					.finally(() => samplingTokens.delete(id));
			}
		}, WIDGET_INTERVAL_MS);
		widgetTimer.unref();
	};

	const ensureWidget = (ctx: ExtensionContext) => {
		if (!ctx.hasUI || widgetInstalled) return;
		widgetInstalled = true;
		ctx.ui.setWidget(WIDGET_KEY, (tui, theme): Component => {
			activeTui = tui;
			return {
				invalidate() {},
				render: (width) => renderWidgetRows([...widgetItems.values()], width, Date.now(), spinnerIndex, theme),
			};
		});
	};

	const startWidgetItem = (
		id: string,
		taskId: string,
		display: DirectDisplay,
		model: string,
		thinkingLevel: string | undefined,
		ctx: ExtensionContext,
	) => {
		if (!ctx.hasUI) return;
		ensureWidget(ctx);
		if (!widgetItems.has(id) && widgetItems.size >= MAX_WIDGET_ITEMS) {
			for (const [oldestId, item] of widgetItems) {
				if (item.status === "working" || item.taskId === taskId) continue;
				widgetItems.delete(oldestId);
				if (widgetItems.size < MAX_WIDGET_ITEMS) break;
			}
		}
		widgetItems.set(id, {
			ref: directRef(display),
			role: roleBadge(display.role),
			model,
			thinkingLevel: thinkingLevel ?? "default",
			taskId,
			name: display.title,
			startedAt: Date.now(),
			status: "working",
		});
		startWidgetTimer();
		requestWidgetRender();
	};

	const finishWidgetItem = (id: string, status: Exclude<WidgetStatus, "working">) => {
		const item = widgetItems.get(id);
		if (!item) return;
		tokenHandles.delete(id);
		item.status = status;
		item.finishedAt = Date.now();
		if (![...widgetItems.values()].some(({ status }) => status === "working")) stopWidgetTimer();
		requestWidgetRender();
	};

	pi.on("session_start", async (_event, ctx) => {
		sessionEpoch += 1;
		directRecordEpoch += 1;
		// Numbers are session-local; saved records rebuild the next number.
		directWorkflow = 0;
		if (latestCtx) {
			const previous = [...directTasks.values()];
			for (const { controller, handles } of previous) {
				controller.abort();
				await Promise.allSettled(handles.map((handle) => handle.cancel()));
			}
			await Promise.allSettled(previous.map(({ settled }) => settled));
			// A switch discards the old session's ordinary follow-up. Carry exact
			// recovery identities into the new branch as well as the original one.
			const branch = ctx.sessionManager.getBranch();
			const recorded = new Set(branch.flatMap((entry) =>
				entry.type === "custom" && entry.customType === DIRECT_TAB_TYPE && entry.data
					? [(entry.data as DirectTabRecord).tabId] : []));
			for (const local of previous) {
				const carryAllocation = local.allocation && !branch.some((entry) => entry.type === "custom"
					&& entry.customType === DIRECT_ALLOCATION_TYPE && (entry.data as DirectAllocationRecord)?.taskId === local.allocation!.taskId);
				const records = [...local.tabs, ...(local.allocation ? [local.allocation] : [])];
				const display = records.find((record) => record.display)?.display;
				const owner = display && savedWorkflows(ctx).get(display.workflow);
				if (owner !== undefined && owner !== records[0]!.taskId) {
					// Another workflow owns this number here; renumber display only, never exact identity.
					const workflow = nextWorkflow(ctx);
					const renumber = <T extends DirectTabRecord | DirectAllocationRecord>(record: T): T =>
						record.display ? { ...record, display: { ...record.display, workflow } } : record;
					local.tabs.splice(0, local.tabs.length, ...local.tabs.map(renumber));
					if (local.allocation) local.allocation = renumber(local.allocation);
				}
				if (carryAllocation) pi.appendEntry(DIRECT_ALLOCATION_TYPE, local.allocation);
				for (const tab of local.tabs) {
					if (!recorded.has(tab.tabId)) {
						pi.appendEntry(DIRECT_TAB_TYPE, tab);
						recorded.add(tab.tabId);
					}
				}
			}
		}
		latestCtx = ctx;
		ensureWidget(ctx);
		try {
			if (loadTaskModelsConfig().source === "missing") {
				ctx.ui.notify("Task model config is missing; run /task-models to configure it.", "warning");
			}
		} catch {
			// A disabled shared config throws; the task-models config reporter already shows the path and the problems.
		}
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		stopWidgetTimer();
		widgetItems.clear();
		tokenHandles.clear();
		samplingTokens.clear();
		activeTui = undefined;
		widgetInstalled = false;
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
		// Invalidate ordinary outcomes, abort children, then let preserved isolated
		// work report into the outgoing session before Pi tears it down.
		sessionEpoch += 1;
		const tasks = [...directTasks.values()];
		for (const { controller, handles } of tasks) {
			controller.abort();
			await Promise.allSettled(handles.map((handle) => handle.cancel()));
		}
		await Promise.allSettled(tasks.map(({ settled }) => settled));
		await settlePrune();
		// Unproved workers keep their local ownership and admission across a session switch.
	});
	// btw-style context refresh: model_select carries the new model on the event,
	// agent_settled delivers the freshest full context after each turn.
	pi.on("input", (event) => {
		if (event.source === "extension") return;
		for (const [id, item] of widgetItems) {
			if (item.status !== "working") widgetItems.delete(id);
		}
		requestWidgetRender();
	});
	pi.on("model_select", (event, ctx) => {
		latestCtx = { ...ctx, model: event.model } as ExtensionContext;
	});
	pi.on("agent_settled", (_event, ctx) => {
		latestCtx = ctx;
		automaticCollection(ctx);
	});

	const directResult = (
		taskId: string,
		ref: string,
		mode: ParsedWorkflow["mode"],
		entries: readonly WorkflowTransportEntry[],
		tabs: readonly DirectTabRecord[],
		recovery?: string,
	) => {
		const transport = formatWorkflowResult(mode, entries);
		const outcome: BackgroundWorkflowTransportDetails["outcome"] = transport.failed || recovery ? "failed" : "completed";
		const content = [workerOutputForMain(transport.text), ...(recovery ? [`Worker termination unproved; ownership retained (write requests also keep checkout admission): ${recovery}. Open /subagent, select ${ref} (${taskId}), and follow its recovery guidance (Close/cancel-and-release of all its owned workers only when offered); never blindly retry work.`] : []), ...(tabs.length ? ["Recovery (also available via /subagent):", ...tabs.map(({ taskId, entryId, name, tabId, paneId, sessionFile, display }) =>
			`- ${display ? `${directRef(display)} · ` : ""}${taskId} · ${entryId} · tab ${tabId} · pane ${paneId} · agent ${name} · session ${sessionFile}`)] : [])].join("\n");
		const details: BackgroundWorkflowTransportDetails & { tabs: readonly DirectTabRecord[] } = {
			...transport.details,
			taskId,
			outcome,
			...(recovery ? { recovery: true as const } : {}),
			tabs: [...tabs],
		};
		return { customType: DIRECT_RESULT_TYPE, content, display: true, details };
	};

	const sendDirect = (result: ReturnType<typeof directResult>): void => {
		try {
			pi.sendMessage(result, { triggerTurn: true, deliverAs: "followUp" });
		} catch (error) {
			// Delivery can disappear during teardown; only an active UI gets a visible failure.
			if (latestCtx?.hasUI) {
				latestCtx.ui.notify(boundedError(new Error(
					`Direct workflow ${result.details.taskId} result delivery failed: ${error instanceof Error ? error.message : String(error)}`,
				)).message, "error");
			}
		}
	};

	/** Dry run of a direct launch: the same checks, then a bounded plan; no tab, record, admission, or follow-up. */
	const provedStopped = (source: DirectTabRecord, ctx: ExtensionContext) => ctx.sessionManager.getBranch().some((entry) => {
		if (entry.type !== "custom" || entry.customType !== DIRECT_STOP_TYPE) return false;
		const saved = entry.data as Partial<DirectTabRecord> | undefined;
		return saved?.turn === source.turn && saved?.taskId === source.taskId && saved?.entryId === source.entryId;
	});
	const planDirect = async (workflow: ParsedWorkflow, sources: ReadonlyMap<number, DirectTabRecord & { turn: string }>, cwd: string, ctx: ExtensionContext) => {
		for (const [index, source] of sources) {
			try { await assertSettledDirectSession(source.sessionFile, source.turn, provedStopped(source, ctx)); } catch (error) {
				throw boundedError(new Error(`Cannot continue ${workflow.delegations[index]!.continueFrom}: ${error instanceof Error ? error.message : String(error)}.`, { cause: error }));
			}
		}
		const catalog = loadRoleCatalog();
		const entries = [];
		for (const [index, delegation] of workflow.delegations.entries()) {
			const { role, name, access, continueFrom, modelClass, model } = delegation;
			let prepared: Awaited<ReturnType<typeof prepareDirectLaunch>>;
			try {
				prepared = await prepareDirectLaunch(findRole(catalog, role), ctx, {
					...(modelClass === undefined ? {} : { modelClass }), ...(model === undefined ? {} : { model }) });
				// A chain packet is checked without {previous}; the full packet is known only at launch.
				directTaskReader(workflow.mode === "chain" ? delegation.task.replaceAll("{previous}", "") : delegation.task, prepared.tools);
			} catch (error) { throw boundedError(error); }
			entries.push({ index, name, role, access, model: modelReference(prepared.model), thinkingLevel: prepared.thinkingLevel,
				...(continueFrom === undefined ? {} : { continueFrom }), ...(workflow.mode === "chain" && index ? { after: index } : {}) });
		}
		const writes = writesCheckout(workflow);
		const notChecked = [
			"checkout admission: a dry run takes none",
			...(sources.size ? ["stop of each continued agent: it closes its Herdr pane"] : []),
			...(workflow.mode === "chain" ? ["task packet reader after {previous} substitution: the previous answer is unknown"] : []),
			"Herdr tab creation and agent start",
		];
		const text = [
			`Dry run passed: direct ${workflow.mode} request with ${entries.length} task(s) in ${cwd}. No Herdr tab, session record, checkout admission, or follow-up was created.`,
			...entries.map((entry) => `${entry.index + 1}. ${entry.name} · ${entry.role} · ${entry.model} · thinking ${entry.thinkingLevel} · access ${entry.access}${entry.access === "write" ? " (JSON completion required)" : ""}${entry.after ? ` · after ${entry.after}` : ""}${entry.continueFrom ? ` · continues ${entry.continueFrom}` : ""}`),
			writes ? "Write request: tasks would run serially and reserve this checkout until owned workers are proved stopped."
				: "Read request: tasks would run concurrently without checkout admission.",
			...notChecked.map((reason) => `Not checked: ${reason}.`),
		].join("\n");
		return {
			content: [{ type: "text" as const, text: capOutput(text) }],
			details: { dryRun: true, mode: workflow.mode, cwd, entries, notChecked },
		};
	};

	const nativeSessionClaims = new Set<string>();
	// Saved turns alone cannot prove that a native Pi process exited after Main restarted.
	const nativeCompletedTurns = new Map<string, NativeSession>();
	/** Native direct work shares the executor and result transport, without inventing Herdr identities. */
	const executeNativeDirect = async (toolCallId: string, workflow: ParsedWorkflow, dryRun: boolean | undefined, signal: AbortSignal | undefined, ctx: ExtensionContext) => {
		const writes = writesCheckout(workflow);
		const selected = workflow.repositories ? await resolveWorkspaceScope(ctx.cwd, workflow.repositories, signal) : undefined;
		const catalog = loadRoleCatalog();
		for (const delegation of workflow.delegations) findRole(catalog, delegation.role);
		const policy = currentPolicy();
		const sources = new Map<number, NativeSession>();
		const records = ctx.sessionManager.getBranch().flatMap((entry) => entry.type === "custom" && entry.customType === "subagent-direct-native" && entry.data ? [entry.data as NativeSession & { ref: string }] : []);
		for (const [index, delegation] of workflow.delegations.entries()) {
			if (delegation.continueFrom === undefined) continue;
			const matches = records.filter(({ ref }) => ref === delegation.continueFrom);
			if (matches.length !== 1) throw new Error(`Cannot continue ${delegation.continueFrom}: expected one native worker on this session branch.`);
			const source = matches[0]!;
			if (source.role !== delegation.role || source.cwd !== ctx.cwd || !isProcessLeaseIdentity(source.leaseIdentity)) throw new Error(`Cannot continue ${delegation.continueFrom}: Role, checkout, or process lease identity differs.`);
			const observed = nativeCompletedTurns.get(`${source.sessionFile}\0${source.turn}`);
			if (!observed || !isDeepStrictEqual(observed, { sessionFile: source.sessionFile, leasePath: source.leasePath, leaseIdentity: source.leaseIdentity, turn: source.turn, cwd: source.cwd, role: source.role })) throw new Error(`Cannot continue ${delegation.continueFrom}: this Pi process did not observe the exact worker exit and lease. Start a fresh read task.`);
			if (nativeSessionClaims.has(source.sessionFile) || [...sources.values()].some((item) => item.sessionFile === source.sessionFile)) throw new Error(`Cannot continue ${delegation.continueFrom}: its native session is already in use.`);
			sources.set(index, source);
		}
		const verifySource = async (source: NativeSession) => {
			await assertSettledDirectSession(source.sessionFile, source.turn, true);
			const scan = async () => {
				await processLeaseIdentity(source.leasePath, source.leaseIdentity);
				const holders = await scanProcessLease(source.leasePath, (args) => pi.exec("lsof", args, { cwd: ctx.cwd, timeout: 3_000 }));
				await processLeaseIdentity(source.leasePath, source.leaseIdentity);
				if (holders.length) throw new Error(`Native worker lease still has process holders: ${holders.join(", ")}.`);
			};
			await scan();
			await sleep(50, undefined, { signal });
			await scan();
		};
		if (dryRun) for (const source of sources.values()) await verifySource(source);
		if (dryRun) {
			const plans = [];
			for (const delegation of workflow.delegations) {
				const prepared = await prepareDirectLaunch(findRole(catalog, delegation.role), latestCtx ?? ctx, delegation);
				directTaskReader(delegation.task.replaceAll("{previous}", ""), prepared.tools);
				plans.push({ name: delegation.name, role: delegation.role, access: delegation.access, model: modelReference(prepared.model), thinkingLevel: prepared.thinkingLevel });
			}
			return { content: [{ type: "text" as const, text: capOutput(`Dry run passed: native direct ${workflow.mode} ${writes ? "write" : "read"} request. No worker or session was created.\n${plans.map((plan) => `${plan.name} · ${plan.role} · ${plan.model} · thinking ${plan.thinkingLevel}`).join("\n")}\nNot checked: process launch, exact answer, and chain packets after substitution.`) }], details: { dryRun: true, mode: workflow.mode, entries: plans } };
		}
		const workflowExecutor = executor.withLimits(executorLimits(policy));
		const entries = identifyWorkflowEntries(toolCallId, workflow);
		const states = new Map<string, WorkflowTransportEntry>(entries.map(({ id, index, delegation }) => [id, { id, index, role: delegation.role, name: delegation.name, status: "pending" }]));
		const sessions = new Map<string, NativeSession>();
		const stopped = new Set<string>();
		const taskId = `direct-${randomUUID()}`;
		const workflowNumber = nextWorkflow(ctx);
		const ref = `D${workflowNumber}`;
		const nativeDisplays = entries.map(({ index, delegation }) => ({ workflow: workflowNumber, worker: index + 1, workers: entries.length, title: delegation.name, role: delegation.role }));
		const epoch = sessionEpoch;
		const tree = collectionEpoch;
		const sessionId = ctx.sessionManager.getSessionId();
		const controller = new AbortController();
		const inline = workflow.wait === true || ctx.mode === "print" || ctx.mode === "json";
		let resolveSettled!: () => void;
		const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
		const releaseAdmission = writes ? directAdmission.hold(toolCallId, taskId, ctx) : undefined;
		const local: NonNullable<ReturnType<typeof directTasks.get>> = { controller, settled, handles: [], tabs: [], native: true, nativeDisplays,
			...(writes ? { nativeWrite: true as const } : {}), close: async () => {} };
		for (const source of sources.values()) nativeSessionClaims.add(source.sessionFile);
		const current = () => epoch === sessionEpoch && tree === collectionEpoch && ctx.sessionManager.getSessionId() === sessionId;
		const launchBranch = ctx.sessionManager.getBranch().map(({ id }) => id);
		const pendingEvidence = new Map<string, { taskId: string; entryId: string; ref: string } & NativeSession>();
		local.nativeCurrent = () => {
			if (epoch !== sessionEpoch || ctx.sessionManager.getSessionId() !== sessionId) return false;
			const branch = ctx.sessionManager.getBranch();
			if (!launchBranch.every((id, index) => branch[index]?.id === id)) return false;
			if (!sessions.size) return tree === collectionEpoch;
			return [...sessions].every(([id, session]) => pendingEvidence.has(id) ? tree === collectionEpoch : branch.some((e) => {
				if (e.type !== "custom" || e.customType !== "subagent-direct-native") return false;
				const data = e.data as NativeSession & {taskId: string; entryId: string};
				return data?.taskId === taskId && data.entryId === id && data.turn === session.turn && data.sessionFile === session.sessionFile;
			}));
		};
		local.pendingResult = (id) => !inline && !controller.signal.aborted && current() && id === sessionId;
		const prove = async (session: NativeSession, scope: () => boolean, terminate = false) => {
			const requireScope = () => { if (!scope()) throw new Error("Native writer scope changed; admission retained."); };
			if (!stopped.has(`${session.sessionFile}\0${session.turn}`)) throw new Error("Native Pi exit was not observed; admission retained.");
			const scan = async (pid?: number) => {
				requireScope();
				await processLeaseIdentity(session.leasePath, session.leaseIdentity);
				const holders = await scanProcessLease(session.leasePath, (args) => pi.exec("lsof", args, { cwd: ctx.cwd, timeout: 3_000 }), pid);
				await processLeaseIdentity(session.leasePath, session.leaseIdentity);
				requireScope();
				return holders;
			};
			let holders = await scan();
			if (terminate) for (const [signal, delay] of [["SIGTERM", 250], ["SIGKILL", 100]] as const) {
				if (!holders.length) break;
				for (const pid of holders) {
					if (!(await scan(pid)).includes(pid)) continue;
					requireScope();
					try { process.kill(pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
				}
				await sleep(delay);
				holders = await scan();
			}
			if (holders.length) throw new Error(`Native worker lease still has process holders: ${holders.join(", ")}.`);
			await sleep(50);
			if ((await scan()).length) throw new Error("Native worker lease did not remain empty for two consecutive scans.");
			requireScope();
		};
		local.close = async (scope, terminate = false) => {
			const owned = () => scope() && (local.closeScope?.() ?? true) && local.nativeCurrent!() && directTasks.get(taskId) === local;
			try {
				for (const [id, session] of sessions) {
					const evidence = pendingEvidence.get(id);
					if (evidence) {
						if (!owned()) throw new Error("Native workflow scope changed before saving pre-launch evidence.");
						const saved = ctx.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "subagent-direct-native" && isDeepStrictEqual(entry.data, evidence));
						if (!saved) pi.appendEntry("subagent-direct-native", evidence);
					} else await prove(session, owned, terminate);
				}
				if (!owned()) throw new Error("Native writer scope changed; admission retained.");
				releaseAdmission?.();
				for (const source of sources.values()) nativeSessionClaims.delete(source.sessionFile);
				for (const session of sessions.values()) nativeSessionClaims.delete(session.sessionFile);
				directTasks.delete(taskId);
			} catch (error) { local.recovery = boundedError(error).message; throw error; }
		};
		directTasks.set(taskId, local);
		const answerBytes = Math.floor(4 * 1024 / entries.length);
		const result = () => {
			const formatted = directResult(taskId, ref, workflow.mode, [...states.values()], [], local.recovery);
			const evidence = [...sessions].map(([id, session]) => `- ${directRef(nativeDisplays[entries.find(({ id: entryId }) => entryId === id)!.index]!)} · ${id} · native Pi session: ${session.sessionFile} · turn: ${session.turn}`);
			return { ...formatted, content: [formatted.content, ...(evidence.length ? ["Native session evidence:", ...evidence] : [])].join("\n"), details: { ...formatted.details, sessions: [...sessions].map(([entryId, session]) => ({ entryId, ref: directRef(nativeDisplays[entries.find(({ id }) => id === entryId)!.index]!), ...session })) } };
		};
		const abort = () => controller.abort(signal?.reason);
		if (inline) signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
		const run = (async () => {
			try {
				const executeEntry = async (entry: WorkflowEntry) => {
					let before: CheckoutSnapshot | Error | undefined;
					let selectedBefore: Map<string, CheckoutSnapshot | Error | undefined> | undefined;
					const started = Date.now();
					try {
						const source = sources.get(entry.index);
						if (source) await verifySource(source);
						const output = await runNativeDirect({ executor: workflowExecutor, signal: controller.signal, cwd: ctx.cwd, role: entry.delegation.role, source, write: entry.delegation.access === "write", requireSuccess: writes,
							onUsage: (usage) => { states.set(entry.id, { ...states.get(entry.id)!, tokens: usage.totalTokens, cost: usage.cost.total }); },
							onProcessEnd: (reason) => {
								const session = sessions.get(entry.id);
								if (!session) return;
								const key = `${session.sessionFile}\0${session.turn}`;
								stopped.add(key);
								if (reason === "exited") nativeCompletedTurns.set(key, session);
							},
							task: `${entry.delegation.task}${selected ? `\n\nExplicit selected repository map: ${JSON.stringify(workflow.repositories)}. Do not modify other repositories or workspace-root files.` : ""}\n\nFinal answer budget: ${answerBytes} bytes; put conclusions first.`, answerBytes,
							onSession: (session) => {
								if (!current()) throw new Error("Launching session changed before native start.");
								releaseAdmission?.effect({ kind: "native-intent", entryId: entry.id, ...session });
								const evidence = { taskId, entryId: entry.id, access: writes ? "write" : "read", ref: `${ref}.${entry.index + 1}`, ...session };
								sessions.set(entry.id, session);
								nativeSessionClaims.add(session.sessionFile);
								pendingEvidence.set(entry.id, evidence);
								pi.appendEntry("subagent-direct-native", evidence);
								pendingEvidence.delete(entry.id);
							},
							prepare: async () => {
								beforeRoleLaunch(latestCtx ?? ctx);
								const prepared = await prepareDirectLaunch(findRole(loadRoleCatalog(), entry.delegation.role), latestCtx ?? ctx, entry.delegation);
								if (selected) {
									await resolveWorkspaceScope(ctx.cwd, workflow.repositories!, controller.signal);
									selectedBefore = new Map(await Promise.all(Object.entries(selected.repositories).map(async ([name, repo]) => [name, await snapshotCheckout(repo.root).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)))] as const)));
								} else before = await snapshotCheckout(ctx.cwd).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
								states.set(entry.id, { ...states.get(entry.id)!, model: modelReference(prepared.model), thinkingLevel: prepared.thinkingLevel, status: "running" });
								if (prepared.fallback) captureFallbackWarning(pi, ctx, current, controller.signal)(prepared.fallback);
								return prepared;
							} });
						const saved = sessions.get(entry.id)!;
						if (writes) await prove(saved, () => current() && directTasks.get(taskId) === local);
						const checkout = selected && selectedBefore ? { kind: "repositories" as const, notes: Object.fromEntries(await Promise.all(Object.entries(selected.repositories).map(async ([name, repo]) => [name, await checkoutNote(repo.root, selectedBefore!.get(name), writes)] as const))) } : await checkoutNote(ctx.cwd, before, writes, entry.delegation.paths);
						states.set(entry.id, { ...states.get(entry.id)!, status: "succeeded", assistantOutput: output.inline, ...(output.answerFile ? { answerFile: output.answerFile } : {}), elapsedMs: Date.now() - started, ...(checkout ? { checkout } : {}) });
						return output.text;
					} catch (error) {
						const checkout = selected && selectedBefore ? { kind: "repositories" as const, notes: Object.fromEntries(await Promise.all(Object.entries(selected.repositories).map(async ([name, repo]) => [name, await checkoutNote(repo.root, selectedBefore!.get(name), writes)] as const))) } : await checkoutNote(ctx.cwd, before, writes, entry.delegation.paths);
						states.set(entry.id, { ...states.get(entry.id)!, status: "rejected", failure: boundedError(error).message, elapsedMs: Date.now() - started, ...(checkout ? { checkout } : {}) });
						throw error;
					}
				};
				if (writes && workflow.mode === "parallel") {
					for (const entry of entries) { try { await executeEntry(entry); } catch { break; } }
				} else await runForegroundWorkflow(workflow.mode, entries, executeEntry, controller.signal);
				if (writes && [...states.values()].every((state) => state.status === "succeeded")) await local.close!(() => current());
			} catch { /* Cancellation and worker failures are reflected in the entry states. */ }
			finally {
				for (const [id, state] of states) if (state.status === "pending" || state.status === "running") states.set(id, { ...state, status: "skipped" });
				local.pendingResult = undefined;
				if (!writes) {
					for (const source of sources.values()) nativeSessionClaims.delete(source.sessionFile);
					for (const session of sessions.values()) nativeSessionClaims.delete(session.sessionFile);
				}
				if (writes && directTasks.has(taskId)) {
					if (!sessions.size) {
						try { await local.close!(() => current()); } catch { /* Preserve unresolved admission. */ }
					}
					if (directTasks.has(taskId)) local.recovery ??= "Native writer completion or termination is unproved; use local Close or the human reconciler after restart.";
				} else directTasks.delete(taskId);
				if (!inline && current() && !controller.signal.aborted) sendDirect(result());
				resolveSettled();
			}
		})();
		if (inline) {
			try { await run; controller.signal.throwIfAborted(); if (!current()) throw new Error("Direct result belongs to the previous session."); const value = result(); return { content: [{ type: "text" as const, text: value.content }], details: value.details }; }
			finally { signal?.removeEventListener("abort", abort); }
		}
		return { content: [{ type: "text" as const, text: `Native direct ${writes ? "write" : "read"} started · ${ref} · ${taskId}. ${entries.length} task(s); one follow-up will arrive in this session. Use /subagent to cancel. ${writes ? "Checkout admission stays held until completion and process termination are proved." : "Read access is not enforced."}` }], details: { taskId, mode: workflow.mode, entries: entries.map(({ id, index, delegation }) => ({ id, index, name: delegation.name, role: delegation.role })) } };
	};

	pi.registerTool({
		name: "delegate_task",
		label: "Subagent",
		description: `Delegate bounded work to Pi workers. Roles: ${roleSummary()}.`,
		promptSnippet: "Delegate a shared-checkout task or a checked isolated graph",
		promptGuidelines: [
			"Keep small mechanical tasks in Main. For direct work supply role, name, task, access. Batch independent tasks in tasks, or pass {previous} through a chain. Scope each brief and verify worker evidence.",
			"Direct work shares the checkout. Reads run concurrently without a sandbox. Any possible mutation needs write access and reserves the checkout. Use isolated for checked integration. dryRun previews either mode.",
			"Print and JSON return the answer inline. Other sessions receive one follow-up. Set wait=true to return inline when Main needs the result immediately. Use continueFrom for a follow-up with the same Role. To stop active work, send mode cancel with its exact workflow id, then inspect partial changes.",
			MODEL_CLASS_GUIDANCE,
		],
		parameters: DelegateTaskParameters,
		// Delegation needs Main's visible reasoning; codemode scripts cannot start it.
		exposure: "model-only",
		prepareArguments(args) {
			try {
				const parsed = parseDelegateTask(args);
				if (parsed.mode === "cancel") return { mode: "cancel" as const, id: parsed.id };
				const dryRun = parsed.dryRun ? { dryRun: true } : {};
				if (parsed.mode === "isolated" || parsed.mode === "workspace") return { ...parsed.request, ...dryRun };
				const workflow = parsed.workflow;
				const selection = { ...(workflow.repositories ? { repositories: workflow.repositories } : {}), ...(workflow.wait ? { wait: true } : {}) };
				if (workflow.mode === "single") return { mode: "direct" as const, ...workflow.delegations[0], ...selection, ...dryRun };
				if (workflow.mode === "parallel") return { mode: "direct" as const, tasks: workflow.delegations, ...selection, ...dryRun };
				return { mode: "direct" as const, chain: workflow.delegations, ...selection, ...dryRun };
			} catch (error) { throw boundedError(error); }
		},
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			// Isolated requests read the policy in the runner; report it here with the tool's context.
			reportConfig(ctx);
			const parsed = parseDelegateTask(params);
			if (parsed.mode === "cancel") {
				const local = directTasks.get(parsed.id);
				const tabs = local?.tabs.slice() ?? [];
				const epoch = sessionEpoch;
				const manager = ctx.sessionManager;
				const session = manager.getSessionId();
				const current = () => epoch === sessionEpoch && session === manager.getSessionId()
					&& (!local?.native || local.nativeCurrent?.() === true)
					&& tabs?.every((tab) => manager.getBranch().some((entry) => entry.type === "custom"
						&& entry.customType === DIRECT_TAB_TYPE && (entry.data as DirectTabRecord)?.taskId === parsed.id
						&& (entry.data as DirectTabRecord)?.tabId === tab.tabId)) === true;
				if (!local || !(local.native ? local.nativeCurrent?.() : tabs?.length) || !current() || local.allocation) throw new Error("Cancellation requires a locally owned workflow on this session branch. Inspect /subagent for recovery.");
				const text = await closeDirect({ id: parsed.id, tabs }, current);
				return { content: [{ type: "text" as const, text }], details: { taskId: parsed.id, outcome: "cancelled" } };
			}
			if (parsed.mode === "workspace") return parsed.dryRun ? await workspaceSurface.plan(parsed.request, signal, ctx) : await workspaceSurface.execute(parsed.request, signal, ctx);
			if (parsed.mode === "isolated") {
				return parsed.dryRun ? await isolatedSurface.plan(parsed.request, signal, ctx) : await isolatedSurface.execute(parsed.request, signal, ctx);
			}
			const workflow = parsed.workflow;
			if (process.env.HERDR_ENV !== "1") return await executeNativeDirect(toolCallId, workflow, parsed.dryRun, signal, ctx);
			const selected = workflow.repositories ? await resolveWorkspaceScope(ctx.cwd, workflow.repositories, signal) : undefined;
			const catalog = loadRoleCatalog();
			for (const delegation of workflow.delegations) {
				try { findRole(catalog, delegation.role); } catch (error) { throw boundedError(error); }
			}
			// Resolve continuations from this branch's records synchronously, before admission or Herdr calls.
			const branchTabs = ctx.sessionManager.getBranch().flatMap((entry) =>
				entry.type === "custom" && entry.customType === DIRECT_TAB_TYPE && entry.data ? [entry.data as DirectTabRecord] : []);
			const policy = currentPolicy();
			const herdr = createDirectHerdr(pi, ctx.cwd, policy.childIdleMs);
			const sources = new Map<number, DirectTabRecord & { turn: string }>();
			for (const [index, { continueFrom, role }] of workflow.delegations.entries()) {
				if (continueFrom === undefined) continue;
				const refuse = (reason: string) => boundedError(new Error(`Cannot continue ${continueFrom}: ${reason}.`));
				const matches = [...new Map(branchTabs.filter(({ display }) => display && directRef(display) === continueFrom)
					.map((record) => [record.tabId, record])).values()];
				if (matches.length !== 1) throw refuse(matches.length ? "several recorded tabs use this reference on this session branch" : "no direct worker with this reference is recorded on this session branch; check /subagent");
				const source = matches[0]!;
				if (source.display!.role !== role) throw refuse(`it ran with Role ${source.display!.role}, not ${role}; use the recorded Role`);
				if (source.turn === undefined) throw refuse("its record has no turn identity (saved by an older pi-subagent), so it is not continuable; start a fresh task");
				if (!isProcessLeaseIdentity(source.leaseIdentity)) throw refuse("its original process lease identity is missing or invalid; do not use a replacement lease as proof");
				if (source.workspaceId !== herdr.workspaceId || source.cwd !== herdr.cwd) {
					throw refuse(`it ran in ${source.cwd ?? "an unrecorded checkout"} (Herdr workspace ${source.workspaceId ?? "unrecorded"}), not this checkout and workspace; start a fresh task here`);
				}
				if ([...directTasks.values()].some(({ tabs, continues }) => continues?.has(source.sessionFile)
					|| tabs.some(({ sessionFile }) => sessionFile === source.sessionFile))) throw refuse("a locally active direct task still owns its session");
				if ([...sources.values()].some(({ sessionFile }) => sessionFile === source.sessionFile)) throw refuse("this request already continues its session");
				if (!directAdmission.canUseRecordedTask(ctx)) throw refuse("its admission is unresolved or cannot be restored; recorded evidence grants no stop authority");
				sources.set(index, { ...source, turn: source.turn });
			}
			if (parsed.dryRun) return await planDirect(workflow, sources, herdr.cwd, latestCtx ?? ctx);
			const writes = writesCheckout(workflow);
			const entries = identifyWorkflowEntries(toolCallId, workflow);
			const states = new Map<string, WorkflowTransportEntry>(entries.map(({ id, index, delegation }) => [id, {
				id, index, role: delegation.role, status: "pending",
				name: delegation.continueFrom === undefined ? delegation.name : `${delegation.name} (continued from ${delegation.continueFrom})`,
			}]));
			const startedAt = new Map<string, number>();
			// Launch snapshots: write requests report changes; read requests detect a stale checkout.
			const snapshots = new Map<string, CheckoutSnapshot | Error | undefined>();
			const selectedSnapshots = new Map<string, Map<string, CheckoutSnapshot | Error | undefined>>();
			const checkout = async ({ id, delegation }: WorkflowEntry) => {
				if (selected && selectedSnapshots.has(id)) {
					const notes = await Promise.all(Object.entries(selected.repositories).map(async ([name, repo]) => [name, await checkoutNote(repo.root, selectedSnapshots.get(id)!.get(name), writes)] as const));
					return { checkout: { kind: "repositories" as const, notes: Object.fromEntries(notes.filter((entry) => entry[1] !== undefined)) } };
				}
				if (!snapshots.has(id)) return {};
				const note = await checkoutNote(ctx.cwd, snapshots.get(id), writes, delegation.paths);
				return note ? { checkout: note } : {};
			};
			const measured = (id: string, usage: DirectUsage | undefined) => ({
				...(usage?.tokens === undefined ? {} : { tokens: usage.tokens }),
				...(usage?.cost === undefined ? {} : { cost: usage.cost }),
				...(startedAt.has(id) ? { elapsedMs: Date.now() - startedAt.get(id)! } : {}),
			});
			const taskId = `direct-${randomUUID()}`;
			const workflowNumber = nextWorkflow(ctx);
			const ref = `D${workflowNumber}`;
			const displayOf = ({ index, delegation }: WorkflowEntry): DirectDisplay => ({
				workflow: workflowNumber, worker: index + 1, workers: entries.length, title: delegation.name, role: delegation.role,
			});
			const controller = new AbortController();
			const launchEpoch = sessionEpoch;
			const launchSessionId = ctx.sessionManager.getSessionId();
			const recordEpoch = directRecordEpoch;
			const handles: DirectHandle[] = [];
			const tabs: DirectTabRecord[] = [];
			const saveStop = (tab: DirectTabRecord) => {
				if (launchEpoch === sessionEpoch && !provedStopped(tab, ctx)) {
					pi.appendEntry(DIRECT_STOP_TYPE, { taskId, entryId: tab.entryId, turn: tab.turn });
				}
			};
			const tabByEntry = new Map<string, DirectTabRecord>();
			// Per-entry controllers let /subagent stop one read worker; the workflow controller still aborts all.
			const entryControllers = new Map(entries.map(({ id }) => [id, new AbortController()]));
			const entrySignal = ({ id }: WorkflowEntry) => AbortSignal.any([controller.signal, entryControllers.get(id)!.signal]);
			const handleByEntry = new Map<string, DirectHandle>();
			const stopProofs = new Map<string, Promise<void>>();
			let resolveSettled!: () => void;
			const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
			// Register before Herdr can create a tab: session switches must await this
			// launch, including its identity callback, before copying recovery records.
			signal?.throwIfAborted();
			const releaseAdmission = writes ? directAdmission.hold(toolCallId, taskId, ctx) : Object.assign(() => {}, { effect: (_resource: unknown) => {} });
			let pendingSource: DirectTabRecord | undefined;
			const local: NonNullable<ReturnType<typeof directTasks.get>> = { controller, settled, handles, tabs,
				continues: new Set([...sources.values()].map(({ sessionFile }) => sessionFile)) };
			if (!writes) local.stopWorker = {
				running: () => entries.flatMap(({ id }) => states.get(id)!.status === "running" && handleByEntry.has(id) && !stopProofs.has(id) ? [id] : []),
				stop(entryId, current) {
					const handle = handleByEntry.get(entryId);
					const tab = tabByEntry.get(entryId);
					const inScope = () => current() && directTasks.get(taskId) === local;
					if (!inScope() || !handle || !tab || states.get(entryId)?.status !== "running" || stopProofs.has(entryId)) {
						return Promise.reject(new Error("Worker is no longer running in this locally owned workflow; reopen /subagent."));
					}
					const proof = (async () => {
						entryControllers.get(entryId)!.abort();
						await handle.cancel().catch(() => undefined);
						await herdr.stop(tab, inScope, "terminate");
						saveStop(tab);
					})();
					stopProofs.set(entryId, proof);
					return proof;
				},
			};
			local.close = async (current, terminate = false) => {
				const inScope = () => current() && (local.closeScope?.() ?? true);
				try {
					if (local.allocation) throw new Error(local.allocation.failure);
					if (pendingSource) {
						await herdr.stop(pendingSource, inScope, terminate ? "terminate" : "proof");
						pendingSource = undefined;
					}
					for (const tab of tabs) {
						await herdr.stop(tab, inScope, terminate ? "terminate" : "proof");
						if (controller.signal.aborted) saveStop(tab);
					}
					if (!inScope()) throw new Error("Direct task scope changed; reopen /subagent.");
					releaseAdmission();
					directTasks.delete(taskId);
				} catch (error) {
					local.recovery = boundedError(error).message;
					throw error;
				}
			};
			directTasks.set(taskId, local);
			// Tasks share one inline budget so the combined follow-up stays bounded for Main.
			const answerBytes = Math.floor(4 * 1024 / entries.length);
			const launch = async (entry: WorkflowEntry, activeSignal: AbortSignal) => {
				activeSignal.throwIfAborted();
				const reportFallback = captureFallbackWarning(pi, ctx, () => launchEpoch === sessionEpoch
					&& (latestCtx ?? ctx).sessionManager.getSessionId() === launchSessionId, activeSignal);
				// A later worker launches after earlier ones finish; report and revalidate config edits made meanwhile.
				beforeRoleLaunch(latestCtx ?? ctx);
				const role = findRole(loadRoleCatalog(), entry.delegation.role);
				const { modelClass, model } = entry.delegation;
				const prepared = await prepareDirectLaunch(role, latestCtx ?? ctx, {
					...(modelClass === undefined ? {} : { modelClass }), ...(model === undefined ? {} : { model }) });
				activeSignal.throwIfAborted();
				states.set(entry.id, { ...states.get(entry.id)!, model: modelReference(prepared.model), thinkingLevel: prepared.thinkingLevel, status: "running", assistantOutput: "" });
				startedAt.set(entry.id, Date.now());
				const display = displayOf(entry);
				startWidgetItem(entry.id, taskId, display, prepared.model.id, prepared.thinkingLevel, ctx);
				const transient = await materializeTransientLaunch({ launch: prepared, prompt: prepared.systemPrompt,
					promptArgIndex: prepared.promptArgIndex }, activeSignal);
				if (selected) {
					await resolveWorkspaceScope(ctx.cwd, workflow.repositories!, activeSignal);
					selectedSnapshots.set(entry.id, new Map(await Promise.all(Object.entries(selected.repositories).map(async ([name, repo]) => [name,
						await snapshotCheckout(repo.root).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)))] as const))));
				} else snapshots.set(entry.id, await snapshotCheckout(ctx.cwd).catch((error: unknown) => error instanceof Error ? error : new Error(String(error))));
				let handle: DirectHandle;
				try {
					handle = await herdr.start({ ...prepared, args: [...transient.launch.args] },
						`d-${randomUUID().replaceAll("-", "").slice(0, 24)}`, `${directRef(display)} ${display.title}`,
						`${entry.delegation.access === "read" ? `${entry.delegation.task}\n\n${READ_ACCESS_NOTICE}` : entry.delegation.task}${selected ? `\n\nExplicit selected repository map: ${JSON.stringify(workflow.repositories)}. Do not modify other repositories or workspace-root files. Selection and admission are not a sandbox.` : ""}\n\nFinal answer budget: ${answerBytes} bytes, conclusions first. Main sees only that much inline; a longer answer is saved to a file.`, activeSignal, (tab) => {
							const record = { taskId, entryId: entry.id, access: writes ? "write" as const : "read" as const, display, ...tab };
							// Keep local ownership even if saving the tab fails after allocation.
							tabs.push(record);
							tabByEntry.set(entry.id, record);
							releaseAdmission.effect({ kind: "verified-tab", ...record });
							if (recordEpoch === directRecordEpoch) pi.appendEntry(DIRECT_TAB_TYPE, record);
						}, writes, sources.get(entry.index), (allocation) => releaseAdmission.effect({ kind: "allocation-intent", entryId: entry.id, ...allocation }));
				} catch (error) {
					if (error instanceof DirectAllocationError) {
						local.allocation = { taskId, entryId: entry.id, access: writes ? "write" : "read", display, ...error.allocation, failure: error.message };
						if (recordEpoch === directRecordEpoch) pi.appendEntry(DIRECT_ALLOCATION_TYPE, local.allocation);
					}
					// A failed start can still be in flight. Keep its private prompt for recovery.
					throw new Error(`${error instanceof Error ? error.message : String(error)}. Direct Role prompt retained at ${transient.launch.args[prepared.promptArgIndex + 1]} after uncertain start.`, { cause: error });
				}
				await transient.cleanup();
				handles.push(handle);
				handleByEntry.set(entry.id, handle);
				if (widgetItems.has(entry.id)) tokenHandles.set(entry.id, handle);
				if (prepared.fallback) reportFallback(prepared.fallback);
				if (launchEpoch === sessionEpoch) automaticCollection(ctx);
				return handle;
			};
			// The first tab is verified before returning a handle; subsequent independent
			// entries launch asynchronously and retain chain/parallel dependency semantics.
			let first: DirectHandle;
			const abortLaunch = () => controller.abort(signal?.reason);
			signal?.addEventListener("abort", abortLaunch, { once: true });
			try {
				if (signal?.aborted) abortLaunch();
				controller.signal.throwIfAborted();
				for (const [index, source] of sources) {
					try {
						await assertSettledDirectSession(source.sessionFile, source.turn, provedStopped(source, ctx));
						// Save this exact source before its stop; later sources have no effect yet.
						controller.signal.throwIfAborted();
						releaseAdmission.effect({ kind: "continuation-sources", sources: [source] });
						pendingSource = source;
						await herdr.stop(source, () => launchEpoch === sessionEpoch && !controller.signal.aborted, "settled");
						pendingSource = undefined;
					} catch (error) {
						throw new Error(`Cannot continue ${workflow.delegations[index]!.continueFrom}: ${error instanceof Error ? error.message : String(error)}.`, { cause: error });
					}
				}
				first = await launch(workflow.mode === "chain" ? {
					...entries[0]!, delegation: { ...entries[0]!.delegation, task: entries[0]!.delegation.task.replaceAll("{previous}", "") },
				} : entries[0]!, entrySignal(entries[0]!));
				if (launchEpoch !== sessionEpoch || controller.signal.aborted) {
					await first.cancel();
					throw new Error(`Launching session changed during direct start; inspect Herdr tab ${first.tabId}.`);
				}
			} catch (error) {
				controller.abort();
				finishWidgetItem(entries[0]!.id, "failure");
				try {
					if (!tabs.length && !local.allocation && (!writes || !pendingSource)) { releaseAdmission(); directTasks.delete(taskId); }
					else local.recovery = local.allocation?.failure ?? (pendingSource
						? `Continued worker ${pendingSource.tabId} stop is unproved; admission retained. Manual reconciliation is required.`
						: "Launch outcome uncertain; inspect the exact recorded tab before Close/cancel-and-release");
				} catch (releaseError) {
					local.recovery = `Admission release could not be saved: ${boundedError(releaseError).message}`;
					throw boundedError(new Error(`${boundedError(error).message}. ${local.recovery}`, { cause: releaseError }));
				} finally { resolveSettled(); }
				throw boundedError(error);
			} finally { signal?.removeEventListener("abort", abortLaunch); }
			const inline = workflow.wait === true || ctx.mode === "print" || ctx.mode === "json";
			local.pendingResult = (sessionId) => !inline && !controller.signal.aborted && launchEpoch === sessionEpoch
				&& sessionId === launchSessionId && ctx.sessionManager.getSessionId() === launchSessionId
				&& latestCtx?.sessionManager.getSessionId() === launchSessionId;
			const run = (async () => {
				try {
					await new Promise<void>((resolve) => setImmediate(resolve));
					let active = 0;
					let writerFailed = false;
					const queue: Array<() => void> = [];
					const permit = async () => {
						if (active >= (writes ? 1 : policy.maxSubagents)) await new Promise<void>((resolve) => queue.push(resolve));
						active++;
						return () => { active--; queue.shift()?.(); };
					};
					await runForegroundWorkflow(workflow.mode, entries, async (entry) => {
						const release = await permit();
						let handle: DirectHandle | undefined;
						try {
							controller.signal.throwIfAborted();
							if (writerFailed) throw new Error("Previous direct task did not complete exactly; inspect recorded tabs before new shared-checkout work.");
							handle = entry.index === 0 ? first : await launch(entry, entrySignal(entry));
							const { text, inline, answerFile } = await handle.answer(answerBytes);
							let usage: DirectUsage | undefined;
							try {
								usage = await handle.usage();
								const item = widgetItems.get(entry.id);
								if (item) { item.tokens = usage.tokens; item.cost = usage.cost; item.activity = handle.activity; }
							} catch { /* Optional telemetry. */ }
							states.set(entry.id, { ...states.get(entry.id)!, status: "succeeded", assistantOutput: inline, ...(answerFile === undefined ? {} : { answerFile }), ...measured(entry.id, usage), ...await checkout(entry) });
							finishWidgetItem(entry.id, "success");
							// A chain passes the exact answer to {previous}; only Main's transport is bounded.
							return text;
						} catch (error) {
							if (writes) writerFailed = true;
							const { assistantOutput: _partial, ...base } = states.get(entry.id)!;
							const partialOutput = await handle?.partialText(PARTIAL_OUTPUT_CHARS).catch(() => undefined);
							const usage = await handle?.usage().catch(() => undefined);
							const message = (value: unknown) => value instanceof Error ? value.message : String(value);
							const stopped = await stopProofs.get(entry.id)?.then(() => STOPPED_BY_USER,
								(stopError: unknown) => `${STOPPED_BY_USER}; termination unproved: ${message(stopError)}`);
							const tab = tabByEntry.get(entry.id);
							const recover = tab && stopped !== STOPPED_BY_USER ? `recover from Herdr tab ${tab.tabId}, agent ${tab.name}, session ${tab.sessionFile}: ` : "";
							states.set(entry.id, { ...base, status: "rejected", ...(partialOutput ? { partialOutput } : {}), ...measured(entry.id, usage), ...await checkout(entry), failure: `${recover}${capOutput(stopped ?? message(error))}` });
							finishWidgetItem(entry.id, "failure");
							throw error;
						} finally { release(); }
					}, controller.signal);
				} catch { /* aborted */ } finally {
					for (const [id, state] of states) {
						if (state.status === "pending" || state.status === "running") states.set(id, {
							id: state.id, index: state.index, name: state.name, role: state.role,
							status: "skipped",
						});
					}
					// An unproved per-worker stop keeps ownership so /subagent can retry the guarded Close.
					const stopUnproved = (await Promise.all([...stopProofs.values()].map((proof) => proof.then(() => false, () => true)))).some(Boolean);
					if (writes || controller.signal.aborted || stopUnproved) {
						try { await local.close!(() => directTasks.get(taskId) === local); }
						catch { /* Retain ownership and admission for an explicit guarded retry. */ }
					} else directTasks.delete(taskId);
					local.pendingResult = undefined;
					if (!inline && launchEpoch === sessionEpoch && !controller.signal.aborted) {
						sendDirect(directResult(taskId, ref, workflow.mode, [...states.values()], tabs, local.recovery));
					}
					resolveSettled();
					if (launchEpoch === sessionEpoch) automaticCollection(ctx);
				}
			})();
			if (inline) {
				signal?.addEventListener("abort", abortLaunch, { once: true });
				try {
					if (signal?.aborted) abortLaunch();
					await run;
					controller.signal.throwIfAborted();
					if (launchEpoch !== sessionEpoch) throw new Error("Direct result belongs to the previous session.");
					const result = directResult(taskId, ref, workflow.mode, [...states.values()], tabs, local.recovery);
					return { content: [{ type: "text" as const, text: result.content }], details: result.details };
				} finally { signal?.removeEventListener("abort", abortLaunch); }
			}
			return {
				content: [{ type: "text" as const, text: capOutput(`Direct delegation started · ${ref} · ${taskId}\nHerdr tab: ${first.tabId} · pane: ${first.paneId} · agent: ${first.name}\nExact session: ${first.sessionFile}\n${entries.flatMap((entry) => entry.delegation.continueFrom === undefined ? [] : [`${directRef(displayOf(entry))} continued from ${entry.delegation.continueFrom} (same Pi session, new tab)\n`]).join("")}All launched tabs: /subagent (on this session branch).\n${entries.length} task(s); result will arrive in one follow-up message. Direct work shares this checkout; completion is an exact answer, not checked integration. ${writes ? `Write-access request: tasks run serially; competing Pi writes stay blocked until owned workers are proved stopped. If termination is uncertain, use /subagent ${ref} Close/cancel-and-release (stops ALL its owned workers); changes are not rolled back.` : "Read-access request: tasks run concurrently without checkout admission; read is not enforced, and concurrent changes may make reads stale."}`) }],
				details: { taskId, mode: workflow.mode, tabId: first.tabId, sessionFile: first.sessionFile,
					entries: entries.map(({ id, index, delegation }) => ({ id, index, name: delegation.name, role: delegation.role })) },
			};
		},
	});
}
