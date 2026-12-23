import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { OrcaWorkerApi } from "orca/worker";
import { isActionName, metadata } from "../src/bridge.mjs";
import { NativeTerminal } from "../src/native.ts";
import { actionsScript, listScript } from "../src/operations.ts";
import { localHostName, parseSignals, pick, type Presence, readSignals, type Signals } from "./presence.ts";
import { type Config, type Done, type Field, fail, type Job, type Link, parseConfig, parseDone, parseJob, parseNext, parseRequest, parseResponse, parseSelect, parseWatch, parseWatchAnswer, type RawRequest, type Request, type Status } from "./protocol.ts";

export const PICKUP_MS = 5000;
export const RUN_MS = 100_000;
export const NEXT_HOLD_MS = 25_000;
export const SERVE_MS = 105_000;
export const POLLER_RUN_MS = RUN_MS - 10_000;
export const SEEN_MS = 10_000;
export const FORGET_MS = 10 * 60_000;

const exec = promisify(execFile);
type CallHub = (hub: string, name: string, data: unknown, ms: number, signal?: AbortSignal) => Promise<unknown>;
type Prepared = { request: Request; script: string; field: Field; key: "rows" | "actions" | "completed"; answer: (value: unknown) => unknown };
type Pending = Status["pending"][number];
type HubJob = { id: string; mac: string; job: Job; taken: boolean; watchers: Set<() => void>; take(): void; settle(done: Done): void };
type Remote = { presence: Presence; presenceAt: number; at: number; waiters: Set<() => void> };

export async function callHubCli(hub: string, name: string, data: unknown, ms: number, signal?: AbortSignal): Promise<unknown> {
	const orcaCli = process.env.ORCA_CLI_COMMAND || "/Applications/Orca.app/Contents/Resources/bin/orca";
	const args = ["plugin", "dev", "request", "local.op-approval", name, "--data", JSON.stringify(data), "--timeout-ms", String(ms), "--environment", hub, "--json"];
	const stdout = await exec(orcaCli, args, { encoding: "utf8", timeout: ms + 5000, maxBuffer: 2 * 1024 * 1024, signal })
		.then((done) => done.stdout, (error: { stdout?: string }) => error.stdout ?? "");
	let answer: { ok?: unknown; result?: { result?: unknown }; error?: { message?: unknown } } | undefined;
	try {
		answer = JSON.parse(stdout);
	} catch {}
	if (answer?.ok === true) return answer.result?.result;
	// Never pass on the execFile error: it names the command line, and that holds the request data.
	throw new Error(typeof answer?.error?.message === "string" ? answer.error.message.slice(0, 200) : `${hub} did not answer.`);
}

export function prepare(tool: unknown, input: unknown): Prepared {
	const request = parseRequest(tool, input);
	switch (request.tool) {
		case "list":
			return { request, script: listScript(request.input), field: "result", key: "rows", answer: (rows) => metadata(request.input.operation, rows) };
		case "actions":
			return { request, script: actionsScript(), field: "actions", key: "actions", answer: (actions) => {
				if (!Array.isArray(actions) || !actions.every(isActionName)) throw new Error("The Approval Mac returned invalid action names.");
				return actions;
			} };
		case "action":
			return { request, script: actionsScript(request.input.action), field: "completed", key: "completed", answer: (completed) => {
				if (completed !== true) throw new Error("The approved action did not complete.");
				return true;
			} };
	}
}

function waitOrWake(ms: number, signal: AbortSignal, waiters?: Set<() => void>): Promise<void> {
	return new Promise((resolve) => {
		const wake = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", wake);
			waiters?.delete(wake);
			resolve();
		};
		const timer = setTimeout(wake, ms);
		waiters?.add(wake);
		signal.addEventListener("abort", wake);
		if (signal.aborted) wake();
	});
}

const strip = ({ identity: _, ...presence }: Signals): Presence => presence;

