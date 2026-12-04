import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	addUsage,
	capEphemeralSubagentOutput,
	createEphemeralSubagentExecutor,
	EphemeralSubagentError,
	EXECUTION_BUDGET_ENV,
	type EphemeralSubagentActivityEvent,
	type EphemeralSubagentExecutor,
	type PiLaunch,
} from "../src/index.ts";

const timeout = { idleMs: 1_000, maxMs: 2_000 };
const launch: PiLaunch = { env: {}, args: [] };
const successfulRunner = `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));\n`;

function simulateActivePi(t: import("node:test").TestContext): void {
	const previousMarker = process.env.PI_CODING_AGENT;
	const previousTitle = process.title;
	process.env.PI_CODING_AGENT = "true";
	process.title = "pi";
	t.after(() => {
		if (previousMarker === undefined) delete process.env.PI_CODING_AGENT;
		else process.env.PI_CODING_AGENT = previousMarker;
		process.title = previousTitle;
	});
}

async function useRunner(
	t: import("node:test").TestContext,
	source: string,
	cleanup?: (cwd: string) => Promise<void>,
): Promise<string> {
	simulateActivePi(t);
	const cwd = await mkdtemp(join(tmpdir(), "pi-subagent-ephemeral-"));
	const runner = join(cwd, "fake-pi.mjs");
	const previous = process.argv[1];
	await writeFile(runner, source);
	process.argv[1] = runner;
	t.after(async () => {
		await cleanup?.(cwd);
		process.argv[1] = previous;
		await rm(cwd, { recursive: true, force: true });
	});
	return cwd;
}

function executor(maxConcurrency = 1, maxTokens?: number): EphemeralSubagentExecutor {
	return createEphemeralSubagentExecutor({ maxConcurrency, maxTokens, timeout });
}

function prepared(cwd: string, task = "work", childLaunch = launch) {
	return { launch: childLaunch, task, cwd };
}

function usage(multiplier: number, totalFromProvider?: boolean) {
	return {
		input: 1 * multiplier,
		output: 2 * multiplier,
		cacheRead: 3 * multiplier,
		cacheWrite: 4 * multiplier,
		cacheWrite1h: 1 * multiplier,
		reasoning: 2 * multiplier,
		totalTokens: 10 * multiplier,
		cost: {
			input: 0.1 * multiplier,
			output: 0.2 * multiplier,
			cacheRead: 0.3 * multiplier,
			cacheWrite: 0.4 * multiplier,
			total: (totalFromProvider ? 7 : 1) * multiplier,
			...(totalFromProvider === undefined ? {} : { totalFromProvider }),
		},
	};
}

test("retry uses one prepared launch and holds the permit across a confirmed EAGAIN", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	const originalSpawn = childProcess.spawn;
	const calls: Array<{ args: readonly string[]; budget: string }> = [];
	let failFirst!: () => void;
	const spawnMock = t.mock.method(childProcess, "spawn", ((command: string, args: readonly string[], options: any) => {
		calls.push({ args: [...args], budget: options.env[EXECUTION_BUDGET_ENV] });
		if (calls.length > 1) return originalSpawn(command, args, options);
		const child = new ChildProcess();
		Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough() });
		failFirst = () => {
			child.emit("error", Object.assign(new Error("resource unavailable"), { code: "EAGAIN" }));
			child.emit("close", -35, null);
		};
		return child;
	}) as typeof childProcess.spawn);
	syncBuiltinESMExports();
	t.after(() => { spawnMock.mock.restore(); syncBuiltinESMExports(); });
	const pool = executor(1, 50);
	const preparations: string[] = [];
	const endings: string[] = [];
	const first = pool.run({ retryReadOnlySpawn: true, onProcessEnd: (reason) => endings.push(reason), prepare: async () => {
		preparations.push("first");
		return prepared(cwd, "same turn");
	} });
	await new Promise<void>((resolve) => setImmediate(resolve));
	const second = pool.run({ prepare: async () => { preparations.push("second"); return prepared(cwd, "queued"); } });
	assert.deepEqual(preparations, ["first"]);
	failFirst();
	assert.equal((await first).output, "done");
	assert.equal((await second).output, "done");
	assert.deepEqual(preparations, ["first", "second"]);
	assert.deepEqual(endings, ["exited"]);
	assert.equal(calls.length, 3);
	assert.deepEqual(calls[0]!.args, calls[1]!.args);
	assert.deepEqual(JSON.parse(calls[0]!.budget), JSON.parse(calls[1]!.budget));
	assert.equal(JSON.parse(calls[1]!.budget).maxTokens, 50);
});

test("retry requires a transient failure with no child and is bounded to one attempt", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	let scenario: "twice" | "writer" | "other" | "pid" | "exit" | "abort" | "timeout" | "executed" | "sync" | "spawn-event" | "output" = "twice";
	let attempts = 0;
	let controller = new AbortController();
	if (process.platform !== "win32") t.mock.method(process, "kill", () => true);
	const spawnMock = t.mock.method(childProcess, "spawn", (() => {
		attempts++;
		if (scenario === "sync") throw Object.assign(new Error("spawn failed"), { code: "EAGAIN" });
		const child = new ChildProcess();
		Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough() });
		if (scenario === "pid") Object.assign(child, { pid: 99999999 });
		const finish = () => {
			if (scenario === "abort") controller.abort(new Error("cancelled"));
			if (scenario === "spawn-event") child.emit("spawn");
			if (scenario === "output") child.stdout!.emit("data", "partial");
			if (scenario === "exit" || scenario === "executed") child.emit("exit", 1, null);
			if (scenario !== "executed") child.emit("error", Object.assign(new Error("spawn failed"), { code: scenario === "other" ? "ENOENT" : "EAGAIN" }));
			child.emit("close", scenario === "executed" ? 1 : null);
		};
		if (scenario === "timeout") setTimeout(finish, 40);
		else setImmediate(finish);
		return child;
	}) as typeof childProcess.spawn);
	syncBuiltinESMExports();
	t.after(() => { spawnMock.mock.restore(); syncBuiltinESMExports(); });
	for (scenario of ["twice", "writer", "other", "pid", "exit", "abort", "timeout", "executed", "sync", "spawn-event", "output"] as const) {
		attempts = 0;
		controller = new AbortController();
		const endings: string[] = [];
		const pool = scenario === "timeout" ? createEphemeralSubagentExecutor({ maxConcurrency: 1, timeout: { idleMs: 10, maxMs: 20 } }) : executor();
		const running = pool.run({
			retryReadOnlySpawn: scenario !== "writer",
			signal: controller.signal,
			onProcessEnd: (reason) => endings.push(reason),
			prepare: async () => prepared(cwd),
		});
		if (scenario === "executed") assert.equal((await running).outcome, "failure");
		else await assert.rejects(running, (error) => error instanceof EphemeralSubagentError
			&& error.code === (scenario === "abort" ? "aborted" : scenario === "timeout" ? "timeout" : "spawn"));
		assert.equal(attempts, scenario === "twice" || scenario === "sync" ? 2 : 1, scenario);
		assert.deepEqual(endings, scenario === "pid" || scenario === "spawn-event" || scenario === "output" ? [] : [scenario === "exit" || scenario === "executed" ? "exited" : "not-started"], scenario);
	}
});

