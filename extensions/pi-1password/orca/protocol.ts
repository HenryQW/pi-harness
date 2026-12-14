import { isActionName, opArgs } from "../src/bridge.mjs";

export type Presence = { console: string; locked: "yes" | "no"; lid_closed: "yes" | "no"; hid_idle_s: string };
export type Signals = Presence & { identity: string };
export type Pick = { mac: string | null; why: Record<string, string> };
export type Status = {
	self: string;
	mode: string;
	here: Presence;
	auto: Pick;
	lastError: { mac: string | null; message: string; at: number } | null;
	remotes: Record<string, { secondsAgo: number; presence: Presence }>;
	pending: { mac: string; kind: "run" }[];
};
export type ListInput = { operation: "vaults" | "items"; account?: string; vault?: string };
export type Field = "result" | "actions" | "completed";

const grantIssues = new Set(["access", "json", "name", "fields", "account", "reference", "header", "url"]);

export function fail(message: string, code: "invalid_params" | "conflict"): Error & { code: string } {
	return Object.assign(new Error(message), { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseSelect(input: unknown, self: string): { mode: string } {
	const mode = isRecord(input) && Object.keys(input).length === 1 ? input.mode : undefined;
	if (mode !== "auto" && mode !== self) throw fail(`Choose auto or ${self}.`, "invalid_params");
	return { mode };
}

export function parseListInput(input: unknown): ListInput {
	try {
		opArgs(input);
	} catch (error) {
		throw fail((error as Error).message, "invalid_params");
	}
	return input as ListInput;
}

export function parseActionsInput(input: unknown): void {
	if (input !== null && input !== undefined && !(isRecord(input) && !Object.keys(input).length)) {
		throw fail("Action discovery takes no parameters.", "invalid_params");
	}
}

export function parseActionInput(input: unknown): string {
	if (!isRecord(input) || Object.keys(input).length !== 1 || !isActionName(input.action)) {
		throw fail("Send only an approved 1Password action name.", "invalid_params");
	}
	return input.action;
}

export function parseResponse(output: string, field: Field): unknown {
	let response: unknown;
	try {
		response = JSON.parse(output);
	} catch {
		throw new Error("This Mac returned an invalid 1Password response.");
	}
	if (isRecord(response) && response.error) {
		const code = response.error;
		if (field !== "result" && typeof code === "string" && grantIssues.has(code)) throw new Error(`Fix actions.json on the approval Mac (${code}).`);
		throw new Error("The 1Password operation failed on this Mac.");
	}
	if (!isRecord(response) || !Object.hasOwn(response, field) || Object.keys(response).length !== 1) {
		throw new Error("This Mac returned an invalid 1Password response.");
	}
	return response[field];
}

export function parseSignals(output: string): Signals {
	const facts = new Map(output.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
	return {
		console: facts.get("console") ?? "",
		locked: facts.get("locked") === "no" ? "no" : "yes",
		lid_closed: facts.get("lid_closed") === "yes" ? "yes" : "no",
		hid_idle_s: facts.get("hid_idle_s") ?? "",
		identity: facts.get("identity") ?? "",
	};
}

export function pickHere(self: string, here: Presence, user: string): Pick {
	const why = here.console !== user ? "not at the console" : here.locked !== "no" ? "locked" : here.lid_closed !== "no" ? "lid closed" : "present";
	return { mac: why === "present" ? self : null, why: { [self]: why } };
}
