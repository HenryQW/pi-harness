import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { answerReference, bindPrerequisites, prerequisitePacket } from "../extensions/prerequisite-evidence.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { Check } from "typebox/value";
import {
	checkoutNote,
	DelegateTaskParameters,
	snapshotCheckout,
	MAX_WORKFLOW_ENTRIES,
	identifyWorkflowEntries,
	parseDelegateTask,
	parseWorkflow as parseDirectWorkflow,
	runForegroundWorkflow as runEntries,
	runDependencyGraph,
	holdsCheckout,
	writesCheckout,
	type DelegationRunner,
	type ParsedWorkflow,
} from "../extensions/workflow.ts";

const delegation = (task = "work") => ({ role: "worker", name: "Test work", task, access: "read" as const, kind: "text" as const });
const parseWorkflow = (value: unknown) => parseDirectWorkflow(
	value && typeof value === "object" && !Array.isArray(value) ? { mode: "direct", ...value } : value,
);
const runForegroundWorkflow = (id: string, workflow: ParsedWorkflow, run: DelegationRunner, signal?: AbortSignal) =>
	runEntries(workflow.mode, identifyWorkflowEntries(id, workflow), run, signal);

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

test("parses and normalizes each explicit workflow mode", () => {
	assert.deepEqual(parseWorkflow({
		role: " worker ",
		name: " Inspect auth flow ",
		task: " inspect ",
		access: "write",
		model: " provider/model ",
		modelClass: "fast",
	}), {
		mode: "single",
		delegations: [{
			role: "worker",
			kind: "text",
			name: "Inspect auth flow",
			task: "inspect",
			access: "write",
			model: "provider/model",
			modelClass: "fast",
		}],
	});
	assert.deepEqual(parseWorkflow({ tasks: [delegation("one"), delegation("two")] }), {
		mode: "parallel",
		delegations: [delegation("one"), delegation("two")],
	});
	assert.deepEqual(parseWorkflow({ chain: [delegation("one"), delegation("two")] }), {
		mode: "chain",
		delegations: [delegation("one"), delegation("two")],
	});

	for (const modelClass of ["fast", "balanced", "frontier", "ultra", "fav"]) {
		assert.equal(parseWorkflow({ ...delegation(), modelClass }).delegations[0]!.modelClass, modelClass);
	}
	assert.equal(parseWorkflow({ tasks: Array.from({ length: MAX_WORKFLOW_ENTRIES }, () => delegation()) }).delegations.length, 8);
	assert.equal(parseWorkflow({ chain: Array.from({ length: MAX_WORKFLOW_ENTRIES }, () => delegation()) }).delegations.length, 8);
});

test("provider schemas keep string enums and strict runtime validation", () => {
	const schema = JSON.parse(JSON.stringify(DelegateTaskParameters));
	assert.equal(schema.type, "object");
	assert.equal(schema.anyOf, undefined);
	for (const [name, values] of Object.entries({ access: ["read", "write"], kind: ["text"], modelClass: ["fast", "balanced", "frontier", "ultra", "fav"] })) {
		assert.equal(schema.properties[name].type, "string");
		assert.deepEqual([...schema.properties[name].enum].sort(), values.sort());
		for (const value of [null, 42, "unknown"]) {
			const input = { mode: "direct", ...delegation(), [name]: value };
			assert.equal(Check(DelegateTaskParameters, input), false);
			assert.throws(() => parseDirectWorkflow(input));
		}
	}
	assert.ok(Check(DelegateTaskParameters, { mode: "direct", ...delegation() }));
	assert.ok(!Check(DelegateTaskParameters, { mode: "isolated", id: "check", goal: "Inspect", tasks: [
		{ id: "inspect", kind: "text", role: "worker", modelClass: "ultra", requirements: "Inspect", deliverable: "Report", dependsOn: [], contextFrom: [] },
	] }));
});

