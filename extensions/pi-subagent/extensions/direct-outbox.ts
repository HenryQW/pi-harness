import { utf8Prefix } from "../dist/ephemeral.js";
import { claimOwner } from "./direct-owner.ts";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { parseSessionEntries, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BackgroundWorkflowTransportDetails } from "./result-transport.ts";

export const DIRECT_RESULT_TYPE = "subagent-direct-result";
export const DIRECT_OUTBOX_ANCHOR = "subagent-direct-outbox-anchor";
export type DirectCompletion = { customType: typeof DIRECT_RESULT_TYPE; content: string; display: boolean; details: BackgroundWorkflowTransportDetails & { tabs?: readonly unknown[]; sessions?: readonly unknown[] } };
type RecordData = { version: 1; sessionId: string; anchor: string; originEntry?: string; result: DirectCompletion };
type Scope = { sessionId: string; sessionFile: string; anchor: string; originEntry?: string };
type BatchDetails = { completions: DirectCompletion[] };

export function completionDetails(details: unknown): BackgroundWorkflowTransportDetails[] {
	if (!details || typeof details !== "object") return [];
	const value = details as Partial<BatchDetails & BackgroundWorkflowTransportDetails>;
	if (Array.isArray(value.completions)) return value.completions.flatMap((item) => completionDetails(item?.details));
	return typeof value.taskId === "string" && Array.isArray(value.entries) && value.outcome ? [value as BackgroundWorkflowTransportDetails] : [];
}

function writeRecord(dir: string, path: string, text: string) {
	const temp = join(dir, `.${randomUUID()}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(temp, "wx", 0o600);
		writeFileSync(fd, text);
		fsyncSync(fd);
		closeSync(fd); fd = undefined;
		renameSync(temp, path);
		const parent = openSync(dir, "r");
		try { fsyncSync(parent); } finally { closeSync(parent); }
	} finally {
		if (fd !== undefined) closeSync(fd);
		if (existsSync(temp)) unlinkSync(temp);
	}
}

const BATCH_BYTES = 4096;

function batchMessage(ready: DirectCompletion[], dir: string) {
	const headers = ready.map(({ details }) => `${details.taskId} ${details.outcome}${details.recovery ? " (recovery needed)" : ""}`);
	const joined = (previews: string[]) => headers.map((header, i) => previews[i] ? `${header}\n${previews[i]}` : header).join("\n\n");
	const bodies = ready.map((item) => item.content);
	const headerBytes = Buffer.byteLength(joined([]));
	const bodyBytes = bodies.reduce((sum, body) => sum + Buffer.byteLength(body) + 1, 0);
	if (headerBytes + bodyBytes <= BATCH_BYTES) return { content: joined(bodies), details: { completions: ready } };

	const directory = JSON.stringify(dir);
	const location = `Full results: read <workflow ID>.json in ${directory}.\n`;
	const available = BATCH_BYTES - Buffer.byteLength(location) - headerBytes - ready.length;
	let content: string;
	let previews: string[] = [];
	if (available >= 0) {
		const share = Math.floor(available / ready.length);
		previews = bodies.map((body) => utf8Prefix(body, share));
		content = location + joined(previews);
	} else {
		// Keep all receipts in this turn even when their identifiers exceed the model preview budget.
		const listing = JSON.stringify(ready.map(({ details }) => ({ file: `${details.taskId}.json`, outcome: details.outcome, recovery: Boolean(details.recovery) })), null, 2);
		const name = `batch-${createHash("sha256").update(listing).digest("hex")}.txt`;
		writeRecord(dir, join(dir, name), listing);
		const relative = `${name} in the active session file's sibling .subagent-outbox directory`;
		const label = `${ready.length} direct workflows finished. Read the status and result file list: `;
		const path = JSON.stringify(join(dir, name));
		content = label + (Buffer.byteLength(label + path) <= BATCH_BYTES ? path : relative);
	}
	return { content, details: { completions: ready.map((item, i) => ({ ...item, content: previews[i] ?? "" })) } };
}