test("native direct enables spawn retry only for reads", async () => {
	const { runNativeDirect } = await import("../extensions/direct-native.ts");
	for (const write of [false, true]) {
		let retry: boolean | undefined;
		const cause = new Error("stop before prepare");
		await assert.rejects(runNativeDirect({
			executor: { run: async (input) => { retry = input.retryReadOnlySpawn; throw cause; } },
			signal: new AbortController().signal, cwd: "/", role: "reader", task: "inspect", answerBytes: 100,
			write, requireSuccess: false, prepare: async () => { throw cause; },
			onProcessEnd: () => {}, onSession: () => {}, onTokens: () => {}, onActivity: () => {}, onUsage: () => {},
		}), (error) => error === cause);
		assert.equal(retry, !write);
	}
});

test("executor acquires FIFO permits before prepare without consuming child deadlines", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	const calls: number[] = [];
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
	const run = (id: number) => executorInstance.run({
		prepare: async () => {
			calls.push(id);
			if (id === 1) await firstGate;
			return prepared(cwd, `task-${id}`);
		},
	});
	const executorInstance = createEphemeralSubagentExecutor({
		maxConcurrency: 1,
		timeout: { idleMs: 500, maxMs: 1000 },
	});
	const runs = [run(1), run(2), run(3)];
	await new Promise<void>((resolve) => setTimeout(resolve, 600));
	assert.deepEqual(calls, [1]);
	releaseFirst();
	await Promise.all(runs);
	assert.deepEqual(calls, [1, 2, 3]);
});

test("workflow limits share FIFO admission across overlapping budgets", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	const pool = createEphemeralSubagentExecutor({ maxConcurrency: 2, timeout });
	const serial = pool.withLimits({ maxConcurrency: 1, timeout });
	const started: string[] = [];
	const release: Array<() => void> = [];
	const run = (worker: EphemeralSubagentExecutor, name: string) => worker.run({ prepare: async () => {
		started.push(name);
		await new Promise<void>((resolve) => release.push(resolve));
		return prepared(cwd);
	} });
	const first = run(pool, "first");
	const second = run(pool, "second");
	const third = run(serial, "serial");
	const fourth = run(pool, "last");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ["first", "second"]);
	release[0]!();
	await first;
	assert.deepEqual(started, ["first", "second"]);
	release[1]!();
	await second;
	assert.deepEqual(started, ["first", "second", "serial"]);
	release[2]!();
	await third;
	assert.deepEqual(started, ["first", "second", "serial", "last"]);
	release[3]!();
	await fourth;
});

test("pre-spawn process-end observer failures keep their type and release admission", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	const pool = executor();
	const cause = new Error("observer failed");
	for (const preparationFails of [true, false]) {
		const controller = new AbortController();
		await assert.rejects(pool.run({
			signal: controller.signal,
			prepare: async () => {
				if (preparationFails) throw new Error("preparation failed");
				controller.abort();
				return prepared(cwd);
			},
			onProcessEnd: (reason) => { assert.equal(reason, "not-started"); throw cause; },
		}), (error) => error instanceof EphemeralSubagentError && error.code === "callback" && error.cause === cause);
	}
	assert.equal((await pool.run({ prepare: async () => prepared(cwd) })).outcome, "success");
});

test("executor can omit elapsed-time expiry while preserving its child budget", async (t) => {
	const cwd = await useRunner(t, `const budget = JSON.parse(process.env.${EXECUTION_BUDGET_ENV});
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(budget.maxMs) }], stopReason: "stop" } }));`);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const untimed = createEphemeralSubagentExecutor({ maxConcurrency: 1, timeout: { idleMs: 60 * 60_000, maxMs: null } });
	const running = untimed.run({ prepare: async () => prepared(cwd) });
	await new Promise<void>((resolve) => setImmediate(resolve));
	t.mock.timers.tick(31 * 60_000);
	assert.equal((await running).output, "null");
});

test("queued abort never calls prepare and preserves the abort cause", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
	const executorInstance = executor();
	const first = executorInstance.run({ prepare: async () => {
		await firstGate;
		return prepared(cwd, "first");
	} });
	let preparedQueued = false;
	const controller = new AbortController();
	const queued = executorInstance.run({
		signal: controller.signal,
		prepare: async () => {
			preparedQueued = true;
			return prepared(cwd, "queued");
		},
	});
	const cause = new Error("cancelled by caller");
	controller.abort(cause);
	await assert.rejects(queued, (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "aborted");
		assert.equal(error.cause, cause);
		return true;
	});
	assert.equal(preparedQueued, false);
	releaseFirst();
	await first;
});

test("malformed run signal rejects before prepare without leaking a permit", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	const executorInstance = executor();
	let prepareCalled = false;
	await assert.rejects(executorInstance.run({
		signal: {} as AbortSignal,
		prepare: async () => {
			prepareCalled = true;
			return prepared(cwd, "malformed");
		},
	}), TypeError);
	assert.equal(prepareCalled, false);
	assert.equal((await executorInstance.run({ prepare: async () => prepared(cwd, "valid") })).output, "done");
});

test("executor merges env, owns its child budget, and launches active Pi without a shell", async (t) => {
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), inherited: process.env.EPHEMERAL_INHERITED, override: process.env.EPHEMERAL_OVERRIDE, budget: process.env.${EXECUTION_BUDGET_ENV} }) }], stopReason: "stop" } }));\n`);
	const previousInherited = process.env.EPHEMERAL_INHERITED;
	const previousOverride = process.env.EPHEMERAL_OVERRIDE;
	process.env.EPHEMERAL_INHERITED = "parent";
	process.env.EPHEMERAL_OVERRIDE = "parent";
	t.after(() => {
		if (previousInherited === undefined) delete process.env.EPHEMERAL_INHERITED;
		else process.env.EPHEMERAL_INHERITED = previousInherited;
		if (previousOverride === undefined) delete process.env.EPHEMERAL_OVERRIDE;
		else process.env.EPHEMERAL_OVERRIDE = previousOverride;
	});

	const before = Date.now();
	const result = await executor(1, 2_000).run({ prepare: async () => prepared(cwd, "quoted task; echo unsafe", {
		env: { EPHEMERAL_OVERRIDE: "child", [EXECUTION_BUDGET_ENV]: "caller cannot override" },
		args: ["--model", "test/model"],
	}) });
	const after = Date.now();
	assert.equal(result.outcome, "success");
	const observed = JSON.parse(result.output);
	const budget = JSON.parse(observed.budget);
	assert.deepEqual({ ...observed, budget }, {
		argv: ["--mode", "json", "-p", "--model", "test/model", "Task: quoted task; echo unsafe"],
		cwd: await realpath(cwd),
		inherited: "parent",
		override: "child",
		budget: { maxTurns: 50, maxMs: 2_000, startedAt: budget.startedAt, maxTokens: 2_000 },
	});
	assert.ok(budget.startedAt >= before && budget.startedAt <= after);
});

test("executor captures its active Pi invocation before later argv mutation", async (t) => {
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "captured" }], stopReason: "stop" } }));\n`);
	const executorInstance = executor();
	const redirected = join(cwd, "redirected.mjs");
	await writeFile(redirected, `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "redirected" }], stopReason: "stop" } }));\n`);
	process.argv[1] = redirected;
	assert.equal((await executorInstance.run({ prepare: async () => prepared(cwd) })).output, "captured");
});