test("rejects caller thinking in representative workflow modes", () => {
	for (const value of [{ ...delegation(), thinking: "high" }, { tasks: [{ ...delegation(), thinking: "high" }] }]) {
		assert.throws(() => parseWorkflow(value), /declared tool schema/);
	}
});

test("rejects malformed workflow shape boundaries", () => {
	assert.throws(() => parseDirectWorkflow(delegation()), /required properties mode/);
	const nine = Array.from({ length: MAX_WORKFLOW_ENTRIES + 1 }, () => delegation());
	for (const value of [
		null,
		[],
		"workflow",
		{ ...delegation(), extra: true },
		{ ...delegation(), background: "yes" },
		{ tasks: delegation() },
		{ chain: delegation() },
		{ tasks: [] },
		{ chain: [] },
		{ tasks: nine },
		{ chain: nine },
		{ tasks: [null] },
		{ chain: [{ ...delegation(), extra: true }] },
		{ tasks: [{ ...delegation(), background: true }] },
		{ chain: [{ ...delegation(), tasks: [delegation()] }] },
		{ tasks: [{ ...delegation(), chain: [delegation()] }] },
		{ tasks: [{ role: "worker", access: "read" }] },
	]) assert.throws(() => parseWorkflow(value), /declared tool schema/);

	for (const value of [
		{},
		{ background: true },
		{ ...delegation(), tasks: [delegation()] },
		{ tasks: [delegation()], chain: [delegation()] },
		{ ...delegation(), tasks: [delegation()], chain: [delegation()] },
	]) assert.throws(() => parseWorkflow(value), /exactly one/);

	for (const value of [{ role: "worker", access: "read" }, { name: "Test work", access: "read" }, { task: "work", access: "read" }, { role: "worker", task: "work", access: "read" }]) {
		assert.throws(() => parseWorkflow(value), /requires role, name, task, and access/);
	}
});

test("rejects invalid delegation values without cross-product duplication", () => {
	for (const [name, value] of [
		["empty role", { ...delegation(), role: "" }],
		["blank role", { ...delegation(), role: " \n " }],
		["NUL role", { ...delegation(), role: "work\0er" }],
		["newline role", { ...delegation(), role: "work\ner" }],
		["terminal escape role", { ...delegation(), role: "work\u001ber" }],
		["C1 role", { ...delegation(), role: "work\u009ber" }],
		["empty name", { ...delegation(), name: "" }],
		["blank name", { ...delegation(), name: "\t" }],
		["30-character name", { ...delegation(), name: "x".repeat(30) }],
		["empty task", { ...delegation(), task: "" }],
		["blank task", { ...delegation(), task: "\t" }],
		["NUL task", { ...delegation(), task: "wo\0rk" }],
		["empty model", { ...delegation(), model: "" }],
		["newline model", { ...delegation(), model: "provider\n/model" }],
		["terminal escape model", { ...delegation(), model: "provider/\u001bmodel" }],
		["C1 model", { ...delegation(), model: "provider/\u009bmodel" }],
		["unknown model class", { ...delegation(), modelClass: "slow" }],
		["blank model class", { ...delegation(), modelClass: " " }],
	] as Array<[string, Record<string, unknown>]>) assert.throws(() => parseWorkflow(value), `${name} in single mode`);

	assert.throws(() => parseWorkflow({ tasks: [{ ...delegation(), name: "line\nbreak" }] }), "control in parallel mode");
	assert.throws(() => parseWorkflow({ chain: [{ ...delegation(), model: "p\0m" }] }), "NUL in chain mode");
	assert.equal(parseWorkflow({ ...delegation("first line\nsecond line") }).delegations[0]!.task, "first line\nsecond line");
});

