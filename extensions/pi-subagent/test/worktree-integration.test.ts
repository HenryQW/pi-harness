import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkedOutRef, commitLeftovers, integrateWorktrees } from "../extensions/worktree-integration.ts";

async function repository(t: { after: (fn: () => Promise<void>) => void }) {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "worktree-integration-")));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git("init", "-q");
	for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) git("config", key!, value!);
	await writeFile(join(cwd, "base.txt"), "base");
	git("add", "base.txt");
	git("commit", "-qm", "base");
	return { cwd, git, head: git("rev-parse", "HEAD") };
}

test("leftover commits exclude Pi runtime state", async (t) => {
	const { cwd, git } = await repository(t);
	await writeFile(join(cwd, "work.txt"), "work");
	await mkdir(join(cwd, ".context", "pi-harness", "pi-deps"), { recursive: true });
	await writeFile(join(cwd, ".context", "pi-harness", "pi-deps", "install.log"), "secret");
	const commit = await commitLeftovers(cwd, "Fix Parser");
	assert.equal(git("log", "-1", "--format=%s", commit!), "chore(subagent): commit remaining work for fix parser");
	assert.equal(git("show", "--name-only", "--format=", commit!), "work.txt");
	assert.equal(await commitLeftovers(cwd, "Again"), undefined, "only excluded runtime state remains");
});

test("integration refuses a busy checkout, a switched branch, and an operation in progress without touching HEAD", async (t) => {
	const { cwd, git, head } = await repository(t);
	const launchRef = await checkedOutRef(cwd);
	git("switch", "-qc", "feature");
	await writeFile(join(cwd, "feature.txt"), "feature");
	git("add", "feature.txt");
	git("commit", "-qm", "feat: feature");
	git("switch", "-q", "-");
	const targets = [{ path: join(cwd, "absent"), branch: "feature", baseCommit: head }];
	let reserved = 0;
	const reserve = async () => { reserved++; return () => { reserved--; }; };

	const busy = await integrateWorktrees({ cwd, launchRef, targets, waitMs: 0, reserve: async () => { throw new Error("Main call in flight"); } });
	assert.deepEqual(busy, [{ integrated: false, reason: "Main's checkout stayed busy (Main call in flight)" }]);

	const switched = await integrateWorktrees({ cwd, launchRef: "refs/heads/other", targets, reserve });
	assert.match((switched[0] as { reason: string }).reason, /has refs\/heads\/\S+ checked out, not refs\/heads\/other/);

	assert.deepEqual(await integrateWorktrees({ cwd, launchRef: "detached", targets, reserve }), [{ integrated: false, reason: "Main's checkout has a detached HEAD" }]);

	await writeFile(join(cwd, "staged.txt"), "staged");
	git("add", "staged.txt");
	assert.deepEqual(await integrateWorktrees({ cwd, launchRef, targets, reserve }), [{ integrated: false, reason: "Main's checkout has staged changes" }]);
	assert.equal(git("diff", "--cached", "--name-only"), "staged.txt", "staged work is untouched");
	git("rm", "-q", "--cached", "staged.txt");
	await rm(join(cwd, "staged.txt"));

	await writeFile(join(cwd, ".git", "MERGE_HEAD"), `${head}\n`);
	const merging = await integrateWorktrees({ cwd, launchRef, targets, reserve });
	assert.match((merging[0] as { reason: string }).reason, /MERGE_HEAD/);
	await rm(join(cwd, ".git", "MERGE_HEAD"));

	await writeFile(join(cwd, "feature.txt"), "unstaged work");
	const refused = await integrateWorktrees({ cwd, launchRef, targets, reserve });
	assert.match((refused[0] as { reason: string }).reason, /would be overwritten.*; aborted$/s);
	assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "unstaged work", "a refused cherry-pick keeps unstaged work");
	assert.equal(git("status", "--porcelain"), "?? feature.txt", "no sequencer state is left");
	await rm(join(cwd, "feature.txt"));

	assert.equal(git("rev-parse", "HEAD"), head);
	assert.equal(reserved, 0, "every reservation is released");
	const integrated = await integrateWorktrees({ cwd, launchRef, targets, reserve });
	assert.equal(integrated[0]!.integrated, true);
	assert.equal(git("rev-parse", "HEAD"), git("rev-parse", "feature"), "an unchanged base fast-forwards");
	assert.match((integrated[0] as { cleanup?: string }).cleanup ?? "", /git worktree remove failed/, "a failed cleanup is reported, not hidden");
});
