import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { exactDirectAnswer } from "../src/direct-herdr.ts";

// Run explicitly inside Herdr: PI_SUBAGENT_E2E=1 node --test test/direct-e2e.test.ts
// Uses real configured Pi models; a forbidden Herdr shim catches direct launch calls.
const enabled = process.env.PI_SUBAGENT_E2E === "1";
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extension = join(packageRoot, "extensions", "subagent.ts");
const deadlineMs = 180_000;

type RecordValue = Record<string, any>;
function usageSummary(messages: RecordValue[]) {
	const totals = { requests: 0, missing: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const message of messages) {
		if (message?.role !== "assistant") continue;
		totals.requests++;
		if (!["input", "output", "cacheRead", "cacheWrite"].every((key) => Number.isFinite(message.usage?.[key]))) {
			totals.missing++;
			continue;
		}
		for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) totals[key] += message.usage[key];
	}
	return totals;
}

type Observation = {
	parentUsage: ReturnType<typeof usageSummary>;
	toolCalls: RecordValue[];
	toolResults: RecordValue[];
	message: RecordValue;
};

async function runDirect(params: RecordValue, model: string): Promise<Observation> {
	const sessionDir = await mkdtemp(join(tmpdir(), "pi-subagent-e2e-"));
	const agentDir = await mkdtemp(join(tmpdir(), "pi-subagent-e2e-agent-"));
	const forbiddenBin = join(agentDir, "bin");
	await mkdir(forbiddenBin);
	await writeFile(join(forbiddenBin, "herdr"), '#!/bin/sh\nprintf "called\\n" >> "$PI_SUBAGENT_E2E_HERDR_MARKER"\nexit 93\n', { mode: 0o755 });
	const herdrMarker = join(agentDir, "herdr-called");
	// Forward ordinary Git commands. Record any attempt to allocate a worktree, even if cleanup would hide it.
	const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	await writeFile(join(forbiddenBin, "git"), `#!/bin/sh
previous=''
for arg do
  if [ "$previous" = worktree ] && [ "$arg" = add ]; then
    echo worktree-add >> "$PI_SUBAGENT_E2E_HERDR_MARKER"
    exit 93
  fi
  previous=$arg
done
exec "$PI_SUBAGENT_E2E_REAL_GIT" "$@"
`, { mode: 0o755 });
	const configuredAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME!, ".pi", "agent");
	try {
		// Reuse credentials and the effective model routes, but not unrelated user Roles or extensions.
		await copyFile(join(configuredAgentDir, "auth.json"), join(agentDir, "auth.json"));
		await chmod(join(agentDir, "auth.json"), 0o600);
		try {
			await copyFile(join(configuredAgentDir, "models.json"), join(agentDir, "models.json"));
			await chmod(join(agentDir, "models.json"), 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await mkdir(join(agentDir, "config", "pi-task-models"), { recursive: true });
		await copyFile(join(configuredAgentDir, "config", "pi-task-models", "config.json"), join(agentDir, "config", "pi-task-models", "config.json"));
	} catch (error) {
		await rm(agentDir, { recursive: true, force: true });
		await rm(sessionDir, { recursive: true, force: true });
		throw error;
	}
	const child = spawn("pi", [
		"--mode", "rpc", "--session-dir", sessionDir, "--no-extensions", "--extension", extension,
		"--no-skills", "--no-context-files", "--no-builtin-tools", "--tools", "delegate_task",
		"--model", model, "--thinking", "low", "--system-prompt",
		"You are an E2E driver. Call delegate_task exactly once using the JSON arguments in the user message without changing them. Do not use other tools or repeat the delegation. Once the result arrives, stop.",
	], { cwd: packageRoot, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT_E2E_HERDR_MARKER: herdrMarker, PI_SUBAGENT_E2E_REAL_GIT: realGit, PATH: `${forbiddenBin}:${process.env.PATH ?? ""}` }, stdio: ["pipe", "pipe", "pipe"] });
	const toolCalls: RecordValue[] = [];
	const toolResults: RecordValue[] = [];
	const usageMessages: RecordValue[] = [];
	let message: RecordValue | undefined;
	let pending = Buffer.alloc(0);
	let stderr = "";
	let failure: Error | undefined;
	const completed = new Promise<Observation>((resolveResult, rejectResult) => {
		let settled = false;
		const timer = setTimeout(() => fail(new Error("Timed out waiting for Pi's direct follow-up.")), deadlineMs);
		const fail = (error: Error) => { clearTimeout(timer); rejectResult(error); };
		child.on("error", fail);
		child.stdin.on("error", fail);
		child.on("exit", (code) => {
			if (!settled) fail(new Error(`Pi exited before its direct follow-up settled (exit ${code}): ${stderr.slice(-2000)}`));
		});
		child.stdout.on("data", (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk]);
			if (pending.length > 4 * 1024 * 1024) return fail(new Error("Pi RPC record exceeded 4 MiB."));
			for (let newline = pending.indexOf(10); newline >= 0; newline = pending.indexOf(10)) {
				const line = pending.subarray(0, newline);
				pending = pending.subarray(newline + 1);
				let event: RecordValue;
				try { event = JSON.parse(line.toString("utf8")); }
				catch { return fail(new Error("Pi emitted invalid RPC JSON.")); }
				if (event.type === "response" && event.success === false) return fail(new Error(`Pi rejected ${event.command}: ${event.error}`));
				if (event.type === "message_end" && event.message?.role === "assistant" && event.message.stopReason === "error") {
					return fail(new Error("Pi provider failed; see the retained private session for details."));
				}
				if (event.type === "message_end" && event.message?.role === "assistant") usageMessages.push({ role: "assistant", usage: event.message.usage });
				if (event.type === "tool_execution_start" && event.toolName === "delegate_task") toolCalls.push(event);
				if (event.type === "tool_execution_end" && event.toolName === "delegate_task") {
					toolResults.push(event);
					if (event.isError) return fail(new Error(`delegate_task failed: ${event.result?.content?.[0]?.text?.slice(0, 500)}`));
				}
				if (event.type === "message_end" && event.message?.customType === "subagent-direct-result") message = event.message;
				if (event.type === "agent_settled" && !message && toolCalls.length === 0) return fail(new Error(`Main did not call delegate_task: ${stderr.slice(-1000)}`));
				if (event.type === "agent_settled" && message) {
					settled = true;
					clearTimeout(timer);
					resolveResult({ toolCalls, toolResults, message, parentUsage: usageSummary(usageMessages) });
				}
			}
		});
	});
	child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
	child.stdin.write(`${JSON.stringify({ id: "e2e", type: "prompt", message: `Call delegate_task with exactly these arguments: ${JSON.stringify(params)}` })}\n`);
	try {
		const observed = await completed;
		const calls = await readFile(herdrMarker, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
		assert.equal(calls, "", "native direct launch must not invoke Herdr or create a Git worktree");
		return observed;
	} catch (error) {
		failure = error as Error;
		throw error;
	} finally {
		child.stdin.end();
		if (child.exitCode === null) {
			let timer: NodeJS.Timeout;
			await Promise.race([
				new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
				new Promise<void>((resolveTimeout) => { timer = setTimeout(resolveTimeout, 5_000); }),
			]);
			clearTimeout(timer!);
			if (child.exitCode === null) child.kill();
		}
		await rm(agentDir, { recursive: true, force: true });
		if (!failure) await rm(sessionDir, { recursive: true, force: true });
		else console.error(`Pi E2E session retained for recovery: ${sessionDir}; ${failure.message}`);
	}
}