test("continueFrom accepts direct references and continues each worker at most once", () => {
	assert.equal(parseWorkflow({ ...delegation(), continueFrom: "D7.1" }).delegations[0]!.continueFrom, "D7.1");
	assert.deepEqual(parseWorkflow({ chain: [delegation(), { ...delegation(), continueFrom: "D12.3" }] }).delegations.map(({ continueFrom }) => continueFrom), [undefined, "D12.3"]);
	for (const continueFrom of ["D0.1", "D7", "d7.1", "D7.1 ", "I7.1", ""]) {
		assert.throws(() => parseWorkflow({ ...delegation(), continueFrom }), /declared tool schema/, continueFrom);
	}
	assert.throws(() => parseWorkflow({ continueFrom: "D7.1", tasks: [delegation()] }), /exactly one/);
	assert.throws(() => parseWorkflow({ tasks: [{ ...delegation(), continueFrom: "D7.1" }, { ...delegation(), continueFrom: "D7.1" }] }), /at most once/);
});

test("runs a single delegation exactly once", async () => {
	const calls: string[] = [];
	await runForegroundWorkflow("call", parseWorkflow(delegation()), (entry) => {
		calls.push(entry.id);
		return entry.delegation.task;
	});
	assert.deepEqual(calls, ["call:single:0"]);
});

test("runs parallel entries concurrently and waits for every callback after a failure", async () => {
	const gates = Array.from({ length: 3 }, () => deferred<string>());
	const started: string[] = [];
	const running = runForegroundWorkflow("call", parseWorkflow({
		tasks: [delegation("zero"), delegation("one"), delegation("two")],
	}), async (entry) => {
		started.push(entry.id);
		return await gates[entry.index]!.promise;
	});
	await setImmediate();
	assert.deepEqual(started, ["call:parallel:0", "call:parallel:1", "call:parallel:2"]);
	let settled = false;
	void running.then(() => { settled = true; });
	gates[1]!.reject(new Error("worker failed"));
	gates[2]!.resolve("two");
	await setImmediate();
	assert.equal(settled, false);
	gates[0]!.resolve("zero");
	assert.equal(await running, undefined);
});

test("parallel parent abort starts nothing when pre-aborted and otherwise waits for cleanup", async () => {
	const preAborted = new AbortController();
	const preAbortReason = new Error("already aborted");
	preAborted.abort(preAbortReason);
	let calls = 0;
	await assert.rejects(runForegroundWorkflow("call", parseWorkflow({
		tasks: [delegation("never")],
	}), () => {
		calls++;
		return "unexpected";
	}, preAborted.signal), (error) => error === preAbortReason);
	assert.equal(calls, 0);

	const controller = new AbortController();
	const reason = new Error("parent aborted");
	const gates = Array.from({ length: 3 }, () => deferred<string>());
	const started: number[] = [];
	const cleaned: number[] = [];
	const running = runForegroundWorkflow("call", parseWorkflow({
		tasks: [delegation("zero"), delegation("one"), delegation("two")],
	}), async (entry) => {
		started.push(entry.index);
		try {
			const execution = await gates[entry.index]!.promise;
			controller.signal.throwIfAborted();
			return execution;
		} finally {
			cleaned.push(entry.index);
		}
	}, controller.signal);
	await setImmediate();
	assert.deepEqual(started, [0, 1, 2]);

	let settled = false;
	void running.then(() => { settled = true; }, () => { settled = true; });
	controller.abort(reason);
	gates[0]!.resolve("zero");
	gates[1]!.resolve("one");
	await setImmediate();
	assert.equal(settled, false);
	gates[2]!.resolve("two");
	await assert.rejects(running, (error) => error === reason);
	assert.deepEqual(cleaned, [0, 1, 2]);
});

test("chains immediate successful assistant output by explicit placeholder only", async () => {
	const seenTasks: string[] = [];
	const outputs = ["one $& {previous}", "two", "three", "four"];
	const ids: string[] = [];
	await runForegroundWorkflow("call", parseWorkflow({ chain: [
		delegation("first:{previous}"),
		delegation("twice [{previous}] [{previous}]"),
		delegation("fixed task"),
		delegation("last {previous}"),
	] }), (entry) => {
		ids.push(entry.id);
		seenTasks.push(entry.delegation.task);
		return outputs[entry.index]!;
	});
	assert.deepEqual(seenTasks, [
		"first:",
		"twice [one $& {previous}] [one $& {previous}]",
		"fixed task",
		"last three",
	]);
	assert.deepEqual(ids, ["call:chain:0", "call:chain:1", "call:chain:2", "call:chain:3"]);
});

