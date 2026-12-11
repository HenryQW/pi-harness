import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type GroupOff, type Groups, isGroup, off, offText, record, resetTime } from "./groups.ts";
import modelPicker from "./model-picker.ts";

const instanceId = randomUUID();
export const sessionKey = (session: string) => `${session}-${instanceId}`;

const INTERVAL = 5 * 60_000;
const STALE_AFTER = 10 * 60_000;
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];
const WARN_BELOW = 25, REARM_AT = 30;
const NO_RESET_HOLD = 24 * 60 * 60_000;

type Window = { name: string; remaining?: number; display?: string; text?: boolean; unlimited?: boolean; balance?: number; amount?: number; limit?: number; unit?: string; resetsAt?: string };
type Card = { provider: string; name: string; kind: string; user?: string; alias?: string; from?: string; plan?: string; windows: Window[]; balance?: string; readAt?: string; error?: string };

// External text can contain terminal control characters; errors are never displayed.
function safe(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 120) : fallback;
}

// Matching identifiers must not be changed by display sanitization.
function identity(value: unknown): string {
	return typeof value === "string" && value.length <= 120 && !/[\x00-\x1f\x7f-\x9f]/.test(value) ? value : "";
}

export function parseCards(output: string): Card[] {
	const data: unknown = JSON.parse(output);
	if (!Array.isArray(data)) throw new Error("Invalid quota response");
	return data.map((item): Card => {
		if (!item || typeof item !== "object" || typeof item.provider !== "string" || !item.provider || !Array.isArray(item.windows)) throw new Error("Invalid quota card");
		return {
			provider: identity(item.provider), name: safe(item.name, item.provider), kind: safe(item.kind, "unknown"),
			user: identity(item.user), alias: safe(item.alias), from: safe(item.from), plan: safe(item.plan),
			balance: safe(item.balance), readAt: safe(item.readAt), error: item.error ? "unavailable" : undefined,
			windows: item.windows.map((window: unknown): Window => {
				if (!window || typeof window !== "object" || !("name" in window) || typeof window.name !== "string") throw new Error("Invalid quota window");
				const w = window as Record<string, unknown>;
				return { name: safe(w.name), remaining: typeof w.remaining === "number" && Number.isFinite(w.remaining) && w.remaining >= 0 && w.remaining <= 100 ? w.remaining : undefined,
					display: safe(w.display), text: w.text === true, unlimited: w.unlimited === true,
					balance: typeof w.balance === "number" && Number.isFinite(w.balance) ? w.balance : undefined,
					amount: typeof w.amount === "number" && Number.isFinite(w.amount) && w.amount >= 0 ? w.amount : undefined,
					limit: typeof w.limit === "number" && Number.isFinite(w.limit) && w.limit >= 0 ? w.limit : undefined, unit: safe(w.unit), resetsAt: safe(w.resetsAt) };
			}),
		};
	});
}

// Mask display text only; account matching keeps the original identifier.
function maskEmails(text: string): string {
	return text.replace(/(?:"(?:[^"\\]|\\.)*"|[\p{L}\p{M}\p{N}_.!#$%&'*+/=?^`{|}~-]+)@[\p{L}\p{M}\p{N}](?:[\p{L}\p{M}\p{N}.-]*[\p{L}\p{M}\p{N}])?/giu, (email) => `${email.startsWith('"') ? "" : Array.from(email)[0]}***${email.slice(email.lastIndexOf("@"))}`);
}