test("Bun virtual entrypoints reuse the active executable instead of PATH", async (t) => {
	simulateActivePi(t);
	const cwd = await mkdtemp(join(tmpdir(), "pi-subagent-bun-invocation-"));
	const previous = process.argv[1];
	t.after(async () => {
		process.argv[1] = previous;
		await rm(cwd, { recursive: true, force: true });
	});
	for (const entry of ["/$bunfs/root/pi", "B:/~BUN/root/pi", "B:\\~BUN\\root\\pi"]) {
		process.argv[1] = entry;
		const result = await executor().run({
			prepare: async () => prepared(cwd, "work", { env: { PATH: "" }, args: [] }),
		});
		assert.equal(result.outcome, "failure");
		assert.match(result.stderr, /(?:bad|unknown|illegal) option/i);
	}
});

test("executor frames split UTF-8 JSON and bounds streamed and final output", async (t) => {
	const cwd = await useRunner(t, `const update = Buffer.from(JSON.stringify({ type: "message_update", usage: { totalTokens: 1 }, assistantMessageEvent: { type: "text_delta", delta: "partial 🙂" } }) + "\\n");
const split = update.indexOf(Buffer.from("🙂")) + 2;
process.stdout.write(update.subarray(0, split));
setTimeout(() => {
	process.stdout.write(update.subarray(split));
	console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "🙂".repeat(20_000) }], stopReason: "end" } }));
}, 20);
`);
	const updates: string[] = [];
	const result = await executor().run({
		onUpdate: (text) => updates.push(text),
		prepare: async () => prepared(cwd),
	});
	const expected = capEphemeralSubagentOutput("🙂".repeat(20_000));
	assert.equal(updates[0], "partial 🙂");
	assert.equal(result.output, expected);
	assert.equal(result.output.includes("�"), false);
	assert.ok(Buffer.byteLength(result.output, "utf8") <= 50 * 1024);
});

test("executor retains separator-caused truncation without duplicate streamed updates", async (t) => {
	const partial = "x".repeat(50 * 1024);
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "message_update", assistantMessageEvent: { type: "text_start" } });
event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x".repeat(50 * 1024) } });
event({ type: "message_update", assistantMessageEvent: { type: "text_start" } });
`);
	const updates: string[] = [];
	const result = await executor().run({
		onUpdate: (text) => updates.push(text),
		prepare: async () => prepared(cwd),
	});
	assert.deepEqual(updates, [partial]);
	assert.equal(result.output, capEphemeralSubagentOutput(`${partial}\n`));
	assert.equal(result.outputTruncated, true);
});

test("executor reports bounded assistant output truncation for success and failure outcomes", async (t) => {
	const literalMarker = "[Output truncated: 1 bytes omitted]";
	const oversized = "x".repeat(60 * 1024);
	const cwd = await useRunner(t, `const task = process.argv.at(-1);
const failure = task.includes("failure");
const text = task.includes("large") ? "x".repeat(60 * 1024) : "[Output truncated: 1 bytes omitted]";
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: failure ? "error" : "stop" } }));
if (failure) process.exitCode = 2;
`);
	for (const [task, outcome, expectedOutput, outputTruncated] of [
		["success-small", "success", literalMarker, false],
		["success-large", "success", oversized, true],
		["failure-small", "failure", literalMarker, false],
		["failure-large", "failure", oversized, true],
	] as const) {
		const result = await executor().run({ prepare: async () => prepared(cwd, task) });
		assert.equal(result.outcome, outcome);
		assert.equal(result.output, capEphemeralSubagentOutput(expectedOutput));
		assert.equal(result.outputTruncated, outputTruncated);
	}
});

test("executor discards oversized known lifecycle events", async (t) => {
	const cwd = await useRunner(t, `const event = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "end" } });
event({ type: "agent_end", messages: [{ role: "toolResult", content: "x".repeat(2 * 1024 * 1024) }] });
`);
	assert.equal((await executor().run({ prepare: async () => prepared(cwd) })).output, "done");
});

test("only recognized Pi events renew the idle deadline and maximum runtime still wins", async (t) => {
	const cwd = await useRunner(t, `if (process.argv.at(-1) === "Task: invalid") {
	process.on("SIGTERM", () => {});
	setInterval(() => {
		process.stdout.write('{"type":"message_update"\\n');
		console.log(JSON.stringify({ type: "heartbeat" }));
		process.stderr.write("still here\\n");
	}, 25);
} else {
	setInterval(() => console.log(JSON.stringify({ type: "message_update", usage: { totalTokens: 1 } })), 25);
}
`);
	const deadlineExecutor = createEphemeralSubagentExecutor({
		maxConcurrency: 1,
		timeout: { idleMs: 500, maxMs: 1_000 },
	});
	for (const [task, message] of [
		["invalid", /without a recognized Pi event/],
		["recognized", /maximum runtime/],
	] as const) {
		await assert.rejects(deadlineExecutor.run({ prepare: async () => prepared(cwd, task) }), (error) => {
			assert.ok(error instanceof EphemeralSubagentError);
			assert.equal(error.code, "timeout");
			assert.match(error.message, message);
			return true;
		});
	}
});

test("post-exit stdio drain releases one queued permit held by an escaped descendant", async (t) => {
	const cwd = await useRunner(t, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const task = process.argv.at(-1);
if (task === "Task: first") {
	const escaped = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { detached: true, stdio: "inherit" });
	escaped.unref();
	writeFileSync(process.env.EPHEMERAL_ESCAPED_PID_FILE, String(escaped.pid));
	console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" } }));
} else {
	console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second" }], stopReason: "stop" } }));
}
`, async (cwd) => {
		try { process.kill(Number(await readFile(join(cwd, "escaped.pid"), "utf8")), "SIGKILL"); } catch {}
	});
	const pidFile = join(cwd, "escaped.pid");
	const executorInstance = executor();
	const preparedTasks: string[] = [];
	const first = executorInstance.run({
		prepare: async () => {
			preparedTasks.push("first");
			return prepared(cwd, "first", { env: { EPHEMERAL_ESCAPED_PID_FILE: pidFile }, args: [] });
		},
	});
	const second = executorInstance.run({
		prepare: async () => {
			preparedTasks.push("second");
			return prepared(cwd, "second");
		},
	});
	let rejectDeadline!: (error: Error) => void;
	const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
	const deadlineTimer = setTimeout(
		() => rejectDeadline(new Error("post-exit stdio drain did not release the queued permit")),
		1_500,
	);
	try {
		const [firstResult, secondResult] = await Promise.race([Promise.all([first, second]), deadline]);
		assert.equal(firstResult.output, "first");
		assert.equal(secondResult.output, "second");
		assert.deepEqual(preparedTasks, ["first", "second"]);
	} finally {
		clearTimeout(deadlineTimer);
	}
});