test("live chains accept 16 MiB and reject one additional literal byte before dispatch", async () => {
	const answer = "é".repeat(4096);
	for (const suffix of ["", "x"]) {
		const workflow = parseWorkflow({ chain: [delegation("first"), delegation("{previous}".repeat(2048) + suffix)] });
		let calls = 0;
		const result = runForegroundWorkflow("limit", workflow, ({ index, delegation }) => {
			calls++;
			if (index === 1) assert.equal(Buffer.byteLength(delegation.task), 16 * 1024 * 1024);
			return answer;
		});
		if (suffix) await assert.rejects(result, /Expanded chain input exceeds/);
		else await result;
		assert.equal(calls, suffix ? 1 : 2);
	}
});

test("chain fails fast on child failure and thrown callback rejection", async () => {
	const childCalls: number[] = [];
	await runForegroundWorkflow("call", parseWorkflow({
		chain: [delegation("first"), delegation("second"), delegation("never")],
	}), (entry) => {
		childCalls.push(entry.index);
		if (entry.index === 1) throw new Error("child failed");
		return "first output";
	});
	assert.deepEqual(childCalls, [0, 1]);

	const thrownCalls: number[] = [];
	await runForegroundWorkflow("call", parseWorkflow({
		chain: [delegation("first"), delegation("never")],
	}), (entry) => {
		thrownCalls.push(entry.index);
		throw new Error("launch failed");
	});
	assert.deepEqual(thrownCalls, [0]);
});

test("chain parent abort rethrows its reason without launching a later step", async () => {
	const controller = new AbortController();
	const reason = new Error("parent aborted");
	const first = deferred<string>();
	const calls: number[] = [];
	const running = runForegroundWorkflow("call", parseWorkflow({
		chain: [delegation("first"), delegation("never")],
	}), (entry) => {
		calls.push(entry.index);
		return first.promise;
	}, controller.signal);
	await setImmediate();
	assert.deepEqual(calls, [0]);

	controller.abort(reason);
	first.reject(new Error("child cleanup rejected"));
	await assert.rejects(running, (error) => error === reason);
	assert.deepEqual(calls, [0]);
});


test("direct schema excludes changesets and their writer-only fields", () => {
	for (const value of [
		{ ...delegation(), kind: "changeset" },
		{ tasks: [{ ...delegation(), checks: [{ command: "true", args: [] }] }] },
		{ chain: [{ ...delegation(), kind: "changeset" }] },
	]) {
		assert.throws(() => parseWorkflow(value), /declared tool schema/);
	}
	assert.throws(() => parseWorkflow({ ...delegation(), kind: "changeset" }), /shared checkout/);
	assert.throws(() => parseWorkflow({ ...delegation(), background: false }), /declared tool schema/);
});

test("declared paths belong only to direct write tasks", () => {
	assert.deepEqual(parseWorkflow({ ...delegation(), access: "write", paths: [" src/** "] }).delegations[0]!.paths, ["src/**"]);
	assert.throws(() => parseWorkflow({ ...delegation(), paths: ["src/**"] }), /paths requires access "write"/);
	assert.throws(() => parseWorkflow({ ...delegation(), access: "write", paths: ["../src"] }), /repo-relative glob/);
	assert.throws(() => parseDelegateTask({ mode: "isolated", id: "request", goal: "Change", tasks: [{ id: "task", kind: "text", role: "scout",
		requirements: "Inspect", deliverable: "Report", dependsOn: [], contextFrom: [], paths: ["src/**"] }] }), /Isolated delegation is retired/);
});