function label(card: Card): string {
	return [card.provider, card.user || card.alias || card.name, card.from && `via ${card.from}`, card.kind, card.plan].filter(Boolean).join(" / ");
}
function stale(card: Card, now: number): boolean {
	const time = Date.parse(card.readAt || "");
	return !Number.isFinite(time) || time > now || now - time >= STALE_AFTER;
}
function extraUsage(card: Card, w: Window): boolean {
	return card.provider.split("/").at(-1) === "claude" && w.name === "Usage credits";
}
function percentWindow(card: Card, w: Window, now: number): boolean {
	const reset = Date.parse(w.resetsAt || "");
	return !extraUsage(card, w) && !w.text && !w.unlimited && w.balance === undefined && w.remaining !== undefined && !(Number.isFinite(reset) && reset <= now);
}
// One account can arrive as a local and a relayed card, such as `claude` and `vps/claude`.
function accountKey(card: Card): string[] {
	return [card.provider.split("/").at(-1)!, card.user || card.alias || card.name];
}
function lowWindows(cards: Card[], now: number, skip?: Card): { card: Card; w: Window }[] {
	const skipped = skip && JSON.stringify(accountKey(skip));
	return cards.filter((card) => !card.error && !stale(card, now) && JSON.stringify(accountKey(card)) !== skipped)
		.flatMap((card) => card.windows.filter((w) => percentWindow(card, w, now) && w.remaining! < WARN_BELOW).map((w) => ({ card, w })));
}
// The footer's own account already shows its lowest window, so this names the lowest window of another account.
function lowElsewhere(cards: Card[], now: number, shown?: Card): string {
	const low = lowWindows(cards, now, shown).sort((a, b) => a.w.remaining! - b.w.remaining!);
	const keys = new Set(low.map(({ card, w }) => JSON.stringify([...accountKey(card), w.name])));
	if (!low.length) return "";
	const { card, w } = low[0];
	return ` · low: ${accountKey(card)[0]} / ${card.alias || card.user || card.name} ${w.name} ${w.remaining}%${keys.size > 1 ? ` +${keys.size - 1}` : ""}`;
}
function windowValue(card: Card, w: Window): string {
	if (extraUsage(card, w)) return w.amount !== undefined && w.limit !== undefined ? `${w.amount} / ${w.limit}${w.unit ? ` ${w.unit}` : ""} used` : "unknown";
	if (w.unlimited) return "unlimited";
	if (w.balance !== undefined) return `${w.balance}${w.unit ? ` ${w.unit}` : ""} balance`;
	if (w.text) return w.display || "unknown";
	return w.remaining === undefined ? "unknown" : `${w.remaining}% remaining`;
}
export function details(cards: Card[], failed: boolean, now = Date.now()): string {
	if (!cards.length) return failed ? "Magpie quota unavailable. Check that Magpie is installed and try /magpie-quota refresh." : "Magpie returned no quota cards.";
	return maskEmails(cards.map((card, index) => {
		const state = [failed || stale(card, now) ? "stale" : "", card.error ? "unavailable" : ""].filter(Boolean).join(", ");
		const windows = card.windows.map((w) => {
			const reset = Date.parse(w.resetsAt || "");
			return `  ${w.name}: ${windowValue(card, w)}${Number.isFinite(reset) && reset <= now ? " (stale)" : ""}${w.resetsAt ? `; resets ${w.resetsAt}` : ""}`;
		});
		if (card.balance) windows.push(`  Balance: ${card.balance}`);
		if (!windows.length) windows.push("  Quota unavailable");
		return `${index + 1}. ${label(card)}${state ? ` (${state})` : ""}\n${windows.join("\n")}\n  Read: ${card.readAt || "unknown"}`;
	}).join("\n\n"));
}
type Route = { id: number; asked: string; model: string; served: string; tries: string[]; done: boolean; status: number; started: number; duration: number; account?: string; quotaProvider?: string };

function routeDetails(route?: Route): string {
	return maskEmails(route
		? `${route.asked || "unknown"} → ${route.model || "unknown"}${!route.done ? " (trying)" : route.status >= 400 ? " (failed)" : ""}${route.served && route.served !== route.model ? ` (served ${route.served})` : ""}${route.tries.length > 1 ? ` · tried ${route.tries.join(" → ")}` : ""} · account ${route.account || "unknown"}`
		: "route unknown · account unknown");
}