test("post-exit hard stdio deadline releases a queued permit despite inherited output", { timeout: 10_000 }, async (t) => {
	const cwd = await useRunner(t, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const task = process.argv.at(-1);
if (task === "Task: first") {
	const escaped = spawn(process.execPath, ["-e", "setInterval(() => process.stdout.write('.'), 50)"], { detached: true, stdio: "inherit" });
	escaped.unref();
	writeFileSync(process.env.EPHEMERAL_ESCAPED_PID_FILE, String(escaped.pid));
	console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" } }));
} else {
	console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second" }], stopReason: "stop" } }));
}
`, () => cleanup());
	const pidFile = join(cwd, "escaped.pid");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let firstExited!: (child: ChildProcess) => void;
	const firstExit = new Promise<ChildProcess>((resolve) => { firstExited = resolve; });
	const originalEmit = ChildProcess.prototype.emit;
	t.mock.method(ChildProcess.prototype, "emit", function(this: ChildProcess, event: string | symbol, ...args: unknown[]) {
		const emitted = originalEmit.call(this, event, ...args);
		if (event === "exit") firstExited(this);
		return emitted;
	});
	const executorInstance = executor();
	const launches: string[] = [];
	const controller = new AbortController();
	const cancelled = once(t.signal, "abort").then(() => { throw t.signal.reason; });
	const first = executorInstance.run({
		signal: controller.signal,
		prepare: async () => {
			launches.push("first");
			return prepared(cwd, "first", { env: { EPHEMERAL_ESCAPED_PID_FILE: pidFile }, args: [] });
		},
	});
	const second = executorInstance.run({
		signal: controller.signal,
		prepare: async () => {
			launches.push("second");
			return prepared(cwd, "second");
		},
	});
	const settled = Promise.allSettled([first, second]);
	// A timeout can start teardown before the test body's finally completes.
	let cleanupPromise: Promise<void> | undefined;
	const cleanup = () => cleanupPromise ??= (async () => {
		t.mock.timers.reset();
		controller.abort();
		try { process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL"); } catch {}
		await settled;
	})();
	try {
		t.signal.throwIfAborted();
		const child = await Promise.race([firstExit, cancelled]);
		// Renew the idle timer with real inherited output, not elapsed startup time.
		for (let elapsed = 0; elapsed < 800; elapsed += 200) {
			await once(child.stdout!, "data", { signal: t.signal });
			t.mock.timers.tick(200);
		}
		await once(child.stdout!, "data", { signal: t.signal });
		t.mock.timers.tick(199);
		assert.equal(child.stdout!.destroyed, false);
		assert.deepEqual(launches, ["first"]);
		t.mock.timers.tick(1);
		assert.equal(child.stdout!.destroyed, true);
		assert.equal(child.stderr!.destroyed, true);
		const [firstResult, secondResult] = await Promise.race([Promise.all([first, second]), cancelled]);
		assert.deepEqual(launches, ["first", "second"]);
		assert.equal(firstResult.output, "first");
		assert.equal(secondResult.output, "second");
	} finally {
		await cleanup();
	}
});

test("abort and normal completion stop child process trees", async (t) => {
	if (process.platform === "win32") {
		t.skip("Unix process groups only");
		return;
	}
	const descendantSource = `const { writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {});
writeFileSync(process.env.EPHEMERAL_DESCENDANT_STARTED, "started");
writeFileSync(process.env.EPHEMERAL_DESCENDANT_PID, String(process.pid));
setTimeout(() => writeFileSync(process.env.EPHEMERAL_DESCENDANT_SURVIVED, "alive"), 300);
setInterval(() => {}, 1_000);`;
	const cwd = await useRunner(t, `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
const mode = process.argv.at(-1);
const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(descendantSource)}], {
	stdio: mode === "Task: complete" ? "inherit" : "ignore",
});
descendant.unref();
const ready = setInterval(() => {
	if (!existsSync(process.env.EPHEMERAL_DESCENDANT_STARTED)) return;
	clearInterval(ready);
	if (mode === "Task: abort") {
		console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "started" } }));
		setInterval(() => {}, 1_000);
	} else {
		console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "end" } }));
	}
}, 5);
`, async (cwd) => {
		for (const mode of ["abort", "complete"]) {
			try { process.kill(Number(await readFile(join(cwd, `${mode}-pid`), "utf8")), "SIGKILL"); } catch {}
		}
	});
	const paths = (mode: string) => ({
		started: join(cwd, `${mode}-started`),
		pid: join(cwd, `${mode}-pid`),
		survived: join(cwd, `${mode}-survived`),
	});
	const modes = [paths("abort"), paths("complete")];
	const childLaunch = (mode: ReturnType<typeof paths>): PiLaunch => ({
		args: [],
		env: {
			EPHEMERAL_DESCENDANT_STARTED: mode.started,
			EPHEMERAL_DESCENDANT_PID: mode.pid,
			EPHEMERAL_DESCENDANT_SURVIVED: mode.survived,
		},
	});

	const controller = new AbortController();
	await assert.rejects(executor().run({
		signal: controller.signal,
		onUpdate: () => controller.abort(),
		prepare: async () => prepared(cwd, "abort", childLaunch(modes[0]!)),
	}), (error) => error instanceof EphemeralSubagentError && error.code === "aborted");
	assert.equal((await executor().run({
		prepare: async () => prepared(cwd, "complete", childLaunch(modes[1]!)),
	})).output, "done");
	await new Promise<void>((resolve) => setTimeout(resolve, 400));
	for (const mode of modes) await assert.rejects(readFile(mode.survived), { code: "ENOENT" });
});

test("executor projects validated child activity", async (t) => {
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "src/ephemeral.ts" } });
event({ type: "tool_execution_start", toolCallId: "bash-2", toolName: "bash", args: {} });
event({ type: "tool_execution_start", toolCallId: "write-3", toolName: "write", args: { path: "one\\ntwo" } });
event({ type: "tool_execution_start", toolCallId: "esc-4", toolName: "read", args: { path: "one\\u001b[2Jtwo" } });
event({ type: "tool_execution_start", toolCallId: "c1-5", toolName: "read", args: { path: "one\\u009btwo" } });
event({ type: "tool_execution_end", toolCallId: "bash-2", toolName: "bash" });
event({ type: "tool_execution_end", toolCallId: "write-3", toolName: "write" });
event({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read" });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
`);
	const activity: EphemeralSubagentActivityEvent[] = [];
	const result = await executor().run({
		onActivity: (event) => activity.push(event),
		prepare: async () => prepared(cwd),
	});
	assert.equal(result.output, "done");
	assert.deepEqual(activity, [
		{ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", path: "src/ephemeral.ts" },
		{ type: "tool_execution_start", toolCallId: "bash-2", toolName: "bash" },
		{ type: "tool_execution_start", toolCallId: "write-3", toolName: "write" },
		{ type: "tool_execution_start", toolCallId: "esc-4", toolName: "read" },
		{ type: "tool_execution_start", toolCallId: "c1-5", toolName: "read" },
		{ type: "tool_execution_end", toolCallId: "bash-2", toolName: "bash" },
		{ type: "tool_execution_end", toolCallId: "write-3", toolName: "write" },
		{ type: "tool_execution_end", toolCallId: "read-1", toolName: "read" },
		{ type: "message_end" },
	]);
});

