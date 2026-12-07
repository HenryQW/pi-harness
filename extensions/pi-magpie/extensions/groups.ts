// A routing group answers 402 or 429 only after every member is out of quota, held by a usage cap, or refused.
const MIN_OFF = 15 * 60_000;
const MAX_OFF = 7 * 24 * 60 * 60_000;

export type GroupOff = { until: number; status: number };
export type Groups = Map<string, GroupOff>;

export const isGroup = (id: string) => /(?:^|\/)group\/[^/]+$/.test(id);

export function resetTime(reset: number, now: number): string {
	if (!Number.isFinite(reset) || reset <= now) return "?";
	const minutes = Math.ceil((reset - now) / 60_000);
	const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), remainder = minutes % 60;
	return `~${[days && `${days}d`, hours && `${hours}h`, remainder && `${remainder}m`].filter(Boolean).join(" ")}`;
}

function retryAfter(headers: Headers | Record<string, string>, now: number): number {
	const value = headers instanceof Headers ? headers.get("retry-after") : Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
	if (!value) return 0;
	const seconds = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
	return Number.isFinite(seconds) ? seconds : 0;
}

/** Records a group answer and returns the change it made, if any. Other statuses say nothing about quota. */
export function record(groups: Groups, id: string, status: number, headers: Headers | Record<string, string>, now: number): "off" | "on" | undefined {
	if (status >= 200 && status < 300) return groups.delete(id) ? "on" : undefined;
	if (status !== 402 && status !== 429) return undefined;
	const wasOff = off(groups, id, now);
	groups.set(id, { until: now + Math.min(MAX_OFF, Math.max(MIN_OFF, retryAfter(headers, now))), status });
	return wasOff ? undefined : "off";
}

/** Returns the group's off state, and forgets it once its time has passed. */
export function off(groups: Groups, id: string, now: number): GroupOff | undefined {
	const state = groups.get(id);
	if (state && state.until <= now) groups.delete(id);
	return state && state.until > now ? state : undefined;
}

export const offText = (state: GroupOff, now: number) => `off ${resetTime(state.until, now)} (HTTP ${state.status})`;