function verify(observed: Observation, expectedMode: string, names: string[]): RecordValue[] {
	assert.equal(observed.toolCalls.length, 1, "Main must call delegate_task once");
	assert.equal(observed.toolCalls[0]!.args.mode, "direct");
	assert.equal(observed.toolResults.length, 1, "the native launch must yield a handle");
	assert.equal(observed.toolResults[0]!.isError, false);
	assert.match(observed.toolResults[0]!.result.content[0].text, /Native direct read started/);
	assert.equal(observed.message.details.mode, expectedMode);
	assert.equal(observed.message.details.outcome, "completed");
	assert.deepEqual(observed.message.details.entries.map((entry: RecordValue) => entry.name), names);
	assert.deepEqual(observed.message.details.entries.map((entry: RecordValue) => entry.status), names.map(() => "succeeded"));
	assert.equal(observed.message.details.sessions.length, names.length);
	assert.match(observed.message.content, /Worker refs for continueFrom: D\d+\.1 /);
	return observed.message.details.sessions;
}

async function removeOwnedSessions(sessions: RecordValue[]): Promise<void> {
	for (const { sessionFile } of sessions) {
		const directory = dirname(sessionFile);
		assert.ok(directory.startsWith(join(tmpdir(), "pi-subagent-native-")) && sessionFile === join(directory, "session.jsonl"));
		await rm(directory, { recursive: true, force: true });
	}
}

