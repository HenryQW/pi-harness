import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// This process is the check's group leader. A separate supervisor holds the
// lease until this whole group is empty, including after the leader exits.
const [timeoutText, executable, ...args] = process.argv.slice(2);
const timeout = Number(timeoutText);
const stop = () => {
	// The leader is still a member, so this group ID cannot have been reused.
	process.kill(-process.pid, "SIGKILL");
};
process.on("message", (message) => { if (message === "stop") stop(); });
const deadline = setTimeout(stop, timeout);
const launcher = fileURLToPath(new URL("./direct-check-exec.py", import.meta.url));
const child = spawn("/usr/bin/python3", ["-I", launcher, "check", executable, ...args], { stdio: ["ignore", "inherit", "inherit", "pipe"] });
let startup = "", result, spawnError;
child.stdio[3].setEncoding("utf8");
child.stdio[3].on("data", (chunk) => { startup += chunk; });
child.once("error", (error) => { spawnError = error.message; });
child.once("close", (code, signal) => {
	if (spawnError || startup !== "ready\n") result = { error: `Verification launch failed: ${spawnError ?? (startup.trim() || "containment was not confirmed")}` };
	else result = signal ? { error: `Verification ended by ${signal}.` } : { code };
});

function poll() {
	if (result) {
		// ps runs in a different group, so it cannot make this group appear busy.
		const scan = spawnSync("/bin/ps", ["-A", "-o", "pid=", "-o", "pgid=", "-o", "stat="],
			{ encoding: "utf8", detached: true, timeout: 1000, maxBuffer: 4 * 1024 * 1024 });
		if (!scan.error && scan.status === 0 && !scan.stderr.trim()) {
			const lines = scan.stdout.trim().split(/\r?\n/);
			const rows = lines.map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line));
			if (rows.length && rows.every(Boolean) && !rows.some((row) => Number(row[2]) === process.pid && Number(row[1]) !== process.pid && !row[3].startsWith("Z"))) {
				clearTimeout(deadline);
				if (process.connected) process.send(result, () => process.disconnect());
				return;
			}
		}
	}
	setTimeout(poll, 50);
}
poll();
