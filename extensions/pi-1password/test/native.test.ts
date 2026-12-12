import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test, mock } from "node:test";
import { NativeTerminal } from "../src/native.ts";

const identity = "01234567-89ab-cdef-0123-456789abcdef";

function simulatedSsh(options: { echo?: boolean; status?: number | string; output?: string; hang?: boolean; huge?: boolean } = {}) {
	const processes: { file: string; args: string[]; input: string[]; killed: boolean }[] = [];
	const spawn = mock.method(childProcess, "spawn", ((file: string, args: string[]) => {
		const state = { file, args, input: [] as string[], killed: false };
		processes.push(state);
		const child = new EventEmitter() as EventEmitter & { stdin: Writable; stdout: PassThrough; stderr: PassThrough; kill: () => boolean };
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.stdin = new Writable({ write(chunk, _encoding, callback) {
			const input = chunk.toString();
			state.input.push(input);
			callback();
			if (options.hang) return;
			const echo = input.match(/PI_ECHO_[a-f\d]+/);
			if (echo) {
				if (options.echo) child.stdout.write(input);
				else child.stdout.write(`${echo[0]}\n`);
				return;
			}
			const ack = input.match(/PI_ACK_[a-f\d]+/);
			if (ack) { child.stdout.write(`${ack[0]}\n`); return; }
			const begin = input.match(/PI_BEGIN_[a-f\d]+/);
			const end = input.match(/PI_END_[a-f\d]+/);
			if (begin && end) child.stdout.write(`${begin[0]}\n${options.huge ? "x".repeat(1024 * 1024 + 2048) : options.output ?? "result"}\n${end[0]}:${options.status ?? 0}\n`);
		} });
		child.kill = () => { state.killed = true; queueMicrotask(() => child.emit("close")); return true; };
		queueMicrotask(() => {
			const ready = args.at(-1)?.match(/PI_READY_[a-f\d]+/)?.[0];
			if (ready) child.stdout.write(`${ready}\n`);
		});
		return child;
	}) as unknown as typeof childProcess.spawn);
	return { processes, spawn };
}

test("reuses one fresh terminal and verifies the Mac and desktop on every command", async (t) => {
	const { processes } = simulatedSsh({ output: "line one\nline two" });
	t.after(() => mock.restoreAll());
	const terminal = new NativeTerminal();
	t.after(() => terminal.close());
	assert.equal(await terminal.run("mac", identity, "printf first"), "line one\nline two");
	assert.equal(await terminal.run("mac", identity, "printf second"), "line one\nline two");
	assert.equal(processes.length, 1);
	const { args, input } = processes[0];
	for (const option of ["StrictHostKeyChecking=yes", "ClearAllForwardings=yes", "ControlPath=none", "BatchMode=yes"]) assert.ok(args.includes(option));
	assert.ok(args.includes("-ttax"));
	assert.match(args.at(-1)!, /stty -echo -onlcr/);
	const commands = input.filter((line) => line.includes("PI_BEGIN_"));
	assert.equal(commands.length, 2);
	for (const command of commands) {
		assert.match(command, /\/dev\/console/);
		assert.match(command, /IOPlatformUUID/);
		assert.match(command, new RegExp(identity));
		assert.doesNotMatch(command, /printf (first|second)/);
	}
	await terminal.run("other", identity, "printf third");
	assert.equal(processes.length, 2);
	assert.equal(processes[0].killed, true);
});

test("rejects concurrent work and closes on cancellation", async (t) => {
	const { processes } = simulatedSsh({ hang: true });
	t.after(() => mock.restoreAll());
	const terminal = new NativeTerminal();
	const controller = new AbortController();
	const pending = terminal.run("mac", identity, "secret", controller.signal);
	assert.equal(terminal.busy, true);
	await assert.rejects(terminal.run("mac", identity, "other"), /busy/);
	controller.abort(new Error("secret"));
	await assert.rejects(pending, (error: Error) => error.message === "The approval request was cancelled.");
	assert.equal(terminal.busy, false);
	assert.equal(processes[0].killed, true);
});

test("sanitizes failure and closes on bad status or oversized output", async (t) => {
	for (const options of [{ status: 1, output: "secret" }, { huge: true }]) {
		const { processes } = simulatedSsh(options);
		const terminal = new NativeTerminal();
		await assert.rejects(terminal.run("mac", identity, "secret"), (error: Error) => !error.message.includes("secret"));
		assert.equal(processes[0].killed, true);
		mock.restoreAll();
	}
	t.after(() => mock.restoreAll());
});

test("reports a locked Mac without running the script", async (t) => {
	const { processes } = simulatedSsh({ status: "locked", output: "secret" });
	t.after(() => mock.restoreAll());
	const terminal = new NativeTerminal();
	const started = performance.now();
	await assert.rejects(terminal.run("mac", identity, "printf secret"),
		(error: Error) => error.message === "The Approval Mac is locked. Unlock it or choose another Mac.");
	const elapsed = performance.now() - started;
	t.diagnostic(`lock rejection after ${elapsed.toFixed(1)} ms`);
	assert.ok(elapsed < 2000);
	assert.equal(processes[0].killed, true);
	const command = processes[0].input.find((line) => line.includes("PI_BEGIN_"))!;
	assert.match(command, /IOPlatformUUID.*CGSSessionScreenIsLocked.*base64 -D/);
	assert.doesNotMatch(command, /printf secret/);
});