test("real Pi inside Herdr delivers native single, parallel, and chain direct results without Herdr calls", { skip: !enabled, timeout: 3 * deadlineMs + 30_000 }, async (t) => {
	assert.equal(process.env.HERDR_ENV, "1", "Run from a Herdr-managed pane.");
	assert.ok(process.env.HERDR_WORKSPACE_ID && process.env.HERDR_PANE_ID);
	const source = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME!, ".pi", "agent");
	const routes = JSON.parse(await readFile(join(source, "config", "pi-task-models", "config.json"), "utf8"));
	const model: string = process.env.PI_SUBAGENT_E2E_MODEL ?? routes.profiles.fast.primary.model;
	assert.ok(model.includes("/"), "A configured fast model is required for this E2E test.");
	const token = randomUUID().slice(0, 8);
	const tasks = [
		{ mode: "direct", role: "scout", name: "E2E single", task: `Reply with exactly SINGLE-${token}.`, access: "read", model },
		{ mode: "direct", tasks: [
			{ role: "scout", name: "E2E parallel A", task: `Reply with exactly PARALLEL-A-${token}.`, access: "read", model },
			{ role: "scout", name: "E2E parallel B", task: `Reply with exactly PARALLEL-B-${token}.`, access: "read", model },
		] },
		{ mode: "direct", chain: [
			{ role: "scout", name: "E2E chain first", task: `Reply with exactly CHAIN-${token}.`, access: "read", model },
			{ role: "scout", name: "E2E chain second", task: "Return exactly the literal text between the delimiters. <answer>{previous}</answer>", access: "read", model },
		] },
	];
	const modes = ["single", "parallel", "chain"];
	const names = [["E2E single"], ["E2E parallel A", "E2E parallel B"], ["E2E chain first", "E2E chain second"]];
	for (const [index, params] of tasks.entries()) {
		const started = Date.now();
		const observed = await runDirect(params, model);
		const sessions = verify(observed, modes[index]!, names[index]!);
		try {
			const outputs = index === 0 ? [`SINGLE-${token}`] : index === 1
				? [`PARALLEL-A-${token}`, `PARALLEL-B-${token}`] : [`CHAIN-${token}`, `CHAIN-${token}`];
			for (const [position, entry] of observed.message.details.entries.entries()) {
				assert.ok(entry.summary.includes(outputs[position]!), `worker ${position} must return its assigned token`);
			}
			if (index === 2) {
				const first = await readFile(sessions[0]!.sessionFile, "utf8");
				const firstPrompt = JSON.parse(first.trim().split("\n").find((line) => {
					const entry = JSON.parse(line);
					return entry.type === "message" && entry.message?.role === "user";
				})!).message.content[0].text;
				const prior = exactDirectAnswer(first, firstPrompt);
				const second = await readFile(sessions[1]!.sessionFile, "utf8");
				assert.match(second, /Return exactly the literal text between the delimiters/);
				assert.ok(second.includes(`<answer>${prior}</answer>`), "chain must substitute the exact preceding answer");
				assert.ok(!second.includes("Return exactly the literal text between the delimiters. <answer>{previous}</answer>"));
			}
			const workers = await Promise.all(sessions.map(async ({ sessionFile }) => {
				const session = await readFile(sessionFile, "utf8");
				return usageSummary(session.trim().split("\n").map((line) => JSON.parse(line).message));
			}));
			t.diagnostic(JSON.stringify({ mode: modes[index], model, elapsedMs: Date.now() - started, parent: observed.parentUsage, workers }));
		} finally {
			await removeOwnedSessions(sessions);
		}
	}
});