export function footer(cards: Card[], failed: boolean, now = Date.now(), selected?: string, route?: Route, groupOff?: GroupOff): { quota: string; model: string } {
	const routedProvider = route?.model.split("/")[0];
	// A relayed route matches the relay's imported card, such as `vps/claude`; a direct route matches a local card.
	const quotaProvider = route?.quotaProvider || routedProvider;
	const matches = route && successful(route) && route.account ? cards.filter((card) => card.user === route.account && Boolean(card.from) === Boolean(route.quotaProvider) && card.kind === "subscription" && card.provider === quotaProvider) : [];
	const card = matches.length === 1 ? matches[0] : undefined;
	const group = selected?.match(/(?:^|\/)group\/(.+)$/)?.[1];
	const name = group ? `${group} group` : selected || route?.asked || "Magpie";
	const served = route?.served ? (route.served.startsWith(`${routedProvider}/`) ? route.served : `${routedProvider}/${route.served}`) : route?.model;
	const state = groupOff ? `group out of quota, ${offText(groupOff, now)}` : !route ? "route unavailable" : !route.done ? "routing" : route.status < 200 || route.status >= 300 ? "route failed" : !card ? "account unavailable" : "";
	const model = `${name}${served ? ` → ${served}` : ""}${route && route.tries.length > 1 ? ` fallback(${route.tries.length - 1})` : ""}${state ? ` · ${state}` : ""}`;
	const low = failed ? "" : lowElsewhere(cards, now, card);
	if (!card) return { quota: maskEmails(`Magpie: quota unavailable${low}`), model: maskEmails(model) };
	const windows = card.windows.filter((w) => !extraUsage(card, w) && !w.text && !w.unlimited && w.balance === undefined && w.remaining !== undefined);
	const w = windows.reduce<Window | undefined>((lowest, value) => !lowest || value.remaining! < lowest.remaining! ? value : lowest, undefined);
	const reset = Date.parse(w?.resetsAt || "");
	const old = failed || stale(card, now) || (Number.isFinite(reset) && reset <= now);
	const account = `${card.provider} / ${card.alias || card.user || card.name}`;
	const quota = card.error || !w ? "quota unavailable" : `${w.name} ${w.remaining}% remaining · resets ${resetTime(reset, now)}`;
	return { quota: maskEmails(`${account} · ${quota}${old ? " · stale" : ""}${low}`), model: maskEmails(model) };
}

function successful(route: Route): boolean {
	return route.done && route.status >= 200 && route.status < 300;
}

async function loadRoute(url: string, session: string, signal: AbortSignal, headers?: HeadersInit): Promise<Route | undefined> {
	const target = new URL("/v1/magpie/route", url);
	target.searchParams.set("session", session);
	const response = await fetch(target, { signal, headers, redirect: "error" });
	if (!response.ok) throw new Error("Route unavailable");
	const data = await response.json() as { session?: unknown; route?: any };
	const r = data.route;
	if (data.session !== session || !r || !Number.isSafeInteger(r.id) || r.id <= 0 || !Array.isArray(r.tries)) return undefined;
	return { id: r.id, asked: identity(r.asked), model: identity(r.model), served: safe(r.served), tries: r.tries.map((t: any) => safe(t?.model)).filter(Boolean), done: r.done === true, status: typeof r.status === "number" ? r.status : 0, started: Date.parse(safe(r.time)), duration: typeof r.ms === "number" ? r.ms : 0 };
}

async function readAccount(url: string, session: string, route: Route, signal: AbortSignal, headers?: HeadersInit): Promise<string | undefined> {
	const usage = new URL("/v1/magpie/usage/requests", url);
	usage.searchParams.set("period", "all");
	usage.searchParams.set("route", String(route.id));
	usage.searchParams.set("limit", "100");
	try {
		for (let offset = 0; offset < 1000; offset += 100) {
			usage.searchParams.set("offset", String(offset));
			const page = await fetch(usage, { signal, headers, redirect: "error" });
			if (!page.ok) break;
			const body = await page.json() as { rows?: any; total?: unknown };
			if (!Array.isArray(body.rows) || typeof body.total !== "number") break;
			const row = body.rows.find((row: any) => row.route_id === route.id && row.session === session && row.provider === route.model.split("/")[0] && (row.model === route.model || row.model === route.model.slice(route.model.indexOf("/") + 1)) && !row.source && row.status >= 200 && row.status < 300);
			if (row) return identity(row.providerAccount) || undefined;
			if (offset + body.rows.length >= body.total || !body.rows.length) break;
		}
	} catch { /* Route remains useful when usage is unavailable. */ }
}