test("executor excludes malformed activity telemetry without failing the child", async (t) => {
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "tool_execution_start", toolCallId: "", toolName: "read", args: {} });
event({ type: "tool_execution_start", toolCallId: "tool-2", toolName: " ", args: {} });
event({ type: "tool_execution_end", toolCallId: 3, toolName: "read" });
event({ type: "tool_execution_end", toolCallId: "tool-4", toolName: null });
event({ type: "message_end", message: { role: "user", content: [] } });
event({ type: "message_end", message: null });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
`);
	const activity: EphemeralSubagentActivityEvent[] = [];
	const result = await executor().run({
		onActivity: (event) => activity.push(event),
		prepare: async () => prepared(cwd),
	});
	assert.equal(result.output, "done");
	assert.deepEqual(activity, [{ type: "message_end" }]);
});

test("executor excludes oversized activity fields before telemetry", async (t) => {
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
const oversized = "x".repeat(64 * 1024);
event({ type: "tool_execution_start", toolCallId: oversized, toolName: "read", args: {} });
event({ type: "tool_execution_start", toolCallId: "tool-name", toolName: oversized, args: {} });
event({ type: "tool_execution_start", toolCallId: "tool-path", toolName: "read", args: { path: oversized } });
event({ type: "tool_execution_end", toolCallId: oversized, toolName: "read" });
event({ type: "tool_execution_end", toolCallId: "tool-end-name", toolName: oversized });
event({ type: "tool_execution_start", toolCallId: "tool-ok", toolName: "read", args: { path: "src/ok.ts" } });
event({ type: "tool_execution_end", toolCallId: "tool-ok", toolName: "read" });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
`);
	const activity: EphemeralSubagentActivityEvent[] = [];
	const result = await executor().run({
		onActivity: (event) => activity.push(event),
		prepare: async () => prepared(cwd),
	});
	assert.equal(result.output, "done");
	assert.deepEqual(activity, [
		{ type: "tool_execution_start", toolCallId: "tool-ok", toolName: "read", path: "src/ok.ts" },
		{ type: "tool_execution_end", toolCallId: "tool-ok", toolName: "read" },
		{ type: "message_end" },
	]);
});

test("executor projects tool starts from oversized args without a path", async (t) => {
	const toolCallId = "i".repeat(4 * 1024);
	const toolName = "n".repeat(4 * 1024);
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "tool_execution_start", toolCallId: "i".repeat(4 * 1024), toolName: "n".repeat(4 * 1024), args: { path: "src/large.ts", text: "x".repeat(2 * 1024 * 1024) } });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
`);
	const activity: EphemeralSubagentActivityEvent[] = [];
	const result = await executor().run({
		onActivity: (event) => activity.push(event),
		prepare: async () => prepared(cwd),
	});
	assert.equal(result.output, "done");
	assert.deepEqual(activity, [
		{ type: "tool_execution_start", toolCallId, toolName },
		{ type: "message_end" },
	]);
});

test("executor serializes asynchronous activity callbacks in event order", async (t) => {
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: {} });
event({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read" });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
`);
	let releaseStart!: () => void;
	const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
	let startObserved!: () => void;
	const started = new Promise<void>((resolve) => { startObserved = resolve; });
	const activity: string[] = [];
	const running = executor().run({
		onActivity: async (event) => {
			if (event.type === "tool_execution_start") {
				activity.push("start-begin");
				startObserved();
				await startGate;
				activity.push("start-end");
				return;
			}
			activity.push(event.type);
		},
		prepare: async () => prepared(cwd),
	});
	await started;
	assert.deepEqual(activity, ["start-begin"]);
	releaseStart();
	assert.equal((await running).output, "done");
	assert.deepEqual(activity, ["start-begin", "start-end", "tool_execution_end", "message_end"]);
});

test("activity callback failures are typed executor failures", async (t) => {
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: {} })); setInterval(() => {}, 1_000);\n`);
	const cause = new Error("activity observer failed");
	await assert.rejects(executor().run({
		onActivity: async () => { throw cause; },
		prepare: async () => prepared(cwd),
	}), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "callback");
		assert.equal(error.cause, cause);
		return true;
	});
});

test("callback failure terminates the child and releases the next queued run", async (t) => {
	const observedUsage = usage(1);
	const cwd = await useRunner(t, `const task = process.argv.at(-1);
if (task === "Task: first") {
	console.log(JSON.stringify({ type: "message_update", usage: ${JSON.stringify(observedUsage)}, assistantMessageEvent: { type: "text_delta", delta: "partial" } }));
	setInterval(() => {}, 1_000);
} else {
	${successfulRunner}
}
`);
	const executorInstance = executor();
	const cause = new Error("observer failed");
	const unhandled: unknown[] = [];
	const onUnhandled = (error: unknown) => unhandled.push(error);
	process.on("unhandledRejection", onUnhandled);
	try {
		const first = executorInstance.run({
			onUpdate: () => { throw cause; },
			onTokens: () => new Promise<void>(() => {}),
			prepare: async () => prepared(cwd, "first"),
		});
		const next = executorInstance.run({ prepare: async () => prepared(cwd, "second") });
		await assert.rejects(first, (error) => {
			assert.ok(error instanceof EphemeralSubagentError);
			assert.equal(error.code, "callback");
			assert.equal(error.cause, cause);
			assert.deepEqual(error.usage, observedUsage);
			return true;
		});
		assert.equal((await next).output, "done");
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("a never-settling callback rejects as a typed callback failure and releases the permit", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	const executorInstance = executor();
	await assert.rejects(executorInstance.run({
		onUpdate: () => new Promise<void>(() => {}),
		prepare: async () => prepared(cwd, "first"),
	}), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "callback");
		return true;
	});
	assert.equal((await executorInstance.run({ prepare: async () => prepared(cwd, "second") })).output, "done");
});

test("async token callback rejection is a typed executor failure", async (t) => {
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_update", usage: { totalTokens: 1 } })); setInterval(() => {}, 1_000);\n`);
	const cause = new Error("token observer failed");
	await assert.rejects(executor().run({
		onTokens: async () => { throw cause; },
		prepare: async () => prepared(cwd),
	}), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "callback");
		assert.equal(error.cause, cause);
		return true;
	});
});

test("a terminal turn that crosses the token budget succeeds", async (t) => {
	const observedUsage = usage(1);
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "turn_start", turnIndex: 0 });
event({ type: "message_update", usage: ${JSON.stringify(observedUsage)} });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: ${JSON.stringify(observedUsage)}, stopReason: "stop" } });
event({ type: "turn_end", turnIndex: 0, message: { role: "assistant", content: [] }, toolResults: [] });
`);
	const result = await executor(1, 5).run({ prepare: async () => prepared(cwd) });
	assert.equal(result.outcome, "success");
	assert.equal(result.output, "done");
	assert.deepEqual(result.usage, observedUsage);
});

test("a continuing token-budget crossing permits one final turn then rejects further continuation", async (t) => {
	const crossingUsage = usage(1);
	const finalUsage = usage(2);
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "turn_start", turnIndex: 0 });
event({ type: "message_update", usage: ${JSON.stringify(crossingUsage)} });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "crossed" }, { type: "toolCall" }], usage: ${JSON.stringify(crossingUsage)}, stopReason: "toolUse" } });
event({ type: "tool_execution_start", toolCallId: "crossing-tool", toolName: "read", args: {} });
event({ type: "tool_execution_end", toolCallId: "crossing-tool", toolName: "read" });
event({ type: "turn_end", turnIndex: 0, message: { role: "assistant", content: [{ type: "toolCall" }] }, toolResults: [] });
event({ type: "turn_start", turnIndex: 1 });
event({ type: "message_update", usage: ${JSON.stringify(finalUsage)} });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(60 * 1024) }, { type: "toolCall" }], usage: ${JSON.stringify(finalUsage)}, stopReason: "toolUse" } });
event({ type: "tool_execution_start", toolCallId: "final-tool", toolName: "read", args: {} });
event({ type: "tool_execution_end", toolCallId: "final-tool", toolName: "read" });
event({ type: "turn_end", turnIndex: 1, message: { role: "assistant", content: [{ type: "toolCall" }] }, toolResults: [] });
event({ type: "turn_start", turnIndex: 2 });
setInterval(() => {}, 1_000);
`);
	const activity: EphemeralSubagentActivityEvent[] = [];
	await assert.rejects(executor(1, 5).run({
		onActivity: (event) => activity.push(event),
		prepare: async () => prepared(cwd),
	}), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "token_limit");
		assert.deepEqual(error.usage, usage(3));
		assert.ok(error.output);
		assert.ok(Buffer.byteLength(error.output, "utf8") <= 50 * 1024);
		assert.match(error.output, /\[Output truncated: \d+ bytes omitted\]$/);
		assert.match(error.message, /^Subagent reached its maximum token limit of 5\./);
		return true;
	});
	assert.deepEqual(activity.filter(({ type }) => type !== "message_end"), [
		{ type: "tool_execution_start", toolCallId: "crossing-tool", toolName: "read" },
		{ type: "tool_execution_end", toolCallId: "crossing-tool", toolName: "read" },
		{ type: "tool_execution_start", toolCallId: "final-tool", toolName: "read" },
		{ type: "tool_execution_end", toolCallId: "final-tool", toolName: "read" },
	]);
});