export default function activate(orca: OrcaWorkerApi, terminal = new NativeTerminal(), signals = readSignals, readName = localHostName, callHub: CallHub = callHubCli) {
	const remotes = new Map<string, Remote>();
	const jobs = new Map<string, HubJob>();
	const cancelled = new Map<string, number>();
	const local: Pending[] = [];
	let lastError: Status["lastError"] = null;
	let link: Link | null = null;
	let poller: AbortController | undefined;
	let chain: Promise<unknown> = Promise.resolve();

	let name: string | undefined;
	// Read on first use, so a refused name fails only the calls that need it, not the activation.
	const self = () => name ??= readName();
	const changed = () => orca.panels.post("state", {});
	// A status bar item also makes Orca keep this worker running, so a poller is not reaped while idle.
	const bar = () => {
		const item = !link ? { id: "link", visible: false } : { id: "link", visible: true, icon: "link" as const,
			text: link.ok ? "1Password linked" : link.at === null ? "1Password linking" : "1Password not linked", tone: link.ok ? "success" as const : "warning" as const };
		void orca.host.call("statusBar.update", item).catch((error: Error) => orca.log(`The status bar could not be updated: ${error.message}`));
	};
	const busy = (mac: string) => [...jobs.values()].some((entry) => entry.mac === mac && entry.taken && entry.job.kind === "run");
	const recent = (mac: string) => Date.now() - (remotes.get(mac)?.at ?? Number.NEGATIVE_INFINITY) < SEEN_MS;
	const reachable = (mac: string) => !!remotes.get(mac)?.waiters.size || busy(mac) || recent(mac);
	// An idle poller counts only while seen in the last SEEN_MS. A busy one keeps its last presence, with its idle time aged since that presence came.
	const presenceOf = (mac: string, remote: Remote): Presence | string => {
		if (!reachable(mac)) return "unreachable";
		const idle = remote.presence.hid_idle_s;
		return /^\d{1,9}$/.test(idle) ? { ...remote.presence, hid_idle_s: String(Number(idle) + Math.floor((Date.now() - remote.presenceAt) / 1000)) } : remote.presence;
	};
	const here = () => signals().catch(() => {
		throw new Error("This Mac's lock state could not be read.");
	});
	const mode = async () => {
		const stored = await orca.storage.get("mode");
		return typeof stored === "string" ? stored : "auto";
	};
	const config = async (): Promise<Config> => {
		const stored = await orca.storage.get("config");
		if (stored === null || stored === undefined) return { role: "hub", pollers: [] };
		try {
			return parseConfig(stored);
		} catch {
			throw fail("The saved op-approval config is not valid. Send a new one with the config request.", "conflict");
		}
	};
	const pollers = async () => {
		const current = await config();
		return current.role === "hub" ? current.pollers : [];
	};
	const forget = (allowed: string[]) => {
		for (const [mac, remote] of remotes) {
			if (!allowed.includes(mac) || (!reachable(mac) && Date.now() - remote.at > FORGET_MS)) remotes.delete(mac);
		}
	};

	async function runLocal(script: string, signal: AbortSignal, known?: Signals): Promise<string> {
		const { identity } = known ?? await here();
		const entry: Pending = { mac: self(), state: "queued" };
		local.push(entry);
		changed();
		try {
			const output = chain.then(() => {
				signal.throwIfAborted();
				entry.state = "running";
				changed();
				return terminal.run("local", identity, script, signal);
			});
			chain = output.catch(() => undefined);
			return await output;
		} finally {
			local.splice(local.indexOf(entry), 1);
			changed();
		}
	}

	function send(mac: string, body: { kind: "presence" } | { kind: "run"; request: Request }, signal: AbortSignal, answerMs: number): Promise<Done> {
		const job: Job = { id: crypto.randomUUID(), ...body };
		const run = job.kind === "run";
		return new Promise((resolve, reject) => {
			signal.throwIfAborted();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const end = (settle: () => void) => {
				clearTimeout(timer);
				for (const watcher of entry.watchers) watcher();
				signal.removeEventListener("abort", abort);
				jobs.delete(job.id);
				if (run) changed();
				settle();
			};
			const abort = () => {
				if (entry.taken) {
					for (const [id, at] of cancelled) if (Date.now() - at > RUN_MS) cancelled.delete(id);
					cancelled.set(job.id, Date.now());
				}
				end(() => reject(signal.reason));
			};
			const armPickup = () => {
				timer = setTimeout(() => busy(mac) || recent(mac) ? armPickup() : end(() => reject(fail(`${mac} is not connected: its Orca or its op-approval plugin did not pick up the request in ${PICKUP_MS / 1000} s.`, "unavailable"))), PICKUP_MS);
			};
			const entry: HubJob = {
				id: job.id, mac, job, taken: false, watchers: new Set(),
				take() {
					entry.taken = true;
					clearTimeout(timer);
					timer = setTimeout(() => end(() => reject(fail(`${mac} gave no answer in ${answerMs / 1000} s.`, "timeout"))), answerMs);
					if (run) changed();
				},
				settle: (done) => end(() => resolve(done)),
			};
			jobs.set(job.id, entry);
			signal.addEventListener("abort", abort);
			armPickup();
			if (run) changed();
			const [waiter] = remotes.get(mac)?.waiters ?? [];
			waiter?.();
		});
	}

	const ask = (mac: string, signal: AbortSignal): Promise<Presence | string> => send(mac, { kind: "presence" }, signal, PICKUP_MS).then((done) => {
		if (!("presence" in done)) return "unreachable";
		Object.assign(remotes.get(mac)!, { presence: done.presence, presenceAt: Date.now(), at: Date.now() });
		return done.presence;
	}, () => "unreachable");

	async function choose(signal: AbortSignal): Promise<{ mac: string; known?: Signals }> {
		forget(await pollers());
		const others = Promise.all([...remotes].map(async ([mac, remote]) => [mac, remote.waiters.size ? await ask(mac, signal) : presenceOf(mac, remote)] as const));
		const known = await signals().catch(() => undefined);
		const result = pick({ [self()]: known ?? "lock state could not be read", ...Object.fromEntries(await others) });
		if (!result.mac) throw fail(`No Approval Mac was picked: ${result.reason} Unlock a Mac, or choose one in the 1Password approval panel.`, "conflict");
		return { mac: result.mac, known };
	}

	async function runRemote(mac: string, request: Request, signal: AbortSignal): Promise<string> {
		const done = await send(mac, { kind: "run", request }, signal, RUN_MS);
		if ("error" in done) throw new Error(`${mac}: ${done.error}`);
		if (!("output" in done)) throw new Error(`${mac} sent a wrong answer.`);
		return done.output;
	}

	async function serve(tool: string, input: unknown, caller: AbortSignal) {
		const prepared = prepare(tool, input);
		let mac: string | null = null;
		const deadline = new AbortController();
		const timer = setTimeout(() => deadline.abort(fail(`${mac ?? "The Approval Mac"} gave no answer in ${SERVE_MS / 1000} s.`, "timeout")), SERVE_MS);
		const signal = AbortSignal.any([caller, deadline.signal]);
		try {
			const selected = await mode();
			let known: Signals | undefined;
			if (selected === "auto") ({ mac, known } = await choose(signal));
			else if (selected !== self() && !(await pollers()).includes(selected)) throw fail(`${selected} is not a poller of this hub. Choose another Mac in the 1Password approval panel.`, "conflict");
			else mac = selected;
			const output = mac === self() ? await runLocal(prepared.script, signal, known) : await runRemote(mac, prepared.request, signal);
			const value = prepared.answer(parseResponse(output, prepared.field));
			lastError = null;
			return { approvalMac: mac, [prepared.key]: value };
		} catch (error) {
			lastError = { mac, message: (error as Error).message, at: Date.now() };
			throw error;
		} finally {
			clearTimeout(timer);
			changed();
		}
	}

	async function answer(hub: string, job: { id: string; request: RawRequest }, stop: AbortSignal): Promise<Done> {
		const cancel = new AbortController();
		const ended = new AbortController();
		try {
			const prepared = prepare(job.request.tool, job.request.input);
			void callHub(hub, "approver.watch", { id: job.id }, RUN_MS, AbortSignal.any([stop, ended.signal]))
				.then((answer) => parseWatchAnswer(answer) && cancel.abort(new Error("The request was cancelled on the hub.")))
				.catch(() => undefined);
			const raw = await runLocal(prepared.script, AbortSignal.any([stop, cancel.signal, AbortSignal.timeout(POLLER_RUN_MS)]));
			return { id: job.id, output: JSON.stringify({ [prepared.field]: prepared.answer(parseResponse(raw, prepared.field)) }) };
		} catch (error) {
			return { id: job.id, error: (error as Error).message.replace(/\p{Cc}/gu, " ").slice(0, 500) || "The request failed." };
		} finally {
			ended.abort();
		}
	}

	async function poll(hub: string, stop: AbortSignal) {
		const report = (ok: boolean, error: string | null) => {
			if (stop.aborted) return;
			const was = link;
			link = { hub, ok, at: Date.now(), error };
			if (was?.ok !== ok || was.error !== error) {
				changed();
				bar();
			}
		};
		const presence = () => signals().catch(() => parseSignals("")).then(strip);
		while (!stop.aborted) {
			try {
				const job = parseJob(await callHub(hub, "approver.next", { mac: self(), presence: await presence() }, 30_000, stop));
				report(true, null);
				if (job && !stop.aborted) await callHub(hub, "approver.done", job.kind === "presence" ? { id: job.id, presence: await presence() } : await answer(hub, job, stop), 10_000, stop);
			} catch (error) {
				if (stop.aborted) break;
				const message = (error as Error).message;
				orca.log(`Serving ${hub} failed: ${message}`);
				report(false, message);
				await waitOrWake(5000, stop);
			}
		}
	}

	function follow(next: Config) {
		poller?.abort();
		poller = undefined;
		link = null;
		if (next.role === "poller") {
			poller = new AbortController();
			link = { hub: next.hub, ok: false, at: null, error: null };
			void poll(next.hub, poller.signal);
		}
		bar();
	}

	for (const tool of ["list", "actions", "action"]) orca.panels.handle(tool, (input, { signal }) => serve(tool, input, signal));

	orca.panels.handle("approver.next", async (input, { signal }) => {
		const { mac, presence } = parseNext(input);
		if (mac === self()) throw fail(`${mac} is this Mac. Serve it from another Mac.`, "invalid_params");
		const allowed = await pollers();
		if (!allowed.includes(mac)) throw fail(`${mac} is not a poller of this hub. Add it to the hub config.`, "invalid_params");
		forget(allowed);
		const remote = remotes.get(mac) ?? { presence, presenceAt: 0, at: 0, waiters: new Set<() => void>() };
		Object.assign(remote, { presence, presenceAt: Date.now(), at: Date.now() });
		if (!remotes.has(mac)) {
			remotes.set(mac, remote);
			changed();
		}
		const oldest = () => [...jobs.values()].find((entry) => entry.mac === mac && !entry.taken);
		if (!oldest()) await waitOrWake(NEXT_HOLD_MS, signal, remote.waiters);
		const entry = signal.aborted ? undefined : oldest();
		entry?.take();
		return { job: entry?.job ?? null };
	});
	orca.panels.handle("approver.done", async (input) => {
		const done = parseDone(input);
		const entry = jobs.get(done.id);
		if (!entry?.taken) throw fail("Unknown job.", "invalid_params");
		const remote = remotes.get(entry.mac);
		if (remote) remote.at = Date.now();
		entry.settle(done);
		return {};
	});
	orca.panels.handle("approver.watch", async (input, { signal }) => {
		const { id } = parseWatch(input);
		const entry = jobs.get(id);
		if (!cancelled.has(id) && entry?.taken) await waitOrWake(RUN_MS, signal, entry.watchers);
		return { cancelled: cancelled.delete(id) };
	});
	orca.panels.handle("select", async (input) => {
		const selected = parseSelect(input, [self(), ...await pollers()]);
		await orca.storage.set("mode", selected.mode);
		changed();
		return selected;
	});
	orca.panels.handle("config", async (input) => {
		if (input === null || input === undefined) return config();
		const next = parseConfig(input);
		await orca.storage.set("config", next);
		follow(next);
		changed();
		return next;
	});
	orca.panels.handle("status", async (): Promise<Status> => {
		forget(await pollers());
		const read = await signals().catch(() => undefined);
		const now = Date.now();
		return {
			self: self(),
			config: await config(),
			mode: await mode(),
			here: strip(read ?? parseSignals("")),
			auto: pick({ [self()]: read ?? "lock state could not be read", ...Object.fromEntries([...remotes].map(([mac, remote]) => [mac, presenceOf(mac, remote)])) }),
			lastError,
			remotes: Object.fromEntries([...remotes].map(([mac, remote]) => [mac, { secondsAgo: Math.round((now - remote.at) / 1000), reachable: reachable(mac), presence: remote.presence }])),
			pending: [...local, ...[...jobs.values()].filter((entry) => entry.job.kind === "run").map((entry): Pending => ({ mac: entry.mac, state: entry.taken ? "running" : "queued" }))],
			link,
		};
	});

	void config().then(follow, (error: Error) => orca.log(`The op-approval config could not be read: ${error.message}`));
}
