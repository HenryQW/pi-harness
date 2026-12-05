import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { processLeaseIdentity } from "../dist/process-lease.js";
import { runAcceptanceCheck } from "../extensions/direct-verification.ts";
import type { NativeSession } from "../extensions/direct-native.ts";

const supported = process.platform === "darwin" || process.platform === "linux";
async function fixture(t: import("node:test").TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "check group ")));
	const leasePath = join(root, "lease");
	await writeFile(leasePath, "", { mode: 0o600 });
	t.after(() => rm(root, { recursive: true, force: true }));
	return { root, session: { cwd: root, leasePath, leaseIdentity: await processLeaseIdentity(leasePath), sessionFile: "", turn: "", role: "" } satisfies NativeSession };
}
async function exists(path: string) { try { await access(path); return true; } catch { return false; } }
async function until(predicate: () => boolean | Promise<boolean>, timeout = 30000) {
	const end = Date.now() + timeout;
	while (!await predicate()) { if (Date.now() > end) throw new Error("Timed out waiting for test condition"); await sleep(20); }
}
function holders(path: string) {
	const scan = spawnSync("lsof", ["-w", "-nP", "-a", "-F", "p", "--", path], { encoding: "utf8" });
	assert.ok([0, 1].includes(scan.status!), scan.stderr);
	return scan.status === 0;
}
function helperCheck(root: string, timeoutMs = 30000) {
	const helper = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(join(root, "started"))},String(process.pid));const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(join(root, "release"))})){clearInterval(timer);fs.writeFileSync(${JSON.stringify(join(root, "finished"))},'')}},20)`;
	const parent = '"$1" -e "$2" </dev/null >/dev/null 2>&1 &';
	return { executable: "/bin/sh", args: ["-c", parent, "check", process.execPath, helper], timeoutMs };
}
function startMain(script: string) {
	const main = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	main.stderr.setEncoding("utf8");
	main.stderr.on("data", (chunk) => { stderr += chunk; });
	let failure: Error | undefined;
	main.once("error", (error) => { failure = error; });
	main.once("exit", (code, signal) => { failure = new Error(`Main exited before startup: ${code ?? signal}; ${stderr}`); });
	return { main, started: (path: string) => until(async () => {
		if (failure) throw failure;
		return exists(path);
	}) };
}

test("check waits for an unreferenced helper that does not inherit the lease", { skip: !supported }, async (t) => {
	const { root, session } = await fixture(t);
	t.after(() => writeFile(join(root, "release"), "").catch(() => {}));
	let settled = false;
	const check = runAcceptanceCheck(helperCheck(root), session, new AbortController().signal, () => true).finally(() => { settled = true; });
	await until(() => exists(join(root, "started")));
	assert.equal(settled, false);
	assert.equal(holders(session.leasePath), true);
	const helperPid = await readFile(join(root, "started"), "utf8");
	const helperLease = spawnSync("lsof", ["-w", "-nP", "-a", "-p", helperPid, "-F", "p", "--", session.leasePath], { encoding: "utf8" });
	assert.equal(helperLease.status, 1, helperLease.stderr);
	await writeFile(join(root, "release"), "");
	assert.deepEqual(await check, { code: 0, output: "" });
	assert.equal(await exists(join(root, "finished")), true);
	assert.equal(holders(session.leasePath), false);
});

test("timeout and cancellation interrupt the group without returning a check failure", { skip: !supported }, async (t) => {
	for (const mode of ["timeout", "cancel"] as const) {
		const { root, session } = await fixture(t);
		const controller = new AbortController();
		const check = runAcceptanceCheck(helperCheck(root, mode === "timeout" ? 20000 : 30000), session, controller.signal, () => true);
		await until(() => exists(join(root, "started")));
		if (mode === "cancel") controller.abort();
		await assert.rejects(check, /Verification (timed out|cancelled|supervisor ended)/);
		await until(() => !holders(session.leasePath));
		assert.equal(await exists(join(root, "finished")), false);
	}
});

test("supervisor retains the lease after Main crashes", { skip: !supported }, async (t) => {
	const { root, session } = await fixture(t);
	t.after(() => writeFile(join(root, "release"), "").catch(() => {}));
	const moduleUrl = new URL("../extensions/direct-verification.ts", import.meta.url).href;
	const script = `import {runAcceptanceCheck} from ${JSON.stringify(moduleUrl)}; await runAcceptanceCheck(${JSON.stringify(helperCheck(root))},${JSON.stringify(session)},new AbortController().signal,()=>true)`;
	const { main, started } = startMain(script);
	t.after(() => { if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL"); });
	await started(join(root, "started"));
	const exited = new Promise<void>((resolve) => main.once("exit", () => resolve()));
	main.kill("SIGKILL");
	await exited;
	assert.equal(holders(session.leasePath), true);
	await writeFile(join(root, "release"), "");
	await until(() => exists(join(root, "finished")));
	await until(() => !holders(session.leasePath));
});

test("supervisor times out the group after Main crashes", { skip: !supported }, async (t) => {
	const { root, session } = await fixture(t);
	const moduleUrl = new URL("../extensions/direct-verification.ts", import.meta.url).href;
	const script = `import {runAcceptanceCheck} from ${JSON.stringify(moduleUrl)}; await runAcceptanceCheck(${JSON.stringify(helperCheck(root, 20000))},${JSON.stringify(session)},new AbortController().signal,()=>true)`;
	const { main, started } = startMain(script);
	t.after(() => { if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL"); });
	await started(join(root, "started"));
	const exited = new Promise<void>((resolve) => main.once("exit", () => resolve()));
	main.kill("SIGKILL");
	await exited;
	await until(() => !holders(session.leasePath));
	assert.equal(await exists(join(root, "finished")), false);
});

test("check preserves output and definite exit status", { skip: !supported }, async (t) => {
	const { session } = await fixture(t);
	const result = await runAcceptanceCheck({ executable: process.execPath, args: ["-e", "console.log('hello');process.exitCode=7"], timeoutMs: 5000 }, session, new AbortController().signal, () => true);
	assert.deepEqual(result, { code: 7, output: "hello\n" });
});

// A permission query against the installed policy exercises the kernel boundary.
test("acceptance commands cannot start a new session", { skip: !supported }, async (t) => {
	const { session } = await fixture(t);
	const command = process.platform === "linux"
		? { executable: "/usr/bin/python3", args: ["-I", "-c", "import os, errno\ntry: os.setsid()\nexcept PermissionError as e: print(errno.errorcode[e.errno])"] }
		: { executable: process.execPath, args: ["-e", "const r = require('node:child_process').spawnSync(process.execPath, ['--version'], {detached: true}); console.log(r.error?.code)"] };
	const result = await runAcceptanceCheck({ ...command, timeoutMs: 5000 }, session, new AbortController().signal, () => true);
	assert.deepEqual(result, { code: 0, output: "EPERM\n" });
});