test("a failed checkout snapshot becomes a note, never a task failure", async () => {
	assert.deepEqual(await checkoutNote(process.cwd(), new Error("x"), true), { kind: "unavailable", check: "change report", reason: "x" });
	assert.deepEqual(await checkoutNote(process.cwd(), new Error("x"), false), { kind: "unavailable", check: "stale-read check", reason: "x" });
});

test("a changed staged object is visible with identical status and working bytes", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-snapshot-index-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd });
	git("init", "-q");
	const name = "file with\tspace\n.txt";
	const stage = async (text: string) => {
		await writeFile(join(cwd, name), text);
		git("add", "--", name);
		await writeFile(join(cwd, name), "working bytes");
	};
	await stage("first staged version");
	const before = await snapshotCheckout(cwd);
	await stage("second staged version");
	const change = await checkoutNote(cwd, before, true);
	assert.ok(change?.kind === "changes");
	assert.deepEqual(change.report.paths, [{ path: name }]);
	assert.deepEqual(await checkoutNote(cwd, before, false), { kind: "stale" });
});

test("a checkout snapshot reads a worktree rename source as a path, not a status entry", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-snapshot-rename-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd });
	git("init", "-q");
	await writeFile(join(cwd, "a.txt"), "rename detection needs enough shared content\n".repeat(5));
	git("add", "."); git("commit", "-qm", "base");
	await rename(join(cwd, "a.txt"), join(cwd, "b.txt"));
	git("add", "-N", "b.txt");
	assert.deepEqual([...(await snapshotCheckout(cwd))!.entries.keys()].sort(), ["a.txt", "b.txt"]);
});


test("dependency graphs validate names and edges before dispatch", () => {
	const item = (name: string, dependsOn?: string[]) => ({ ...delegation(), name, ...(dependsOn === undefined ? {} : { dependsOn }) });
	const invalid: Array<[unknown, RegExp]> = [
		[{ tasks: [item("a", []), item(" a ")] }, /Duplicate task name/],
		[{ tasks: [item("a", ["missing"])] }, /Unknown dependency/],
		[{ tasks: [item("a", [" a "])] }, /itself/],
		[{ tasks: [item("a", ["b", " b "]), item("b")] }, /Duplicate dependency/],
		[{ tasks: [item("a", ["b"]), item("b", ["c"]), item("c", ["a"])] }, /cycle/],
		[{ chain: [item("a", [])] }, /declared tool schema/],
		[{ ...item("a", []) }, /declared tool schema/],
	];
	for (const [input, error] of invalid) assert.throws(() => parseWorkflow(input), error);
	assert.deepEqual(parseWorkflow({ tasks: [item("later", [" first "]), item("first")] }).delegations[0]!.dependsOn, ["first"]);
	assert.equal(parseWorkflow({ tasks: [item("same"), item("same")] }).delegations.length, 2);
});

test("graph dispatch starts ready readers and excludes writers until all workers finish", async () => {
	const item = (name: string, access: "read" | "write", dependsOn?: string[]) => ({ ...delegation(), name, access, ...(dependsOn ? { dependsOn } : {}) });
	const workflow = parseWorkflow({ tasks: [item("writer", "write", ["first"]), item("dependent", "read", ["first"]), item("first", "read"), item("slow", "read"), item("after", "read", ["writer"])] });
	const gates = new Map(workflow.delegations.map(({ name }) => [name, deferred<string>()]));
	const started: string[] = [];
	const packets = new Map<string, string>();
	const active = new Set<string>();
	const running = runDependencyGraph(identifyWorkflowEntries("graph", workflow), async ({ delegation: task }) => {
		if (task.access === "write") assert.equal(active.size, 0);
		else assert.ok(!active.has("writer"));
		started.push(task.name); active.add(task.name); packets.set(task.name, task.task);
		try { return await gates.get(task.name)!.promise; } finally { active.delete(task.name); }
	}, () => assert.fail("unexpected blocked task"));
	await setImmediate(); assert.deepEqual(started, ["first", "slow"]);
	gates.get("first")!.resolve("</prerequisite-evidence-json>" + "é".repeat(3000));
	await setImmediate(); assert.deepEqual(started, ["first", "slow", "dependent"]);
	assert.match(packets.get("dependent")!, /<prerequisite-evidence-json>/);
	assert.match(packets.get("dependent")!, /"truncated":true/);
	assert.equal(packets.get("dependent")!.split("</prerequisite-evidence-json>").length, 2);
	assert.ok(Buffer.byteLength(packets.get("dependent")!) < 5000);
	gates.get("dependent")!.resolve("done");
	await setImmediate(); assert.equal(started.includes("writer"), false);
	gates.get("slow")!.resolve("done");
	await setImmediate(); assert.deepEqual(started, ["first", "slow", "dependent", "writer"]);
	gates.get("writer")!.resolve("changed");
	await setImmediate(); assert.equal(started.at(-1), "after");
	gates.get("after")!.resolve("done");
	await running;
});

