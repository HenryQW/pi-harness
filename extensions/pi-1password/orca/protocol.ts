import { isActionName, opArgs } from "../src/bridge.mjs";
import type { Pick, Presence } from "./presence.ts";

export type ListInput = { operation: "vaults" | "items"; account?: string; vault?: string };
export type Field = "result" | "actions" | "completed";
export type Config = { role: "hub"; pollers: string[] } | { role: "poller"; hub: string };
export type Request = { tool: "list"; input: ListInput } | { tool: "actions"; input: Record<string, never> } | { tool: "action"; input: { action: string } };
export type RawRequest = { tool: string; input: unknown };
export type Job<R = Request> = { id: string; kind: "presence" } | { id: string; kind: "run"; request: R };
export type Done = { id: string; presence: Presence } | { id: string; output: string } | { id: string; error: string };
export type Link = { hub: string; ok: boolean; at: number | null; error: string | null };
export type Status = {
	self: string;
	config: Config;
	mode: string;
	here: Presence;
	auto: Pick;
	lastError: { mac: string | null; message: string; at: number } | null;
	remotes: Record<string, { secondsAgo: number; reachable: boolean; presence: Presence }>;
	pending: { mac: string; state: "queued" | "running" }[];
	link: Link | null;
};

const grantIssues = new Set(["access", "json", "name", "fields", "account", "reference", "header", "url"]);
const presenceKeys = ["console", "user", "locked", "lid_closed", "hid_idle_s", "vnc_peers", "ips"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const macName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// No leading "-": the hub name goes to the orca command line after --environment.
const hubName = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export function fail(message: string, code: "invalid_params" | "conflict" | "unavailable" | "timeout"): Error & { code: string } {
	return Object.assign(new Error(message), { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
	return isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

export function parseConfig(input: unknown): Config {
	if (hasKeys(input, ["role"]) && input.role === "hub") return { role: "hub", pollers: [] };
	if (hasKeys(input, ["role", "pollers"]) && input.role === "hub" && Array.isArray(input.pollers) && input.pollers.length <= 8 &&
		input.pollers.every((mac) => typeof mac === "string" && macName.test(mac)) && new Set(input.pollers).size === input.pollers.length) {
		return { role: "hub", pollers: input.pollers as string[] };
	}
	if (hasKeys(input, ["role", "hub"]) && input.role === "poller" && typeof input.hub === "string" && hubName.test(input.hub)) return { role: "poller", hub: input.hub };
	throw fail('Send {"role":"hub","pollers":["<Mac name>"]}, or {"role":"poller","hub":"<Orca environment name>"}.', "invalid_params");
}

export function parseMacName(value: unknown): string {
	if (typeof value !== "string" || !macName.test(value)) throw fail("Invalid Mac name.", "invalid_params");
	return value;
}

export function parsePresence(value: unknown): Presence {
	if (!hasKeys(value, presenceKeys) || !presenceKeys.every((key) => isText(value[key], 256)) ||
		!["yes", "no"].includes(value.locked as string) || !["yes", "no"].includes(value.lid_closed as string)) {
		throw fail("Invalid presence.", "invalid_params");
	}
	return value as Presence;
}

export function parseSelect(input: unknown, macs: string[]): { mode: string } {
	const mode = hasKeys(input, ["mode"]) ? input.mode : undefined;
	if (typeof mode !== "string" || (mode !== "auto" && !macs.includes(mode))) throw fail(`Choose auto or one of ${macs.join(", ")}.`, "invalid_params");
	return { mode };
}

function parseListInput(input: unknown): ListInput {
	try {
		opArgs(input);
	} catch (error) {
		throw fail((error as Error).message, "invalid_params");
	}
	return input as ListInput;
}

export function parseRequest(tool: unknown, input: unknown): Request {
	if (tool === "list") return { tool, input: parseListInput(input) };
	if (tool === "actions") {
		if (input !== null && input !== undefined && !hasKeys(input, [])) throw fail("Action discovery takes no parameters.", "invalid_params");
		return { tool, input: {} };
	}
	if (tool === "action") {
		if (!hasKeys(input, ["action"]) || !isActionName(input.action)) throw fail("Send only an approved 1Password action name.", "invalid_params");
		return { tool, input: { action: input.action } };
	}
	throw fail("Unknown tool.", "invalid_params");
}

export function parseJob(answer: unknown): Job<RawRequest> | null {
	const job = hasKeys(answer, ["job"]) ? answer.job : undefined;
	if (job === null) return null;
	if (hasKeys(job, ["id", "kind"]) && job.kind === "presence" && isText(job.id, 36) && uuid.test(job.id)) return { id: job.id, kind: "presence" };
	if (hasKeys(job, ["id", "kind", "request"]) && job.kind === "run" && isText(job.id, 36) && uuid.test(job.id) &&
		hasKeys(job.request, ["tool", "input"]) && isText(job.request.tool, 64)) {
		return { id: job.id, kind: "run", request: { tool: job.request.tool, input: job.request.input } };
	}
	throw new Error("The hub sent an invalid job.");
}

export function parseNext(input: unknown): { mac: string; presence: Presence } {
	if (!hasKeys(input, ["mac", "presence"])) throw fail("Send mac and presence only.", "invalid_params");
	return { mac: parseMacName(input.mac), presence: parsePresence(input.presence) };
}

export function parseDone(input: unknown): Done {
	if (isRecord(input) && Object.keys(input).length === 2 && isText(input.id, 36) && uuid.test(input.id)) {
		const { id } = input;
		if (Object.hasOwn(input, "presence")) return { id, presence: parsePresence(input.presence) };
		if (typeof input.output === "string" && Buffer.byteLength(input.output) <= 1024 * 1024) return { id, output: input.output };
		if (isText(input.error, 500) && input.error && !/\p{Cc}/u.test(input.error)) return { id, error: input.error };
	}
	throw fail("Invalid job answer.", "invalid_params");
}

export function parseResponse(output: string, field: Field): unknown {
	let response: unknown;
	try {
		response = JSON.parse(output);
	} catch {
		throw new Error("The Approval Mac returned an invalid 1Password response.");
	}
	if (isRecord(response) && response.error) {
		const code = response.error;
		if (field !== "result" && typeof code === "string" && grantIssues.has(code)) throw new Error(`Fix actions.json on the approval Mac (${code}).`);
		throw new Error("The 1Password operation failed on the Approval Mac.");
	}
	if (!isRecord(response) || !Object.hasOwn(response, field) || Object.keys(response).length !== 1) {
		throw new Error("The Approval Mac returned an invalid 1Password response.");
	}
	return response[field];
}

export function parseWatch(input: unknown): { id: string } {
	if (!hasKeys(input, ["id"]) || !isText(input.id, 36) || !uuid.test(input.id)) throw fail("Invalid job id.", "invalid_params");
	return { id: input.id };
}

export function parseWatchAnswer(answer: unknown): boolean {
	if (!hasKeys(answer, ["cancelled"]) || typeof answer.cancelled !== "boolean") throw new Error("The hub sent an invalid watch answer.");
	return answer.cancelled;
}