// A local `remote-magpie` provider sends the request to another gateway, which alone records the serving account.
async function readRelay(relay: string, session: string, route: Route, signal: AbortSignal): Promise<void> {
	try {
		const config = JSON.parse(await readFile(join(homedir(), ".config", "magpie", "providers.json"), { encoding: "utf8", signal })) as { providers?: unknown };
		const remote = Array.isArray(config.providers) ? config.providers.find((p: any) => p?.id === relay && p.preset === "remote-magpie") : undefined;
		if (typeof remote?.chat !== "string" || typeof remote.key !== "string" || !remote.key) return;
		const address = new URL(remote.chat);
		if (!/^https?:$/.test(address.protocol) || address.username || address.password) return;
		const headers = { authorization: `Bearer ${remote.key}` };
		const inner = await loadRoute(address.origin, session, signal, headers);
		// The relay keeps only the session's latest route. It must be the same reply and fall inside this request.
		const delay = inner ? inner.started - route.started : NaN;
		if (!inner || !successful(inner) || !route.served || inner.served !== route.served || !(delay >= -2_000 && delay <= route.duration + 2_000)) return;
		const provider = inner.model.split("/")[0];
		if (!provider || provider === "group" || !inner.model.includes("/")) return;
		const account = await readAccount(address.origin, session, inner, signal, headers);
		if (account) { route.quotaProvider = `${relay}/${provider}`; route.account = account; }
	} catch { /* Keep the outer route when the relay lookup fails. */ }
}

async function readRoute(url: string, session: string, signal: AbortSignal, headers?: HeadersInit): Promise<Route | undefined> {
	const route = await loadRoute(url, session, signal, headers);
	if (!route || !successful(route)) return route;
	route.account = await readAccount(url, session, route, signal, headers);
	// A relayed route names the relay and the remote route, such as `vps/claude/opus-5.5`.
	if (!route.account && route.model.split("/").length > 2 && LOOPBACK.includes(new URL(url).hostname)) await readRelay(route.model.split("/")[0], session, route, signal);
	return route;
}

type Model = NonNullable<ExtensionContext["model"]>;

// Credentials go only to the address the model registry resolves for the model.
async function gatewayAuth(ctx: ExtensionContext, model: Model, target: URL): Promise<Headers> {
	if (!/^https?:$/.test(target.protocol)) throw new Error("Invalid gateway protocol");
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok || (auth.baseUrl && new URL(auth.baseUrl).origin !== target.origin)) throw new Error("Gateway authentication unavailable");
	const headers = new Headers();
	for (const [key, value] of Object.entries(auth.headers ?? {})) if (value !== null) headers.set(key, value);
	if (auth.apiKey && !headers.has("authorization")) headers.set("authorization", `Bearer ${auth.apiKey}`);
	return headers;
}

// One short request is the only check Magpie offers: its quota report has no group members or usage caps.
async function probe(ctx: ExtensionContext, model: Model, signal: AbortSignal): Promise<{ status: number; headers: Headers }> {
	const base = new URL(model.baseUrl);
	const headers = await gatewayAuth(ctx, model, base);
	headers.set("content-type", "application/json");
	const response = await fetch(`${model.baseUrl.replace(/\/$/, "")}/chat/completions`, { method: "POST", headers, redirect: "error", signal,
		body: JSON.stringify({ model: model.id, max_tokens: 16, stream: true, messages: [{ role: "user", content: "ping" }] }) });
	await response.body?.cancel();
	return { status: response.status, headers: response.headers };
}

const warnedFile = () => join(getAgentDir(), "config", "pi-magpie", "low-quota.json");

async function readWarned(now: number): Promise<Map<string, number>> {
	try {
		const data: unknown = JSON.parse(await readFile(warnedFile(), "utf8"));
		return new Map(Object.entries(data && typeof data === "object" ? data : {}).filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > now));
	} catch { return new Map(); /* A missing or damaged file means no warning was recorded. */ }
}