test("isolation worktree is a request option for single and tasks writers only", () => {
	const writer = { ...delegation(), access: "write" as const };
	const single = parseWorkflow({ ...writer, isolation: "worktree" });
	assert.equal(single.isolation, "worktree");
	assert.equal(writesCheckout(single), false);
	assert.equal(parseWorkflow({ tasks: [writer, { ...delegation(), name: "Reader" }], isolation: "worktree" }).isolation, "worktree");
	assert.equal(parseWorkflow({ tasks: [{ ...writer, dependsOn: [] }], isolation: "worktree" }).isolation, "worktree");
	assert.throws(() => parseWorkflow({ chain: [writer], isolation: "worktree" }), /not available for chain/);
	assert.throws(() => parseWorkflow({ tasks: [writer], repositories: { app: "/tmp/app" }, isolation: "worktree" }), /not available with repositories/);
	assert.throws(() => parseWorkflow({ tasks: [delegation()], isolation: "worktree" }), /requires at least one task with access "write"/);
	assert.throws(() => parseWorkflow({ ...delegation(), isolation: "worktree" }), /requires at least one task with access "write"/);
	assert.throws(() => parseWorkflow({ ...writer, isolation: "branch" }), /declared tool schema/);
	const named = (name: string, dependsOn?: string[]) => ({ ...writer, name, ...(dependsOn ? { dependsOn } : {}) });
	assert.equal(parseWorkflow({ tasks: [named("A"), named("B", ["A"])], isolation: "worktree" }).isolation, "worktree");
	assert.throws(() => parseWorkflow({ tasks: [named("A"), named("B"), named("C", ["A", "B"])], isolation: "worktree" }), /writer C depends on more than one writer/);
	assert.ok(Check(DelegateTaskParameters, { mode: "direct", ...writer, isolation: "worktree" }));
});

test("graph overlaps worktree writers with readers but keeps checkout writers exclusive", async () => {
	for (const isolation of ["worktree", undefined] as const) {
		const item = (name: string, access: "read" | "write") => ({ ...delegation(), name, access, dependsOn: [] });
		const workflow = parseWorkflow({ tasks: [item("one", "write"), item("two", "write"), item("reader", "read")], ...(isolation ? { isolation } : {}) });
		const gates = new Map(workflow.delegations.map(({ name }) => [name, deferred<string>()]));
		const started: string[] = [];
		const running = runDependencyGraph(identifyWorkflowEntries("graph", workflow), ({ delegation: task }) => {
			started.push(task.name);
			return gates.get(task.name)!.promise;
		}, () => assert.fail("unexpected blocked task"), undefined, undefined, undefined, (task) => holdsCheckout(workflow, task));
		await setImmediate();
		if (isolation) assert.deepEqual(started, ["one", "two", "reader"], "worktree writers and the reader run together");
		else assert.deepEqual(started, ["one"], "a checkout writer runs alone");
		for (const name of ["one", "two", "reader"]) { gates.get(name)!.resolve("done"); await setImmediate(); }
		await running;
		assert.equal(started.length, 3);
	}
});

