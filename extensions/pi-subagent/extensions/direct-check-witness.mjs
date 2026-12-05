import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// This supervisor retains descriptor 3 outside the check's process group.
// It never signals a saved group ID: only the group's live leader can do that.
const [timeoutText, ...args] = process.argv.slice(2);
const leader = spawn(process.execPath, [fileURLToPath(new URL("./direct-check-supervisor.mjs", import.meta.url)), timeoutText, ...args],
	{ detached: true, stdio: ["ignore", "inherit", "inherit", "ignore", "ipc"] });
let result, exited = false, spawnError;
leader.on("message", (message) => { result = message; });
leader.on("error", (error) => { if (!leader.pid) { spawnError = error.message; exited = true; } });
leader.on("exit", () => { exited = true; });
const stop = () => { if (leader.connected) leader.send("stop", () => {}); };
process.on("message", (message) => { if (message === "stop") stop(); });
const deadline = setTimeout(stop, Number(timeoutText));

function poll() {
	if (exited) {
		let empty = !leader.pid;
		if (leader.pid) {
			// The kernel checks the whole group atomically. A process-table
			// snapshot can miss a child created while the table is being read.
			try { process.kill(-leader.pid, 0); }
			catch (error) { empty = error.code === "ESRCH"; }
		}
		if (empty) {
			clearTimeout(deadline);
			if (process.connected) process.send(result ?? { error: spawnError ?? "Verification group ended without an exit result." }, () => process.disconnect());
			return;
		}
	}
	setTimeout(poll, 50);
}
poll();