async function writeWarned(warned: Map<string, number>): Promise<void> {
	const file = warnedFile(), temp = `${file}.${process.pid}.tmp`;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(temp, JSON.stringify(Object.fromEntries(warned)), { mode: 0o600 });
	await rename(temp, file);
}

export default function (pi: ExtensionAPI) {
	const groups: Groups = new Map();
	let cards: Card[] = [], failed = false, controller: AbortController | undefined;
	let running: Promise<void> | undefined, timer: ReturnType<typeof setInterval> | undefined;
	let active = false, staleTimer: ReturnType<typeof setTimeout> | undefined;
	let gateway: string | undefined, gatewayHeaders: HeadersInit | undefined, route: Route | undefined;
	let routeVersion = 0, routeController: AbortController | undefined, routeTimer: ReturnType<typeof setTimeout> | undefined;
	let requestPending = false;
	// Account window → the time its warning expires. Other Pi windows and later sessions read the same file.
	const warned = new Map<string, number>();
	async function alertLow(ctx: ExtensionContext, next: Card[]) {
		const now = Date.now();
		for (const [key, until] of await readWarned(now)) warned.set(key, until);
		let changed = false;
		for (const [key, until] of warned) if (until <= now) changed = warned.delete(key);
		const notices = new Map<string, { card: Card; parts: string[] }>();
		for (const card of next) {
			if (card.error || stale(card, now)) continue;
			for (const w of card.windows) {
				if (!percentWindow(card, w, now)) continue;
				const key = JSON.stringify([...accountKey(card), w.name]);
				if (w.remaining! >= REARM_AT) { changed = warned.delete(key) || changed; continue; }
				if (w.remaining! >= WARN_BELOW || warned.has(key)) continue;
				const reset = Date.parse(w.resetsAt || "");
				warned.set(key, Number.isFinite(reset) ? reset : now + NO_RESET_HOLD);
				changed = true;
				const account = JSON.stringify(accountKey(card));
				const notice = notices.get(account) ?? { card, parts: [] };
				notice.parts.push(`${w.name} has ${w.remaining}% remaining`);
				notices.set(account, notice);
			}
		}
		// The in-memory record still stops repeats in this session when the file cannot be written.
		if (changed) await writeWarned(warned).catch(() => undefined);
		if (!active) return;
		for (const { card, parts } of notices.values()) ctx.ui.notify(maskEmails(`Magpie ${label(card)}: ${parts.join("; ")}.`), "warning");
	}
	function paint(ctx: ExtensionContext) {
		if (staleTimer) clearTimeout(staleTimer);
		if (!active || !ctx.hasUI) return;
		const now = Date.now();
		if (ctx.model?.provider !== "magpie") return;
		const groupOff = off(groups, ctx.model.id, now);
		const status = footer(cards, failed, now, ctx.model.id, route, groupOff);
		ctx.ui.setStatus("magpie-quota", status.quota);
		ctx.ui.setStatus("magpie-model", status.model);
		const nextStale = cards.flatMap((card) => [Date.parse(card.readAt || "") + STALE_AFTER, ...card.windows.map((window) => Date.parse(window.resetsAt || ""))]).filter((time) => time > now && time <= now + STALE_AFTER);
		if (groupOff) nextStale.push(groupOff.until);
		if (nextStale.length) { staleTimer = setTimeout(() => paint(ctx), Math.min(...nextStale) - now); staleTimer.unref(); }
	}
	async function refresh(ctx: ExtensionContext, force = false, restart = false): Promise<void> {
		while (running) {
			await running;
			if ((!force && !restart) || !active) return;
		}
		const current = new AbortController();
		controller = current;
		running = (async () => {
			try {
				let output: string;
				const model = ctx.model;
				const target = model?.provider === "magpie" && model.baseUrl ? new URL(model.baseUrl) : undefined;
				const remote = target && !LOOPBACK.includes(target.hostname);
				if (remote && model) {
					const headers = await gatewayAuth(ctx, model, target);
					const response = await fetch(new URL("/v1/magpie/quotas", target.origin), { headers, redirect: "error", signal: AbortSignal.any([current.signal, AbortSignal.timeout(20_000)]) });
					if (!response.ok) throw new Error("Quota unavailable");
					output = JSON.stringify((await response.json()).data);
					if (current.signal.aborted || !active) return;
					gateway = target.origin;
					gatewayHeaders = headers;
				} else if (force || !gateway) {
					const result = await pi.exec("magpie", force ? ["quota", "--json"] : ["status", "--json"], { signal: current.signal, timeout: 20_000, maxBuffer: 1_048_576 });
					if (result.code !== 0 || result.killed || result.truncated) throw new Error("Magpie command failed");
					output = result.stdout;
					if (!force) {
						const status = JSON.parse(output);
						if (!status.running || typeof status.url !== "string") throw new Error("Magpie gateway unavailable");
						const address = new URL(status.url);
						if (!/^https?:$/.test(address.protocol) || !LOOPBACK.includes(address.hostname)) throw new Error("Gateway is not local");
						gateway = address.origin;
					}
				} else output = "";
				// The kept report can be empty and never advances. A plain read reuses a reading under a minute old.
				if (!force && !remote) {
					const response = await fetch(new URL("/v1/magpie/quotas", gateway), { signal: AbortSignal.any([current.signal, AbortSignal.timeout(20_000)]) });
					if (!response.ok) throw new Error("Quota unavailable");
					output = JSON.stringify((await response.json()).data);
				}
				const next = parseCards(output);
				if (!current.signal.aborted && active) { cards = next; failed = false; if (!force) void updateRoute(ctx); await alertLow(ctx, next); }
			} catch {
				if (!current.signal.aborted && active) { failed = true; if (!force) { gateway = undefined; gatewayHeaders = undefined; route = undefined; ++routeVersion; } }
			} finally {
				if (controller === current) { controller = undefined; running = undefined; paint(ctx); }
			}
		})();
		return running;
	}
	async function updateRoute(ctx: ExtensionContext, attempt = 0) {
		if (routeTimer) clearTimeout(routeTimer);
		const version = ++routeVersion;
		routeController?.abort();
		const current = new AbortController();
		routeController = current;
		const model = ctx.model;
		if (!active || requestPending || model?.provider !== "magpie" || !gateway) return;
		try {
			if (model.baseUrl && new URL(model.baseUrl).origin !== gateway) throw new Error("Different gateway");
			const found = await readRoute(gateway, sessionKey(ctx.sessionManager.getSessionId()), AbortSignal.any([current.signal, AbortSignal.timeout(5_000)]), gatewayHeaders);
			if (active && version === routeVersion) route = found?.asked === model.id ? found : undefined;
		} catch {
			if (active && version === routeVersion) route = undefined;
		}
		if (active && version === routeVersion) {
			paint(ctx);
			if ((!route && attempt < 5) || (route && (!route.done || (route.status >= 200 && route.status < 300 && !route.account && attempt < 5)))) {
				routeTimer = setTimeout(() => { void updateRoute(ctx, route && !route.done ? 0 : attempt + 1); }, 2_000);
				routeTimer.unref();
			}
		}
	}
	pi.on("before_provider_headers", (event, ctx) => {
		if (ctx.model?.provider !== "magpie") return;
		for (const key of Object.keys(event.headers)) if (key.toLowerCase() === "x-magpie-session") delete event.headers[key];
		event.headers["X-Magpie-Session"] = sessionKey(ctx.sessionManager.getSessionId());
		requestPending = true;
		route = undefined;
		if (routeTimer) clearTimeout(routeTimer);
		routeController?.abort();
		++routeVersion;
		paint(ctx);
	});
	pi.on("after_provider_response", (event, ctx) => {
		requestPending = false;
		const id = ctx.model?.provider === "magpie" ? ctx.model.id : "";
		if (isGroup(id) && record(groups, id, event.status, event.headers, Date.now()) === "off" && ctx.hasUI)
			ctx.ui.notify(`Magpie ${id} is ${offText(groups.get(id)!, Date.now())}: every member is out of quota or at its usage cap. Run /magpie-groups recheck to try it again.`, "warning");
		void updateRoute(ctx);
	});
	pi.on("turn_end", (_event, ctx) => { requestPending = false; void updateRoute(ctx); });

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		active = true;
		if (ctx.model?.provider === "magpie") ctx.ui.setStatus("magpie-quota", "Magpie: loading");
		void refresh(ctx);
		timer = setInterval(() => { void refresh(ctx); }, INTERVAL);
		timer.unref();
	});
	pi.on("model_select", (event, ctx) => {
		controller?.abort();
		gateway = undefined;
		gatewayHeaders = undefined;
		cards = [];
		requestPending = false;
		route = undefined;
		if (routeTimer) clearTimeout(routeTimer);
		routeController?.abort();
		++routeVersion;
		if (event.model.provider !== "magpie") {
			ctx.ui.setStatus("magpie-quota", undefined);
			ctx.ui.setStatus("magpie-model", undefined);
		}
		else { paint(ctx); void refresh(ctx, false, true); }
	});
	pi.on("session_shutdown", (_event, ctx) => {
		active = false;
		if (routeTimer) clearTimeout(routeTimer);
		routeController?.abort();
		++routeVersion;
		if (timer) clearInterval(timer);
		if (staleTimer) clearTimeout(staleTimer);
		staleTimer = undefined;
		timer = undefined;
		controller?.abort();
		controller = undefined;
		running = undefined;
		if (ctx.hasUI) {
			ctx.ui.setStatus("magpie-quota", undefined);
			ctx.ui.setStatus("magpie-model", undefined);
		}
	});
	const groupModels = (ctx: ExtensionContext) => ctx.modelRegistry.getAvailable().filter((model) => model.provider === "magpie" && isGroup(model.id));
	async function recheck(ctx: ExtensionContext, models: Model[]): Promise<string[]> {
		const lines = await Promise.all(models.map(async (model) => {
			const answer = await probe(ctx, model, AbortSignal.timeout(60_000)).catch(() => undefined);
			if (answer) record(groups, model.id, answer.status, answer.headers, Date.now());
			const state = off(groups, model.id, Date.now());
			const checked = answer && (answer.status === 402 || answer.status === 429 || (answer.status >= 200 && answer.status < 300));
			return `${model.id}: ${[!checked && `not checked${answer ? ` (HTTP ${answer.status})` : ""}`, state ? offText(state, Date.now()) : checked && "on"].filter(Boolean).join(", ")}`;
		}));
		paint(ctx);
		return lines;
	}
	modelPicker(pi, (id) => off(groups, id, Date.now()));
	pi.registerCommand("magpie-quota", {
		description: "Show Magpie quota details, or refresh them and recheck groups that are off",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			if (args.trim() && args.trim() !== "refresh") { ctx.ui.notify("Usage: /magpie-quota [refresh]", "error"); return; }
			if (running) await running;
			if (!active) return;
			let checked: string[] = [];
			if (args.trim() === "refresh") [, checked] = await Promise.all([refresh(ctx, true), groups.size ? recheck(ctx, groupModels(ctx).filter((model) => off(groups, model.id, Date.now()))) : []]);
			if (active) ctx.ui.notify(`Magpie: ${routeDetails(route)}\n\n${details(cards, failed)}${checked.length ? `\n\nGroups rechecked:\n${checked.join("\n")}` : ""}`, failed ? "warning" : "info");
		},
	});
	pi.registerCommand("magpie-groups", {
		description: "Show which Magpie groups are off, or recheck every group",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			if (args.trim() && args.trim() !== "recheck") { ctx.ui.notify("Usage: /magpie-groups [recheck]", "error"); return; }
			const models = groupModels(ctx);
			if (!models.length) { ctx.ui.notify("No Magpie groups are available.", "warning"); return; }
			const now = Date.now();
			const lines = args.trim() ? await recheck(ctx, models) : models.map((model) => {
				const state = off(groups, model.id, now);
				return `${model.id}: ${state ? offText(state, now) : "on"}`;
			});
			ctx.ui.notify(`Magpie groups:\n${lines.join("\n")}`, lines.some((line) => / off |not checked/.test(line)) ? "warning" : "info");
		},
	});
}