test("graph blocks descendants and continues unrelated branches after failure", async () => {
	const item = (name: string, dependsOn: string[] = []) => ({ ...delegation(), name, dependsOn });
	const workflow = parseWorkflow({ tasks: [item("grandchild", ["child"]), item("child", ["bad"]), item("bad"), item("good"), item("successor", ["good"])] });
	const started: string[] = [];
	const blocked: Array<[string, readonly string[]]> = [];
	await runDependencyGraph(identifyWorkflowEntries("graph", workflow), ({ delegation: task }) => {
		started.push(task.name);
		if (task.name === "bad") throw new Error("failed");
		return "evidence";
	}, (entry, failed) => blocked.push([entry.delegation.name, failed]));
	assert.deepEqual(started, ["bad", "good", "successor"]);
	assert.deepEqual(blocked, [["child", ["bad"]], ["grandchild", ["child"]]]);
});


test("graph stops dispatch after termination becomes uncertain and still marks failed descendants", async () => {
	const workflow = parseWorkflow({ tasks: [
		{ ...delegation(), name: "failed", access: "write", dependsOn: [] },
		{ ...delegation(), name: "blocked", dependsOn: ["failed"] },
		{ ...delegation(), name: "other", dependsOn: [] },
	] });
	let safe = true;
	const started: string[] = [];
	const blocked: string[] = [];
	await runDependencyGraph(identifyWorkflowEntries("graph", workflow), (entry) => {
		started.push(entry.delegation.name); safe = false; throw new Error("termination unproved");
	}, (entry) => blocked.push(entry.delegation.name), undefined, () => safe);
	assert.deepEqual(started, ["failed"]);
	assert.deepEqual(blocked, ["blocked"]);
});

test("verification is writer-only, structured, and bounded across the workflow", () => {
	const verification = { criteria: "tests pass", checks: [{ executable: "node", args: ["--test"], timeoutMs: 1000 }] };
	assert.deepEqual(parseWorkflow({ ...delegation(), access: "write", verification }).delegations[0]!.verification, verification);
	assert.throws(() => parseWorkflow({ ...delegation(), verification }), /requires access/);
	for (const invalid of [
		{ ...verification, checks: [{ executable: "node", args: [], timeoutMs: 2_147_483_648 }] },
		{ ...verification, checks: [{ executable: "node", args: ["bad\0arg"], timeoutMs: 1 }] },
		{ ...verification, checks: [{ executable: " ", args: [], timeoutMs: 1 }] },
	]) assert.throws(() => parseWorkflow({ ...delegation(), access: "write", verification: invalid }));
	const writer = { ...delegation(), access: "write", verification };
	assert.equal(parseWorkflow({ tasks: Array.from({ length: 5 }, () => writer) }).delegations.length, 5);
	assert.throws(() => parseWorkflow({ ...writer, verification: { ...verification, checks: Array(4).fill(verification.checks[0]) } }));
});


test("a dependent retains the verified bytes after the original answer is replaced", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "subagent-prerequisite-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "answer.md");
	const text = "draft\n".repeat(900) + "final value 37";
	await writeFile(path, text, { mode: 0o400 });
	const packet = prerequisitePacket("Read the final value", [{ name: "source", output: text, complete: true, fullAnswer: answerReference(path, text) }]);
	const task = bindPrerequisites(packet.task, packet.references);
	const [{ fullAnswer }] = JSON.parse(task.split("<prerequisite-evidence-json>\n")[1]!.split("\n</prerequisite-evidence-json>")[0]!);
	assert.notEqual(fullAnswer.path, path);
	t.after(() => rm(dirname(fullAnswer.path), { recursive: true, force: true }));
	await rename(path, join(root, "previous.md"));
	await writeFile(path, "wrong answer", { mode: 0o400 });
	assert.equal(await readFile(fullAnswer.path, "utf8"), text);
});
