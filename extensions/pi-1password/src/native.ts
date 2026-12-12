import childProcess, { type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";

const idleMs = 10 * 60_000;
const timeoutMs = 65_000;
const outputLimit = 1024 * 1024;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export function validTarget(target: string): boolean {
	const uri = /^ssh:\/\/(?:(\w[\w.-]*)@)?(\[[a-f\d:.]+\]|[a-z\d][a-z\d_.-]*)(?::(\d{1,5}))?$/i.exec(target);
	if (uri) return (!uri[3] || (Number(uri[3]) > 0 && Number(uri[3]) <= 65535)) &&
		(!uri[2].startsWith("[") || isIP(uri[2].slice(1, -1)) === 6);
	const parts = target.split("@");
	return parts.length <= 2 && (parts.length === 1 || /^[a-z\d_][a-z\d_.-]*$/i.test(parts[0])) &&
		(/^[a-z\d][a-z\d_.-]*$/i.test(parts.at(-1)!) || isIP(parts.at(-1)!) === 6);
}

export const desktopCheck = '[ "$(/usr/bin/id -u)" != 0 ] && [ "$(/usr/bin/id -u)" = "$(/usr/bin/stat -f %u /dev/console)" ] || exit 1';

const ptyRelay = `import os,pty,select,sys\npid,fd=pty.fork()\nif pid == 0: os.execl('/bin/sh','sh','-c',sys.argv[1])\nwhile True:\n r,_,_=select.select([0,fd],[],[])\n for source in r:\n  try: data=os.read(source,65536)\n  except OSError: sys.exit(0)\n  if not data: sys.exit(0)\n  os.write(fd if source == 0 else 1,data)`;
const lockedMessage = "The Approval Mac is locked. Unlock it or choose another Mac.";

export class NativeTerminal {
	#child: ChildProcessWithoutNullStreams | undefined;
	#route = "";
	#idle: ReturnType<typeof setTimeout> | undefined;
	#busy = false;
	#cancel: (() => void) | undefined;
	#onExit = () => this.close();

	get busy(): boolean { return this.#busy; }

	close(): void {
		clearTimeout(this.#idle);
		this.#idle = undefined;
		this.#route = "";
		const child = this.#child;
		this.#child = undefined;
		process.removeListener("exit", this.#onExit);
		this.#cancel?.();
		child?.kill("SIGKILL");
	}

	async run(target: string, identity: string, script: string, signal?: AbortSignal): Promise<string> {
		if (this.#busy) throw new Error("The approval terminal is busy.");
		if (!validTarget(target) || !uuid.test(identity)) throw new Error("Invalid approval route.");
		if (Buffer.byteLength(script) > 64 * 1024 || script.includes("\0")) throw new Error("Invalid approval command.");
		if (signal?.aborted) throw new Error("The approval request was cancelled.");
		this.#busy = true;
		clearTimeout(this.#idle);
		const route = JSON.stringify([target, identity.toLowerCase()]);
		const deadline = Date.now() + timeoutMs;
		try {
			if (this.#route !== route) this.close();
			if (!this.#child) {
				const ready = `PI_READY_${randomBytes(24).toString("hex")}`;
				const command = `/bin/stty -echo -onlcr || exit 1; PS1= PS2= ENV=/dev/null; export PS1 PS2 ENV; printf '${ready}\\n'; exec /bin/sh -s`;
				const child = target === "local"
					? childProcess.spawn("/usr/bin/python3", ["-I", "-c", ptyRelay, command], { stdio: "pipe" })
					: childProcess.spawn("/usr/bin/ssh", ["-ttax", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
						"-o", "UpdateHostKeys=no", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
						"-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ForkAfterAuthentication=no",
						"-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
						"--", target, command], { stdio: "pipe" });
				this.#child = child;
				process.once("exit", this.#onExit);
				child.stderr.resume();
				child.stdin.on("error", () => this.#disconnected(child));
				child.on("error", () => this.#disconnected(child));
				child.on("close", () => this.#disconnected(child));
				await this.#receive(child, Buffer.from(`${ready}\n`), signal, true, deadline);
				this.#route = route;
			}
			const child = this.#child!;
			const echoReady = `PI_ECHO_${randomBytes(24).toString("hex")}`;
			if (signal?.aborted) throw new Error("The approval request was cancelled.");
			const echoCheck = this.#receive(child, Buffer.from(`${echoReady}\n`), signal, true, deadline);
			// An interactive shell's job control can print setpgid errors into the command output.
			child.stdin.write(`set +m; /bin/stty -echo -onlcr && printf '${echoReady}\\n'\n`, (error) => { if (error) this.#disconnected(child); });
			await echoCheck;
			const marker = `PI_END_${randomBytes(24).toString("hex")}`;
			const begin = `PI_BEGIN_${randomBytes(24).toString("hex")}\n`;
			const encoded = Buffer.from(script, "utf8").toString("base64").match(/.{1,512}/g) ?? [];
			for (const [index, part] of ["", ...encoded].entries()) {
				const ack = `PI_ACK_${randomBytes(24).toString("hex")}`;
				if (signal?.aborted) throw new Error("The approval request was cancelled.");
				const received = this.#receive(child, Buffer.from(`${ack}\n`), signal, true, deadline);
				child.stdin.write(`__pi_script=${index === 0 ? "''" : `"\${__pi_script}${part}"`}; printf '${ack}\\n'\n`,
					(error) => { if (error) this.#disconnected(child); });
				await received;
			}
			const command = `printf '${begin.replace("\n", "\\n")}'; __pi_status=1; if ( ` +
				`${desktopCheck}; ` +
				`[ "$(/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice | /usr/bin/awk -F '\"' '$2 == \"IOPlatformUUID\" {print $4}' | /usr/bin/tr '[:upper:]' '[:lower:]')" = '${identity.toLowerCase()}' ] || exit 1 ) 2>/dev/null; then ` +
				`if /usr/sbin/ioreg -n Root -d1 -a 2>/dev/null | /usr/bin/grep -A1 CGSSessionScreenIsLocked | /usr/bin/grep -q '<true/>'; then __pi_status=locked; ` +
				`else ( eval "$(printf '%s' "$__pi_script" | /usr/bin/base64 -D)" ) 2>/dev/null; __pi_status=$?; fi; fi; ` +
				`unset __pi_script; printf '\\n${marker}:%s\\n' "$__pi_status"\n`;
			if (signal?.aborted) throw new Error("The approval request was cancelled.");
			const result = this.#receive(child, Buffer.from(`\n${marker}:`), signal, false, deadline, Buffer.from(begin));
			child.stdin.write(command, (error) => { if (error) this.#disconnected(child); });
			const output = await result;
			this.#idle = setTimeout(() => this.close(), idleMs);
			this.#idle.unref();
			return output;
		} catch (error) {
			this.close();
			const messages = ["The approval request was cancelled.", "The approval terminal disconnected.",
				"The approval terminal timed out.", "The approval terminal output exceeded the limit.",
				"The approval request failed. Check the selected Mac and desktop approval.", lockedMessage];
			throw new Error(error instanceof Error && messages.includes(error.message) ? error.message : "The approval terminal failed.");
		} finally {
			this.#busy = false;
		}
	}

	#disconnected(child: ChildProcessWithoutNullStreams): void {
		if (this.#child === child) this.close();
	}

	#receive(child: ChildProcessWithoutNullStreams, marker: Buffer, signal: AbortSignal | undefined, ready: boolean, deadline: number, begin?: Buffer): Promise<string> {
		return new Promise((resolve, reject) => {
			let data = Buffer.alloc(0);
			const finish = (error?: string, output?: string) => {
				clearTimeout(timer);
				child.stdout.off("data", onData);
				signal?.removeEventListener("abort", onAbort);
				this.#cancel = undefined;
				if (error) reject(new Error(error));
				else resolve(output ?? "");
			};
			const onAbort = () => finish("The approval request was cancelled.");
			const onData = (chunk: Buffer) => {
				data = Buffer.concat([data, chunk]);
				if (data.length > outputLimit + 1024) return finish("The approval terminal output exceeded the limit.");
				if (begin) {
					const start = data.indexOf(begin);
					if (start < 0) return;
					data = data.subarray(start + begin.length);
					begin = undefined;
				}
				const at = data.indexOf(marker);
				if (at < 0) return;
				if (ready) return finish();
				const end = data.indexOf(10, at + marker.length);
				if (end < 0) return;
				const status = data.subarray(at + marker.length, end).toString("ascii");
				if (status === "locked") return finish(lockedMessage);
				if (status !== "0") return finish("The approval request failed. Check the selected Mac and desktop approval.");
				if (at > outputLimit) return finish("The approval terminal output exceeded the limit.");
				finish(undefined, data.subarray(0, at).toString("utf8"));
			};
			const timer = setTimeout(() => finish("The approval terminal timed out."), Math.max(0, deadline - Date.now()));
			this.#cancel = () => finish("The approval terminal disconnected.");
			child.stdout.on("data", onData);
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) onAbort();
		});
	}
}