test("a no-tool token crossing permits one extension-triggered turn then rejects the next attempt", async (t) => {
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "turn_start", turnIndex: 0 });
event({ type: "message_update", usage: { totalTokens: 6 } });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "crossed" }], stopReason: "stop" } });
event({ type: "turn_end", turnIndex: 0, message: { role: "assistant", content: [] }, toolResults: [] });
event({ type: "queue_update", steering: ["extension continuation"], followUp: [] });
event({ type: "turn_start", turnIndex: 1 });
event({ type: "message_update", usage: { totalTokens: 2 } });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final" }], stopReason: "stop" } });
event({ type: "turn_end", turnIndex: 1, message: { role: "assistant", content: [] }, toolResults: [] });
event({ type: "queue_update", steering: ["second extension continuation"], followUp: [] });
event({ type: "turn_start", turnIndex: 2 });
setInterval(() => {}, 1_000);
`);
	const tokens: number[] = [];
	await assert.rejects(executor(1, 5).run({
		onTokens: (value) => tokens.push(value),
		prepare: async () => prepared(cwd),
	}), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "token_limit");
		assert.equal(error.usage, undefined);
		assert.equal(error.output, "final");
		return true;
	});
	assert.deepEqual(tokens, [6, 6, 8, 8]);
});

test("executor rejects attempted turn 51 with bounded turn-50 output and Usage", async (t) => {
	const observedUsage = usage(1);
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
for (let turn = 1; turn <= 50; turn++) {
	event({ type: "turn_start", turnIndex: turn - 1, timestamp: Date.now() });
	event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: turn === 50 ? "x".repeat(60 * 1024) : String(turn) }], ...(turn === 50 ? { usage: ${JSON.stringify(observedUsage)} } : {}), stopReason: "toolUse" } });
	event({ type: "turn_end", turnIndex: turn - 1, message: { role: "assistant", content: [{ type: "toolCall" }] }, toolResults: [] });
}
event({ type: "turn_start", turnIndex: 50, timestamp: Date.now() });
setInterval(() => {}, 1_000);
`);
	await assert.rejects(executor().run({ prepare: async () => prepared(cwd) }), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "turn_limit");
		assert.deepEqual(error.usage, observedUsage);
		assert.ok(error.output);
		assert.ok(Buffer.byteLength(error.output, "utf8") <= 50 * 1024);
		assert.match(error.output, /\[Output truncated: \d+ bytes omitted\]$/);
		return true;
	});
});

test("turn exhaustion wins when the same attempted turn also exceeds the token allowance", async (t) => {
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "turn_start" });
event({ type: "message_end", message: { role: "assistant", content: [], usage: { totalTokens: 1 } } });
event({ type: "turn_end" });
event({ type: "turn_start" });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "last allowed output" }], stopReason: "toolUse" } });
event({ type: "turn_end" });
event({ type: "turn_start" });
`);
	const limited = createEphemeralSubagentExecutor({ maxConcurrency: 1, maxTurns: 2, maxTokens: 1, timeout });
	await assert.rejects(limited.run({ prepare: async () => prepared(cwd) }), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "turn_limit");
		assert.equal(error.output, "last allowed output");
		return true;
	});
});

test("attempted turn 11 after child exit still rejects with retained output", async (t) => {
	const cwd = await useRunner(t, `import { spawn } from "node:child_process";
const event = (value) => console.log(JSON.stringify(value));
for (let turn = 1; turn <= 10; turn++) {
	event({ type: "turn_start", turnIndex: turn - 1 });
	event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: turn === 10 ? "before exit" : String(turn) }], stopReason: "toolUse" } });
}
const line = JSON.stringify({ type: "turn_start", turnIndex: 10 }) + "\\n";
const writer = spawn(process.execPath, ["-e", "setTimeout(() => process.stdout.write(" + JSON.stringify(line) + "), 50)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });
writer.unref();
`);
	const limited = createEphemeralSubagentExecutor({ maxConcurrency: 1, maxTurns: 10, timeout });
	await assert.rejects(limited.run({ prepare: async () => prepared(cwd) }), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "turn_limit");
		assert.equal(error.output, "before exit");
		return true;
	});
});

test("turn limit ignores trailing records after attempted turn 11", async (t) => {
	const retainedUsage = usage(1);
	const trailingUsage = usage(2);
	const cwd = await useRunner(t, `const records = [];
for (let turn = 1; turn <= 10; turn++) {
	records.push({ type: "turn_start", turnIndex: turn - 1 });
	records.push({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: turn === 10 ? "retained" : String(turn) }],
			...(turn === 10 ? { usage: ${JSON.stringify(retainedUsage)} } : {}),
			stopReason: "toolUse",
		},
	});
}
records.push(
	{ type: "turn_start", turnIndex: 10 },
	{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "must not overwrite" }], usage: ${JSON.stringify(trailingUsage)}, stopReason: "stop" } },
);
process.stdout.write(records.map(JSON.stringify).join("\\n") + "\\n");
`);
	const limited = createEphemeralSubagentExecutor({ maxConcurrency: 1, maxTurns: 10, timeout });
	await assert.rejects(limited.run({ prepare: async () => prepared(cwd) }), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "turn_limit");
		assert.equal(error.output, "retained");
		assert.deepEqual(error.usage, retainedUsage);
		return true;
	});
});

test("a terminal response on default turn 50 succeeds", async (t) => {
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
for (let turn = 1; turn <= 50; turn++) {
	event({ type: "turn_start", turnIndex: turn - 1, timestamp: Date.now() });
	event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: turn === 50 ? "done" : String(turn) }], stopReason: turn === 50 ? "stop" : "toolUse" } });
	event({ type: "turn_end", turnIndex: turn - 1, message: { role: "assistant", content: turn === 50 ? [] : [{ type: "toolCall" }] }, toolResults: [] });
}
`);
	const result = await executor().run({ prepare: async () => prepared(cwd) });
	assert.equal(result.outcome, "success");
	assert.equal(result.output, "done");
});