/** Each immutable file is a completion, never a delivery acknowledgement. */
export function createDirectOutbox(pi: ExtensionAPI, report: (message: string) => void) {
	const unsaved = new Map<string, { scope: Scope; record: RecordData }>();
	const attempted = new Set<string>();
	const owners = new Map<string, string>();
	let ownerToken = randomUUID();
	const acknowledged = new Set<string>();
	const suspended = new Set<string>();
	let ctx: ExtensionContext | undefined;
	let active = false;
	let turn = false;
	let ranSinceSettlement = false;
	let scheduled = false;
	const directory = (file: string) => `${file}.subagent-outbox`;
	const key = (scope: Scope, id: string) => `${scope.sessionFile}\0${id}`;
	const releaseOwner = (id: string) => {
		const owner = owners.get(id);
		if (!owner) return;
		try { writeFileSync(join(owner, "released"), "", { mode: 0o600, flush: true }); owners.delete(id); }
		catch (error) { report(`Direct delivery ownership release failed: ${String(error)}`); }
	};
	const save = (scope: Scope, record: RecordData) => {
		const dir = directory(scope.sessionFile);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = join(dir, `${record.result.details.taskId}.json`);
		writeRecord(dir, path, JSON.stringify(record));
	};
	const retryUnsaved = () => {
		for (const [id, item] of unsaved) {
			try { save(item.scope, item.record); unsaved.delete(id); }
			catch (error) { report(`Direct completion could not be saved: ${String(error)}`); }
		}
	};
	const flush = () => {
		if (!active || turn || !ctx) return;
		const current = ctx;
		const sessionFile = current.sessionManager.getSessionFile();
		if (!sessionFile) return;
		retryUnsaved();
		const dir = directory(sessionFile);
		if (!existsSync(dir)) return;
		const branch = current.sessionManager.getBranch();
		const anchors = new Set(branch.filter((entry) => entry.type === "custom" && entry.customType === DIRECT_OUTBOX_ANCHOR).map((entry) => entry.id));
		const delivered = new Set(branch.flatMap((entry) => entry.type === "custom_message" && entry.customType === DIRECT_RESULT_TYPE ? completionDetails(entry.details).map(({ taskId }) => taskId) : []));
		const ready: DirectCompletion[] = [];
		let persistedReceipts: Set<string> | undefined;
		let names: string[];
		try { names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort(); }
		catch (error) { report(`Direct completion outbox cannot be read: ${String(error)}`); return; }
		for (const name of names) {
			if (delivered.has(name.slice(0, -5))) continue;
			try {
				const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as RecordData;
				if (record.version !== 1 || completionDetails(record.result?.details).length !== 1 || typeof record.anchor !== "string" || typeof record.sessionId !== "string" || record.result.customType !== DIRECT_RESULT_TYPE || typeof record.result.content !== "string" || typeof record.result.display !== "boolean" || name !== `${record.result.details.taskId}.json`) throw new Error(`Invalid outbox record ${name}`);
				const id = record.result.details.taskId;
				const recordKey = key({ sessionFile, sessionId: record.sessionId, anchor: record.anchor }, id);
				if (record.sessionId !== current.sessionManager.getSessionId() || !anchors.has(record.anchor) || (record.originEntry !== undefined && !branch.some((entry) => entry.id === record.originEntry)) || delivered.has(id) || acknowledged.has(recordKey) || attempted.has(recordKey) || suspended.has(recordKey) || unsaved.has(recordKey)) continue;
				if (!owners.has(recordKey)) {
					const owner = claimOwner(dir, `${id}.delivery`, ownerToken);
					if (!owner) continue;
					// A successor can have loaded its session before the previous sender saved the receipt.
					if (owner !== join(dir, `${id}.delivery`) && existsSync(sessionFile)) {
						persistedReceipts ??= new Set(parseSessionEntries(readFileSync(sessionFile, "utf8")).flatMap((entry) =>
							entry.type === "custom_message" && entry.customType === DIRECT_RESULT_TYPE ? completionDetails(entry.details).map((detail) => detail.taskId) : []));
						if (persistedReceipts.has(id)) { acknowledged.add(recordKey); continue; }
					}
					owners.set(recordKey, owner);
				}
				ready.push(record.result);
			} catch (error) { report(`Direct completion outbox record ${name} cannot be read: ${String(error)}`); }
		}
		if (!ready.length) return;
		const ids = ready.map((item) => key({ sessionFile, sessionId: current.sessionManager.getSessionId(), anchor: "" }, item.details.taskId));
		for (const id of ids) attempted.add(id);
		try {
			const message = ready.length === 1 ? ready[0]! : { customType: DIRECT_RESULT_TYPE, display: true, ...batchMessage(ready, dir) };
			pi.sendMessage<unknown>(message, { triggerTurn: true, deliverAs: "followUp" });
		}
		catch (error) { for (const id of ids) { attempted.delete(id); releaseOwner(id); } report(`Direct completion delivery failed: ${String(error)}`); }
	};
	const schedule = () => {
		if (scheduled) return;
		scheduled = true;
		setImmediate(() => { scheduled = false; flush(); });
	};
	return {
		anchor(context: ExtensionContext): Scope {
			const sessionFile = context.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Native asynchronous completion requires a saved session file.");
			const token = randomUUID();
			pi.appendEntry(DIRECT_OUTBOX_ANCHOR, { token });
			const entry = context.sessionManager.getBranch().find((item) => item.type === "custom" && item.customType === DIRECT_OUTBOX_ANCHOR && (item.data as { token?: string })?.token === token);
			if (!entry) throw new Error("Native completion anchor was not saved on the current branch.");
			return { sessionId: context.sessionManager.getSessionId(), sessionFile, anchor: entry.id };
		},
		complete(scope: Scope, result: DirectCompletion, deliver: boolean) {
			const record: RecordData = { version: 1, sessionId: scope.sessionId, anchor: scope.anchor, originEntry: scope.originEntry, result };
			if (!deliver) suspended.add(key(scope, result.details.taskId));
			try { save(scope, record); }
			catch (error) { unsaved.set(key(scope, result.details.taskId), { scope, record }); report(`Direct completion could not be saved: ${String(error)}`); }
			schedule();
		},
		activate(context: ExtensionContext) { ctx = context; active = true; turn = false; attempted.clear(); suspended.clear(); schedule(); },
		branch(context: ExtensionContext) { for (const id of owners.keys()) releaseOwner(id); ctx = context; turn = false; attempted.clear(); suspended.clear(); schedule(); },
		startTurn() { turn = true; ranSinceSettlement = true; },
		endTurn(context: ExtensionContext) { ctx = context; turn = false; flush(); },
		settled(context: ExtensionContext) {
			ctx = context; turn = false;
			if (ranSinceSettlement && !context.hasPendingMessages?.()) attempted.clear();
			ranSinceSettlement = false; schedule();
		},
		shutdown() {
			active = false; turn = false;
			for (const id of owners.keys()) releaseOwner(id);
			ownerToken = randomUUID();
		},
	};
}
