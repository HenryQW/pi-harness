import { execFile } from "node:child_process";
import { hostname, userInfo } from "node:os";
import { promisify } from "node:util";
import type { OrcaWorkerApi } from "orca/worker";
import { isActionName, metadata } from "../src/bridge.mjs";
import { NativeTerminal } from "../src/native.ts";
import { actionsScript, listScript } from "../src/operations.ts";
import { type Field, fail, parseActionInput, parseActionsInput, parseListInput, parseResponse, parseSelect, parseSignals, pickHere, type Signals, type Status } from "./protocol.ts";

const exec = promisify(execFile);
const signalsScript = String.raw`echo console=$(/usr/bin/stat -f %Su /dev/console)
/usr/sbin/ioreg -n Root -d1 -a | /usr/bin/plutil -extract IOConsoleUsers xml1 -o - - 2>/dev/null | /usr/bin/grep -A1 CGSSessionScreenIsLocked | /usr/bin/grep -q '<true/>' && echo locked=yes || echo locked=no
echo hid_idle_s=$(/usr/sbin/ioreg -c IOHIDSystem | /usr/bin/awk '/HIDIdleTime/ {printf "%d", $NF/1000000000; exit}')
echo lid_closed=$(/usr/sbin/ioreg -r -k AppleClamshellState -d1 | /usr/bin/awk '/AppleClamshellState/{print ($NF=="Yes")?"yes":"no"; exit}')
echo identity=$(/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice | /usr/bin/awk -F '"' '$2 == "IOPlatformUUID" {print $4}')`;

export async function readSignals(): Promise<Signals> {
	const { stdout } = await exec("/bin/sh", ["-c", signalsScript], { encoding: "utf8", timeout: 5000 });
	return parseSignals(stdout);
}

export default function activate(orca: OrcaWorkerApi, terminal = new NativeTerminal(), signals = readSignals, self = hostname().replace(/\.local$/, "")) {
	const user = userInfo().username;
	const pending: Status["pending"] = [];
	let lastError: Status["lastError"] = null;
	let chain: Promise<unknown> = Promise.resolve();

	const presence = () => signals().catch(() => {
		throw new Error("This Mac's lock state could not be read.");
	});

	const mode = async () => {
		const stored = await orca.storage.get("mode");
		return typeof stored === "string" ? stored : "auto";
	};

	async function run<T>(script: string, field: Field, signal: AbortSignal, answer: (value: unknown) => T): Promise<T> {
		const job = { mac: self, kind: "run" as const };
		let started = false;
		try {
			const selected = await mode();
			if (selected !== "auto" && selected !== self) throw fail(`Choose auto or ${self} in the 1Password approval panel.`, "conflict");
			const here = await presence();
			if (selected === "auto" && !pickHere(self, here, user).mac) {
				throw fail("No approval Mac is in use. Unlock this Mac, or choose it in the 1Password approval panel.", "conflict");
			}
			started = true;
			pending.push(job);
			orca.panels.post("pending", { mac: self });
			const output = chain.then(() => {
				signal.throwIfAborted();
				return terminal.run("local", here.identity, script, signal);
			});
			chain = output.catch(() => undefined);
			const result = answer(parseResponse(await output, field));
			lastError = null;
			return result;
		} catch (error) {
			lastError = { mac: started ? self : null, message: (error as Error).message, at: Date.now() };
			throw error;
		} finally {
			if (started) {
				pending.splice(pending.indexOf(job), 1);
				orca.panels.post("pending", { mac: null });
			}
			orca.panels.post("state", {});
		}
	}

	orca.panels.handle("list", async (input, { signal }) => {
		const list = parseListInput(input);
		return run(listScript(list), "result", signal, (rows) => ({ approvalMac: self, rows: metadata(list.operation, rows) }));
	});
	orca.panels.handle("actions", async (input, { signal }) => {
		parseActionsInput(input);
		return run(actionsScript(), "actions", signal, (actions) => {
			if (!Array.isArray(actions) || !actions.every(isActionName)) throw new Error("This Mac returned invalid action names.");
			return { approvalMac: self, actions };
		});
	});
	orca.panels.handle("action", async (input, { signal }) => {
		const action = parseActionInput(input);
		return run(actionsScript(action), "completed", signal, (completed) => {
			if (completed !== true) throw new Error("The approved action did not complete.");
			return { approvalMac: self, completed: true };
		});
	});
	orca.panels.handle("select", async (input) => {
		const selected = parseSelect(input, self);
		await orca.storage.set("mode", selected.mode);
		orca.panels.post("state", {});
		return selected;
	});
	orca.panels.handle("status", async (): Promise<Status> => {
		const { identity: _, ...here } = await presence().catch((error: Error) => {
			lastError = { mac: self, message: error.message, at: Date.now() };
			return parseSignals("");
		});
		return { self, mode: await mode(), here, auto: pickHere(self, here, user), lastError, remotes: {}, pending: [...pending] };
	});
}
