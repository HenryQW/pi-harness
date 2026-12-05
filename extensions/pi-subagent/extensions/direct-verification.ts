import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { processLeaseIdentity } from "../dist/process-lease.js";
import type { NativeSession } from "./direct-native.ts";
import { VERIFICATION_LIMITS, type Delegation } from "./workflow.ts";

type Check = NonNullable<Delegation["verification"]>["checks"][number];
export type VerificationProof = { state: "pending" | "proved" | "lost" };

/** A private supervisor holds the exact lease until the check group is empty. */
export async function runAcceptanceCheck(check: Check, session: NativeSession, signal: AbortSignal, scope: () => boolean, onWitness?: (proof: VerificationProof) => void): Promise<{ code: number; output: string }> {
	signal.throwIfAborted();
	if (!scope()) throw new Error("Verification scope changed before launch.");
	if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Verification process groups require macOS or Linux.");
	const file = await open(session.leasePath, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const identity = await processLeaseIdentity(session.leasePath, session.leaseIdentity);
		const actual = await file.stat({ bigint: true });
		if (String(actual.dev) !== identity.device || String(actual.ino) !== identity.inode) throw new Error("Verification lease descriptor changed.");
		signal.throwIfAborted();
		if (!scope()) throw new Error("Verification scope changed before launch.");
		return await new Promise((resolve, reject) => {
			const witnessArgs = [fileURLToPath(new URL("./direct-check-witness.mjs", import.meta.url)), String(check.timeoutMs), check.executable, ...check.args];
			const linux = process.platform === "linux";
			const args = linux ? ["-I", fileURLToPath(new URL("./direct-check-exec.py", import.meta.url)), "reap", process.execPath, ...witnessArgs] : witnessArgs;
			const child = spawn(linux ? "/usr/bin/python3" : process.execPath, args,
				{ cwd: session.cwd, stdio: ["ignore", "pipe", "pipe", file.fd, "ipc"], detached: true });
			let settled = false, interrupted = "", size = 0, truncated = false;
			let result: { code?: number; error?: string } | undefined;
			const chunks: Buffer[] = [];
			const collect = (chunk: Buffer) => {
				const remaining = VERIFICATION_LIMITS.outputBytes - size;
				if (remaining > 0) { const part = chunk.subarray(0, remaining); chunks.push(part); size += part.length; }
				if (chunk.length > remaining) truncated = true;
			};
			child.stdout!.on("data", collect);
			child.stderr!.on("data", collect);
			const proof: VerificationProof = { state: "pending" };
			onWitness?.(proof);
			child.on("message", (message) => {
				if (message && typeof message === "object") result = message as typeof result;
			});
			const lost = () => { if (proof.state === "pending") proof.state = "lost"; };
			child.once("error", lost);
			// The message proves the group is empty; exit proves the witness no longer holds the lease.
			child.once("exit", () => { if (proof.state === "pending") proof.state = result ? "proved" : "lost"; });
			let hard: ReturnType<typeof setTimeout> | undefined;
			const stop = (reason: string) => {
				if (interrupted) return;
				interrupted = reason;
				if (child.connected) child.send("stop", () => {});
				hard = setTimeout(() => finish(new Error(`${reason}; process exit was not observed.`)), 2000);
			};
			const abort = () => stop("Verification cancelled");
			const timer = setTimeout(() => stop("Verification timed out"), check.timeoutMs);
			const finish = (error?: Error, code?: number | null, termination?: NodeJS.Signals | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer); if (hard) clearTimeout(hard);
				signal.removeEventListener("abort", abort);
				child.stdout!.destroy(); child.stderr!.destroy();
				if (error || interrupted || code !== 0 || termination || !result || typeof result.code !== "number") reject(error ?? new Error(interrupted || result?.error || `Verification supervisor ended without an exit result${termination ? ` (${termination})` : ""}.`));
				else resolve({ code: result.code, output: Buffer.concat(chunks).toString("utf8") + (truncated ? "\n[output truncated]" : "") });
			};
			child.once("error", (error) => finish(error));
			child.once("close", (code, termination) => finish(undefined, code, termination));
			signal.addEventListener("abort", abort, { once: true });
			if (signal.aborted) abort();
		});
	} finally { await file.close(); }
}
