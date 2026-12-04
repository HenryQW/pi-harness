import { spawn, spawnSync } from "node:child_process";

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
const child = spawn(executable, args, { stdio: ["ignore", "inherit", "inherit"] });
let result;
child.once("error", (error) => { result = { error: error.message }; });
child.once("exit", (code, signal) => { result = signal ? { error: `Verification ended by ${signal}.` } : { code }; });
child.once("close", () => { if (!result) result = { error: "Verification exit was not observed." }; });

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
