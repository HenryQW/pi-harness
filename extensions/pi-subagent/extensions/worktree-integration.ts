import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runGit, type GitRunner } from "../dist/git-process.js";

export type IntegrationTarget = { path: string; branch: string; baseCommit: string };
/** `cleanup` names a cleanup step that failed after a successful cherry-pick. */
export type Integration = { integrated: true; head: string; cleanup?: string } | { integrated: false; reason: string };

// Another extension's private runtime state (for example dependency install logs) is never committed.
const RUNTIME_STATE = ":(top,exclude).context/pi-harness";
const IN_PROGRESS = ["CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_HEAD", "rebase-merge", "rebase-apply", "sequencer"];
const RESERVE_WAIT_MS = 60_000;
const RESERVE_POLL_MS = 500;

const diagnostic = (result: { code: number; stderr: string }) => `git exited ${result.code}: ${result.stderr.trim().slice(0, 200) || "no diagnostic"}`;

/** The ref that Main's checkout has checked out, or `detached`. */
export async function checkedOutRef(cwd: string, run: GitRunner = runGit): Promise<string> {
	const result = await run(["symbolic-ref", "-q", "HEAD"], cwd);
	return result.code === 0 ? result.stdout.trim() : "detached";
}

/** Commit what a worktree writer left uncommitted, so finished work is not discarded. Returns the new commit, if any. */
export async function commitLeftovers(cwd: string, name: string, run: GitRunner = runGit): Promise<string | undefined> {
	const added = await run(["add", "-A", "--", ".", RUNTIME_STATE], cwd);
	if (added.code !== 0) throw new Error(`Cannot stage leftover changes: ${diagnostic(added)}`);
	if ((await run(["diff", "--cached", "--quiet"], cwd)).code === 0) return undefined;
	const committed = await run(["commit", "-q", "-m", `chore(subagent): commit remaining work for ${name.toLowerCase()}`], cwd);
	if (committed.code !== 0) throw new Error(`Cannot commit leftover changes: ${diagnostic(committed)}`);
	return (await run(["rev-parse", "HEAD"], cwd)).stdout.trim();
}

/**
 * Cherry-pick succeeded worktree branches, in order, into Main's checkout under a short checkout reservation,
 * then remove each integrated worktree and branch. The first failure aborts its cherry-pick and leaves it and
 * every later branch for Main.
 */
export async function integrateWorktrees(input: {
	cwd: string;
	launchRef: string;
	targets: readonly IntegrationTarget[];
	reserve: () => Promise<() => void>;
	run?: GitRunner;
	signal?: AbortSignal;
	waitMs?: number;
}): Promise<Integration[]> {
	const { cwd, targets, run = runGit } = input;
	const skip = (reason: string, from = 0): Integration[] => targets.slice(from).map(() => ({ integrated: false, reason }));
	// Deleting the branch would leave the integrated commits reachable only from a detached HEAD.
	if (input.launchRef === "detached") return skip("Main's checkout has a detached HEAD");
	let release: (() => void) | undefined;
	for (const deadline = Date.now() + (input.waitMs ?? RESERVE_WAIT_MS); ;) {
		try { release = await input.reserve(); break; } catch (error) {
			if (Date.now() >= deadline || input.signal?.aborted) return skip(`Main's checkout stayed busy (${error instanceof Error ? error.message.slice(0, 200) : String(error)})`);
		}
		await sleep(RESERVE_POLL_MS, undefined, { signal: input.signal }).catch(() => {});
	}
	try {
		const ref = await checkedOutRef(cwd, run);
		if (ref !== input.launchRef) return skip(`Main's checkout has ${ref} checked out, not ${input.launchRef}`);
		const inProgress = async () => {
			for (const name of IN_PROGRESS) {
				const path = await run(["rev-parse", "--git-path", name], cwd);
				if (path.code !== 0) return `cannot inspect Main's checkout: ${diagnostic(path)}`;
				if (existsSync(resolve(cwd, path.stdout.trim()))) return `a Git operation (${name}) is in progress in Main's checkout`;
			}
		};
		const busy = await inProgress();
		if (busy) return skip(busy);
		// `cherry-pick --abort` resets the index to HEAD, so staged work would be lost; Git itself protects unstaged files.
		if ((await run(["diff", "--cached", "--quiet"], cwd)).code !== 0) return skip("Main's checkout has staged changes");
		const results: Integration[] = [];
		for (const [index, target] of targets.entries()) {
			if (input.signal?.aborted) return [...results, ...skip("the workflow was cancelled", index)];
			const before = (await run(["rev-parse", "HEAD"], cwd)).stdout.trim();
			const picked = await run(["cherry-pick", "--ff", `${target.baseCommit}..${target.branch}`], cwd);
			if (picked.code !== 0) {
				const conflicts = (await run(["diff", "--name-only", "--diff-filter=U", "-z"], cwd)).stdout.split("\0").filter(Boolean);
				const picking = existsSync(resolve(cwd, (await run(["rev-parse", "--git-path", "CHERRY_PICK_HEAD"], cwd)).stdout.trim()));
				// Abort only what this cherry-pick applied; a refusal before any commit leaves only sequencer state to drop.
				await run(["cherry-pick", picking || (await run(["rev-parse", "HEAD"], cwd)).stdout.trim() !== before ? "--abort" : "--quit"], cwd);
				const after = (await run(["rev-parse", "HEAD"], cwd)).stdout.trim();
				const left = await inProgress();
				const reason = conflicts.length ? `cherry-pick conflicted in ${conflicts.slice(0, 5).join(", ")}${conflicts.length > 5 ? ", …" : ""}; aborted` : `cherry-pick failed (${diagnostic(picked)}); aborted`;
				results.push({ integrated: false, reason: after === before && !left ? reason : `${reason}, but ${left ?? `HEAD is ${after.slice(0, 12)}, not ${before.slice(0, 12)}`}; inspect Main's checkout` });
				return [...results, ...skip("an earlier worktree branch did not integrate", index + 1)];
			}
			const head = (await run(["rev-parse", "HEAD"], cwd)).stdout.trim();
			const removed = await run(["worktree", "remove", target.path], cwd);
			const deleted = removed.code === 0 ? await run(["branch", "-D", target.branch], cwd) : undefined;
			const cleanup = removed.code !== 0 ? `git worktree remove failed (${diagnostic(removed)})` : deleted!.code !== 0 ? `git branch -D failed (${diagnostic(deleted!)})` : undefined;
			results.push({ integrated: true, head, ...(cleanup ? { cleanup } : {}) });
		}
		return results;
	} finally { release?.(); }
}