test("executor returns complete aggregated Usage", async (t) => {
	const first = usage(1);
	const second = usage(2);
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "message_update", usage: ${JSON.stringify(first)} });
event({ type: "message_end", message: { role: "assistant", content: [], usage: ${JSON.stringify(first)}, stopReason: "toolUse" } });
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: ${JSON.stringify(second)}, stopReason: "stop" } });
`);
	const tokens: number[] = [];
	const result = await executor().run({
		onTokens: (value) => tokens.push(value),
		prepare: async () => prepared(cwd),
	});
	assert.deepEqual(result.usage, usage(3));
	assert.deepEqual(tokens, [10, 10, 30]);
});

test("provider cost provenance survives parsing and marks only wholly billed aggregates", async (t) => {
	for (const flag of [undefined, false, true, "true"]) {
		await t.test(String(flag), async (t) => {
			const measured = { ...usage(1), cost: { ...usage(1).cost, total: 7, totalFromProvider: flag } };
			const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], usage: ${JSON.stringify(measured)}, stopReason: "stop" } }));`);
			const result = await executor().run({ prepare: async () => prepared(cwd) });
			assert.deepEqual(result.usage, typeof flag === "string" ? undefined : {
				...usage(1), cost: { ...usage(1).cost, total: 7, ...(flag === undefined ? {} : { totalFromProvider: flag }) },
			});
		});
	}
	for (const left of [undefined, false, true]) for (const right of [undefined, false, true]) {
		const result = addUsage(usage(1, left), usage(2, right))!;
		assert.equal(result.cost.total, usage(1, left).cost.total + usage(2, right).cost.total);
		assert.equal(result.cost.totalFromProvider, left === undefined && right === undefined ? undefined : left === true && right === true);
	}
	assert.deepEqual(addUsage(undefined, usage(1, true)), usage(1, true));
});

test("launched abort rejects with accumulated Usage", async (t) => {
	const observedUsage = usage(1);
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_update", usage: ${JSON.stringify(observedUsage)} })); setInterval(() => {}, 1_000);\n`);
	const controller = new AbortController();
	let observed!: () => void;
	const update = new Promise<void>((resolve) => { observed = resolve; });
	const running = executor().run({
		signal: controller.signal,
		onTokens: () => observed(),
		prepare: async () => prepared(cwd),
	});
	await update;
	const cause = new Error("stop launched child");
	controller.abort(cause);
	await assert.rejects(running, (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "aborted");
		assert.equal(error.cause, cause);
		assert.deepEqual(error.usage, observedUsage);
		return true;
	});
});

test("abort keeps its permit through a child error until close and stdio drain", async (t) => {
	if (process.platform === "win32") {
		t.skip("The executor uses taskkill instead of ChildProcess.kill on Windows.");
		return;
	}
	const firstUsage = usage(1);
	const finalUsage = usage(2);
	const cwd = await useRunner(t, `import { existsSync } from "node:fs";
const update = (usage) => JSON.stringify({ type: "message_update", usage });
const end = (usage) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], usage, stopReason: "toolUse" } });
if (process.argv.at(-1) === "Task: first") {
	process.on("SIGTERM", () => process.stdout.write(update(${JSON.stringify(finalUsage)}) + "\\n"));
	process.stdout.write(end(${JSON.stringify(firstUsage)}) + "\\n");
	const timer = setInterval(() => {
		if (existsSync(process.env.EPHEMERAL_RELEASE_FILE)) {
			clearInterval(timer);
			process.exit(0);
		}
	}, 10);
} else {
	${successfulRunner}
}
`);
	const releaseFile = join(cwd, "release");
	const controller = new AbortController();
	const cause = new Error("stop launched child");
	const originalProcessKill = process.kill;
	const originalChildKill = ChildProcess.prototype.kill;
	let injectError = true;
	process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
		if (pid < 0 && injectError) throw new Error("induced tree-kill failure");
		return originalProcessKill(pid, signal);
	}) as typeof process.kill;
	ChildProcess.prototype.kill = function(signal) {
		if (injectError) {
			injectError = false;
			this.emit("error", new Error("induced abort error"));
		}
		return originalChildKill.call(this, signal);
	};
	t.after(() => {
		process.kill = originalProcessKill;
		ChildProcess.prototype.kill = originalChildKill;
	});

	const starts: string[] = [];
	let observedFirst!: () => void;
	const firstObserved = new Promise<void>((resolve) => { observedFirst = resolve; });
	let drained!: () => void;
	const usageDrained = new Promise<void>((resolve) => { drained = resolve; });
	const executorInstance = executor();
	const first = executorInstance.run({
		signal: controller.signal,
		onTokens: (tokens) => {
			if (tokens === firstUsage.totalTokens) {
				observedFirst();
				controller.abort(cause);
			}
			if (tokens === firstUsage.totalTokens + finalUsage.totalTokens) drained();
		},
		prepare: async () => {
			starts.push("first");
			return prepared(cwd, "first", { env: { EPHEMERAL_RELEASE_FILE: releaseFile }, args: [] });
		},
	});
	const firstError = first.then<unknown>(undefined, (error) => error);
	const second = executorInstance.run({
		prepare: async () => {
			starts.push("second");
			return prepared(cwd, "second");
		},
	});
	await firstObserved;
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(starts, ["first"]);
	await Promise.race([
		usageDrained,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("aborted child did not drain usage")), 1_000)),
	]);
	await writeFile(releaseFile, "");
	const error = await firstError;
	assert.ok(error instanceof EphemeralSubagentError);
	assert.equal(error.code, "aborted");
	assert.equal(error.cause, cause);
	assert.deepEqual(error.usage, usage(3));
	assert.equal((await second).output, "done");
});

test("executor rejects timeout with accumulated Usage without double counting", async (t) => {
	const first = usage(1);
	const current = usage(2);
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], usage: ${JSON.stringify(first)}, stopReason: "toolUse" } })); console.log(JSON.stringify({ type: "message_update", usage: ${JSON.stringify(current)} })); setInterval(() => {}, 1_000);\n`);
	const timeoutExecutor = createEphemeralSubagentExecutor({ maxConcurrency: 1, timeout });
	let observed!: () => void;
	const usageObserved = new Promise<void>((resolve) => { observed = resolve; });
	const running = timeoutExecutor.run({
		onTokens: (tokens) => {
			if (tokens === first.totalTokens + current.totalTokens) observed();
		},
		prepare: async () => prepared(cwd),
	});
	await Promise.race([usageObserved, running]);
	await assert.rejects(running, (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "timeout");
		assert.ok(error.cause instanceof Error);
		assert.deepEqual(error.usage, usage(3));
		return true;
	});
});

test("executor rejects relevant protocol overflow with accumulated Usage", async (t) => {
	const observedUsage = usage(1);
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_update", usage: ${JSON.stringify(observedUsage)} }));
const oversized = "x".repeat(2 * 1024 * 1024);
process.stdout.write(JSON.stringify(process.argv.at(-1).includes("settlement")
	? { type: "agent_settled", aborted: true, extra: oversized }
	: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: oversized }] } }));
setInterval(() => {}, 1_000);\n`);
	for (const task of ["message", "settlement"]) {
		await assert.rejects(executor().run({ prepare: async () => prepared(cwd, task) }), (error) => {
			assert.ok(error instanceof EphemeralSubagentError);
			assert.equal(error.code, "protocol");
			assert.ok(error.cause instanceof Error);
			assert.deepEqual(error.usage, observedUsage);
			return true;
		});
	}
});

