import { currentRexBlock, resolveMultiplexer } from "@henryqw/pi-rex";

/** Where this Pi process runs: a Herdr pane or a Rex block. Undefined outside both. */
export type Place =
	| { kind: "herdr"; paneId: string }
	| { kind: "rex"; block: string };

/**
 * Choose Herdr mode or Rex mode once, through the shared `multiplexer` setting of `@henryqw/pi-rex`.
 * Herdr mode keeps its existing requirement: `HERDR_ENV=1` and a pane ID.
 */
export function currentPlace(env: NodeJS.ProcessEnv = process.env): Place | undefined {
	const mode = resolveMultiplexer(env).mode;
	if (mode === "herdr") {
		const paneId = env.HERDR_PANE_ID?.trim();
		return env.HERDR_ENV === "1" && paneId ? { kind: "herdr", paneId } : undefined;
	}
	if (mode === "rex") {
		const block = currentRexBlock(env);
		return block ? { kind: "rex", block } : undefined;
	}
	return undefined;
}

/** The message for a feature that has no Rex mode yet. */
export const herdrOnly = (feature: string) =>
	`${feature} requires a Herdr pane. Rex mode does not support it yet, because it uses Herdr worktree workspaces or Herdr socket identity.`;
