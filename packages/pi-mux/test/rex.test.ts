import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	closeRexBlock, createRexClient, detectMultiplexer, inspectRexBlock,
	inspectRexSession, resolveMultiplexer, rexNewWindow, rexSplit, rexWait,
	type RexExecResult,
} from "../dist/index.js";

const ok = (stdout = ""): RexExecResult => ({ code: 0, stdout, stderr: "" });

function recording(reply: (args: string[]) => RexExecResult) {
	const calls: Array<{ command: string; args: string[] }> = [];
	const client = createRexClient<object>(async (command, args) => {
		calls.push({ command, args: [...args] });
		return reply(args);
	}, { REX_BIN_DIR: "/Rex/bin" });
	return { client, calls };
}

test("the client runs the Rex CLI of this pane's server and copies caller args", async () => {
	const args = Object.freeze(["whoami"]);
	const { client, calls } = recording(() => ok("{}"));
	await client.json(args, {});
	assert.deepEqual(calls, [{ command: "/Rex/bin/rex", args: ["whoami"] }]);
	const onPath = createRexClient<object>(async (command) => ok(command), {});
	assert.equal(await onPath.run(["x"], {}), "rex");
});

test("run reports Rex's error text without its Error prefix", async () => {
	const { client } = recording(() => ({ code: 3, stdout: "", stderr: "Error: block target \"b\" not found\n" }));
	await assert.rejects(client.run(["block", "inspect", "b"], {}), /^Error: rex block inspect failed: block target "b" not found$/);
});

test("auto mode picks the innermost multiplexer and a forced mode needs its pane variables", () => {
	const rex = { REX_BLOCK: "block:1" };
	const herdrInRex = { ...rex, HERDR_ENV: "1", HERDR_PANE_ID: "p1" };
	assert.equal(detectMultiplexer({}), undefined);
	assert.equal(detectMultiplexer(rex), "rex");
	assert.equal(detectMultiplexer({ REX_BLOCK: " " }), undefined);
	assert.equal(detectMultiplexer(herdrInRex), "herdr");
	assert.equal(detectMultiplexer(herdrInRex, "rex"), "rex");
	assert.equal(detectMultiplexer(rex, "herdr"), undefined);
	assert.equal(detectMultiplexer({ HERDR_PANE_ID: "p1" }, "rex"), undefined);
});

test("the shared setting file forces the mode, and an invalid value falls back to auto with an issue", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-mux-"));
	const env = { REX_BLOCK: "block:1", HERDR_PANE_ID: "p1" };
	assert.deepEqual(resolveMultiplexer(env, agentDir), { mode: "herdr", setting: "auto", issues: [] });
	mkdirSync(join(agentDir, "config", "pi-mux"), { recursive: true });
	writeFileSync(join(agentDir, "config", "pi-mux", "config.json"), '{"multiplexer":"rex"}');
	assert.equal(resolveMultiplexer(env, agentDir).mode, "rex");
	writeFileSync(join(agentDir, "config", "pi-mux", "config.json"), '{"multiplexer":"tmux"}');
	const invalid = resolveMultiplexer(env, agentDir);
	assert.equal(invalid.mode, "herdr");
	assert.equal(invalid.issues.length, 1);
});

test("every launch and target names its session, because Rex resolves IDs only in the caller's session otherwise", async () => {
	const { client, calls } = recording((args) => args[0] === "run"
		? ok('{"window_id":"window:w","block_ids":["block:n"],"revision":6}')
		: args[0] === "split" ? ok('{"anchor_id":"block:a","block_ids":["block:n"],"split_ids":["split:s"],"revision":2}') : ok());
	assert.deepEqual(await rexSplit(client, { session: "session:s", anchor: "block:a", command: ["pi", "--x"], label: "btw", cwd: "/repo" }, {}), { blockId: "block:n" });
	assert.deepEqual(await rexNewWindow(client, { session: "session:s", command: ["pi"], windowLabel: "clone" }, {}), { windowId: "window:w", blockId: "block:n" });
	assert.deepEqual(calls.map((call) => call.args), [
		["split", "-b", "block:a", "--split", "right", "-s", "session:s", "-c", "/repo", "--label", "btw", "--focus=false", "--json", "--", "pi", "--x"],
		["run", "-s", "session:s", "--focus=false", "--json", "--", "pi"],
		["window", "rename", "-s", "session:s", "window:w", "clone"],
	]);
	await assert.rejects(rexSplit(client, { session: "session:s", anchor: "block:a", command: [] }, {}), /non-empty array/);
});

test("wait reports the child exit, a timeout, and a block that is already gone", async () => {
	const replies: RexExecResult[] = [
		{ code: 7, stdout: '{"exit_code":7,"error":"exit status 7"}\n', stderr: "Error: exit status 7\n" },
		{ code: 0, stdout: '{"exit_code":0}\n', stderr: "" },
		{ code: 1, stdout: "", stderr: "Error: wait timed out after 1s: context deadline exceeded\n" },
		{ code: 3, stdout: "", stderr: "Error: block, window, or session target \"b\" not found\n" },
		{ code: 4, stdout: "", stderr: "Error: cannot connect\n" },
	];
	const { client, calls } = recording(() => replies.shift()!);
	const input = { session: "session:s", block: "block:b", forSeconds: 1 };
	assert.deepEqual(await rexWait(client, input, {}), { kind: "exited", exitCode: 7 });
	assert.deepEqual(await rexWait(client, input, {}), { kind: "exited", exitCode: 0 });
	assert.deepEqual(await rexWait(client, input, {}), { kind: "timeout" });
	assert.deepEqual(await rexWait(client, input, {}), { kind: "gone" });
	await assert.rejects(rexWait(client, input, {}), /rex wait failed: cannot connect/);
	assert.deepEqual(calls[0]!.args, ["wait", "-s", "session:s", "block:b", "--for", "1s", "--json"]);
});

test("inspect and close parse Rex's replies", async () => {
	const { client } = recording((args) => args[1] === "inspect"
		? ok(JSON.stringify({ session_id: "session:s", block: { block_id: "block:b", window_id: "window:w", label: "shell" } }))
		: { code: 3, stdout: "", stderr: "Error: block target \"block:b\" not found" });
	assert.deepEqual(await inspectRexBlock(client, "block:b", {}), { blockId: "block:b", sessionId: "session:s", windowId: "window:w", label: "shell" });
	assert.equal(await closeRexBlock(client, { session: "session:s", block: "block:b" }, {}), false);
});

test("session inspect lists each window's blocks across its layers", async () => {
	const { client } = recording(() => ok(JSON.stringify({
		session_id: "session:s", label: "work", active_window_id: "window:w",
		windows: [{ window_id: "window:w", label: "main", layers: [
			{ kind: "tiled", blocks: [{ block_id: "block:a" }, { block_id: "block:b" }] },
			{ kind: "floating", blocks: [{ block_id: "block:c" }] },
		] }],
	})));
	assert.deepEqual(await inspectRexSession(client, "session:s", {}), {
		sessionId: "session:s", label: "work", activeWindowId: "window:w",
		windows: [{ windowId: "window:w", label: "main", blockIds: ["block:a", "block:b", "block:c"] }],
	});
});