test("an aborted settlement after an earlier successful assistant message returns failure", async (t) => {
	const observedUsage = usage(1);
	const cwd = await useRunner(t, `const event = (value) => console.log(JSON.stringify(value));
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "earlier answer" }], usage: ${JSON.stringify(observedUsage)}, stopReason: "stop" } });
event({ type: "agent_settled", aborted: true });
`);
	const result = await executor().run({ prepare: async () => prepared(cwd) });
	assert.equal(result.outcome, "failure");
	assert.equal(result.exitCode, 0);
	assert.equal(result.stopReason, "aborted");
	assert.equal(result.output, "earlier answer");
	assert.deepEqual(result.usage, observedUsage);
});

test("an aborted settlement without a final assistant message keeps partial output and usage", async (t) => {
	const observedUsage = usage(2);
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_update", usage: ${JSON.stringify(observedUsage)}, assistantMessageEvent: { type: "text_delta", delta: "partial answer" } }));
process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: true }));
`);
	const tokens: number[] = [];
	const result = await executor().run({
		onTokens: (value) => tokens.push(value),
		prepare: async () => prepared(cwd),
	});
	assert.equal(result.outcome, "failure");
	assert.equal(result.stopReason, "aborted");
	assert.equal(result.output, "partial answer");
	assert.deepEqual(result.usage, observedUsage);
	assert.deepEqual(tokens, [observedUsage.totalTokens]);
});

test("settlement requires a boolean aborted field at the JSON boundary", async (t) => {
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "agent_settled", ...(process.argv.at(-1).includes("missing") ? {} : { aborted: "true" }) }));`);
	for (const task of ["missing", "string"]) {
		await assert.rejects(executor().run({ prepare: async () => prepared(cwd, task) }), (error) =>
			error instanceof EphemeralSubagentError && error.code === "protocol"
			&& /agent_settled.aborted must be a boolean/.test(error.message));
	}
});

test("executor keeps process and provider failures when settlement is not aborted", async (t) => {
	const cwd = await useRunner(t, `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "model failed" } })); console.log(JSON.stringify({ type: "agent_settled", aborted: false })); process.stderr.write("details"); process.exitCode = Number(process.argv.at(-1).split(" ").at(-1));\n`);
	for (const exitCode of [0, 2]) {
		const result = await executor().run({ prepare: async () => prepared(cwd, String(exitCode)) });
		assert.equal(result.outcome, "failure");
		assert.equal(result.exitCode, exitCode);
		assert.equal(result.stopReason, "error");
		assert.equal(result.errorMessage, "model failed");
		assert.equal(result.stderr, "details");
	}
});

test("executor requires the active Pi marker, exact process title, and reusable invocation", (t) => {
	const previousMarker = process.env.PI_CODING_AGENT;
	const previousTitle = process.title;
	const previousScript = process.argv[1];
	t.after(() => {
		if (previousMarker === undefined) delete process.env.PI_CODING_AGENT;
		else process.env.PI_CODING_AGENT = previousMarker;
		process.title = previousTitle;
		process.argv[1] = previousScript;
	});
	const rejectsInactive = () => assert.throws(() => executor(), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "prepare");
		assert.match(error.message, /active Pi.*PI_CODING_AGENT=true.*pi or pi-rpc/);
		return true;
	});

	process.title = "pi";
	delete process.env.PI_CODING_AGENT;
	rejectsInactive();
	process.env.PI_CODING_AGENT = "true";
	process.title = "node /usr/local/bin/pi";
	rejectsInactive();
	process.title = "pi";
	process.argv[1] = "/missing/pi-entry.js";
	assert.throws(() => executor(), (error) => error instanceof EphemeralSubagentError
		&& error.code === "prepare" && /cannot reuse/.test(error.message));
	process.title = "pi-rpc";
	process.argv[1] = previousScript;
	assert.doesNotThrow(() => executor());
});

test("executor validates run input and prepared launch at the boundary", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	for (const input of [
		null,
		[],
		{},
		{ prepare: 1 },
		{ prepare: async () => prepared(cwd), onUpdate: 1 },
		{ prepare: async () => prepared(cwd), onTokens: 1 },
		{ prepare: async () => prepared(cwd), onActivity: 1 },
	]) {
		await assert.rejects(executor().run(input as never), TypeError);
	}

	const malformed = [
		null,
		{},
		{ launch: null, task: "work", cwd },
		{ launch: { env: {}, args: null }, task: "work", cwd },
		{ launch: { env: {}, args: [1] }, task: "work", cwd },
		{ launch: { env: {}, args: ["bad\0arg"] }, task: "work", cwd },
		{ launch: { env: null, args: [] }, task: "work", cwd },
		{ launch: { env: { "BAD-NAME": "value" }, args: [] }, task: "work", cwd },
		{ launch: { env: { GOOD: 1 }, args: [] }, task: "work", cwd },
		{ launch: { env: { GOOD: "bad\0value" }, args: [] }, task: "work", cwd },
		{ launch, task: " ", cwd },
		{ launch, task: "bad\0task", cwd },
		{ launch, task: "work", cwd: "" },
		{ launch, task: "work", cwd: "bad\0cwd" },
	];
	for (const value of malformed) {
		await assert.rejects(executor().run({ prepare: async () => value as never }), (error) => {
			assert.ok(error instanceof EphemeralSubagentError);
			assert.equal(error.code, "prepare");
			assert.ok(error.cause instanceof TypeError);
			return true;
		});
	}
});

test("executor uses stable prepare and spawn error codes with causes", async (t) => {
	const cwd = await useRunner(t, successfulRunner);
	const prepareCause = new Error("route unavailable");
	await assert.rejects(executor().run({ prepare: async () => { throw prepareCause; } }), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "prepare");
		assert.equal(error.cause, prepareCause);
		return true;
	});

	await assert.rejects(executor().run({ prepare: async () => prepared(join(cwd, "missing")) }), (error) => {
		assert.ok(error instanceof EphemeralSubagentError);
		assert.equal(error.code, "spawn");
		assert.ok(error.cause instanceof Error);
		return true;
	});
});

test("executor validates concurrency, turn limit, token limit, and timeout at construction", (t) => {
	simulateActivePi(t);
	for (const maxConcurrency of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => createEphemeralSubagentExecutor({ maxConcurrency, timeout }));
	}
	assert.doesNotThrow(() => createEphemeralSubagentExecutor({ maxConcurrency: 1, maxTurns: 1, maxTokens: 1, timeout }));
	for (const maxTurns of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => createEphemeralSubagentExecutor({ maxConcurrency: 1, maxTurns, timeout }), /maxTurns must be a safe integer >= 1/);
	}
	for (const maxTokens of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => createEphemeralSubagentExecutor({ maxConcurrency: 1, maxTokens, timeout }), /maxTokens must be a safe integer >= 1/);
	}
	assert.throws(() => createEphemeralSubagentExecutor({ maxConcurrency: 1, timeout: { idleMs: 0, maxMs: 2 } }));
	assert.throws(() => createEphemeralSubagentExecutor({ maxConcurrency: 1, timeout: { idleMs: 2, maxMs: 2 } }));
	assert.throws(() => createEphemeralSubagentExecutor({ maxConcurrency: 1, timeout: { idleMs: 1, maxMs: 2_147_483_648 } }));
});