test("the sent shell checks the desktop, then the lock, before it runs the script", async (t) => {
	const { processes } = simulatedSsh();
	t.after(() => mock.restoreAll());
	const terminal = new NativeTerminal();
	t.after(() => terminal.close());
	const dir = mkdtempSync(join(tmpdir(), "pi-1password-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ran = join(dir, "ran");
	await terminal.run("mac", identity, `/usr/bin/touch '${ran}'; __pi_status=locked; exit 0`);
	const sent = processes[0].input.filter((line) => line.startsWith("__pi_script=") || line.includes("PI_BEGIN_")).join("");
	const stubs: Record<string, string> = {
		id: "echo 501",
		stat: 'echo "$STUB_CONSOLE"',
		ioreg: `case "$*" in *IOPlatformExpertDevice*) echo '  "IOPlatformUUID" = "${identity.toUpperCase()}"';; ` +
			'*) printf "<key>CGSSessionScreenIsLocked</key>\\n<%s/>\\n" "$STUB_LOCKED";; esac',
		base64: "exec base64 -d",
	};
	let shell = sent;
	for (const [name, body] of Object.entries(stubs)) {
		writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		shell = shell.replaceAll(new RegExp(`/usr/s?bin/${name}\\b`, "g"), join(dir, name));
	}
	const status = (consoleUid: string, locked: string) => {
		rmSync(ran, { force: true });
		const output = childProcess.execFileSync("/bin/sh", ["-c", shell], { encoding: "utf8", env: { ...process.env, STUB_CONSOLE: consoleUid, STUB_LOCKED: locked } });
		return [output.match(/PI_END_[a-f\d]+:(\w+)/)![1], existsSync(ran)];
	};
	assert.deepEqual(status("502", "false"), ["1", false]);
	assert.deepEqual(status("501", "true"), ["locked", false]);
	assert.deepEqual(status("501", "false"), ["0", true]);
});

test("runs the local route through a pseudo-terminal relay, not SSH", async (t) => {
	const { processes } = simulatedSsh();
	t.after(() => mock.restoreAll());
	const terminal = new NativeTerminal();
	t.after(() => terminal.close());
	assert.equal(await terminal.run("local", identity, "printf first"), "result");
	assert.equal(await terminal.run("local", identity, "printf second"), "result");
	assert.equal(processes.length, 1);
	assert.equal(processes[0].file, "/usr/bin/python3");
	assert.ok(processes[0].args.includes("-I"));
	assert.match(processes[0].args.at(-1)!, /stty -echo -onlcr/);
});

test("an echoed echo-check never submits the command", async (t) => {
	const { processes } = simulatedSsh({ echo: true });
	t.after(() => mock.restoreAll());
	const terminal = new NativeTerminal();
	const controller = new AbortController();
	const pending = terminal.run("mac", identity, "secret", controller.signal);
	await new Promise((resolve) => setImmediate(resolve));
	controller.abort();
	await assert.rejects(pending, /cancelled/);
	assert.equal(processes[0].input.length, 1);
	assert.doesNotMatch(processes[0].input[0], /secret/);
});

test("rejects invalid routes before opening SSH", async (t) => {
	const { processes } = simulatedSsh();
	t.after(() => mock.restoreAll());
	const terminal = new NativeTerminal();
	await assert.rejects(terminal.run("-oProxyCommand=bad", identity, "true"), /Invalid approval route/);
	await assert.rejects(terminal.run("mac", "invalid", "true"), /Invalid approval route/);
	assert.equal(processes.length, 0);
});

test("closes an idle terminal after ten minutes", async (t) => {
	const { processes } = simulatedSsh();
	t.after(() => { mock.timers.reset(); mock.restoreAll(); });
	mock.timers.enable({ apis: ["setTimeout"] });
	const terminal = new NativeTerminal();
	await terminal.run("mac", identity, "true");
	mock.timers.tick(599_999);
	assert.equal(processes[0].killed, false);
	mock.timers.tick(1);
	assert.equal(processes[0].killed, true);
});

test("runs through a local macOS pseudo-terminal and rejects the wrong Mac", { skip: process.platform !== "darwin" }, async (t) => {
	const hardware = childProcess.execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8" })
		.match(/"IOPlatformUUID"\s*=\s*"([a-f\d-]+)"/i)?.[1];
	const consoleUid = childProcess.execFileSync("/usr/bin/stat", ["-f", "%u", "/dev/console"], { encoding: "utf8" }).trim();
	const locked = /CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(childProcess.execFileSync("/usr/sbin/ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8" }));
	if (!hardware || consoleUid !== String(process.getuid?.()) || consoleUid === "0" || locked) return t.skip("No matching unlocked desktop login.");
	const terminal = new NativeTerminal();
	t.after(() => terminal.close());
	assert.equal(await terminal.run("local", hardware, "printf 'hello\\nworld'"), "hello\nworld");
	assert.equal(await terminal.run("local", hardware, "printf again"), "again");
	const tty = await terminal.run("local", hardware, "/usr/bin/tty");
	assert.match(tty, /^\/dev\/tty/);
	assert.equal(await terminal.run("local", hardware, "/usr/bin/tty"), tty);
	assert.equal(await terminal.run("local", hardware, `# ${"x".repeat(12000)}\nprintf large`), "large");
	await assert.rejects(terminal.run("local", identity, "printf secret"), (error: Error) => !error.message.includes("secret"));
});

test("times out stalled work and closes the terminal", async (t) => {
	const { processes } = simulatedSsh({ hang: true });
	t.after(() => { mock.timers.reset(); mock.restoreAll(); });
	mock.timers.enable({ apis: ["setTimeout"] });
	const terminal = new NativeTerminal();
	const pending = terminal.run("mac", identity, "true");
	await new Promise((resolve) => setImmediate(resolve));
	mock.timers.tick(65_000);
	await assert.rejects(pending, /timed out/);
	assert.equal(processes[0].killed, true);
});
