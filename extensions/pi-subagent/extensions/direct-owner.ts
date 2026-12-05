import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

const HANDOFF_LIMIT = 64;

export function ownerAlive(owner: { host: string; pid: number }) {
	if (owner.host !== hostname()) return true; // A different host cannot prove the original process stopped.
	try { process.kill(owner.pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function claimOwner(root: string, name: string, token: string): string | undefined {
	let target = join(root, name);
	const candidate = join(root, `.${randomUUID()}.claim`);
	mkdirSync(candidate, { mode: 0o700 });
	try {
		const fd = openSync(join(candidate, "owner.json"), "wx", 0o600);
		try { writeFileSync(fd, JSON.stringify({ host: hostname(), pid: process.pid, token })); fsyncSync(fd); }
		finally { closeSync(fd); }
		const candidateDir = openSync(candidate, "r");
		try { fsyncSync(candidateDir); } finally { closeSync(candidateDir); }
		for (let generation = 0; generation < HANDOFF_LIMIT; generation++) {
			try {
				renameSync(candidate, target);
				const parent = openSync(root, "r");
				try { fsyncSync(parent); } finally { closeSync(parent); }
				return target;
			} catch (error) {
				if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
				const ownerData = readFileSync(join(target, "owner.json"), "utf8");
				const owner = JSON.parse(ownerData) as { host: string; pid: number; token?: string };
				if (!owner || typeof owner.host !== "string" || !Number.isSafeInteger(owner.pid) || owner.pid < 1) return undefined;
				if (owner.host === hostname() && owner.pid === process.pid && owner.token === token && !existsSync(join(target, "released"))) return target;
				if (ownerAlive(owner) && !existsSync(join(target, "released"))) return undefined;
				// Each immutable predecessor determines exactly one successor slot.
				const predecessor = createHash("sha256").update(target).update("\0").update(ownerData).digest("hex");
				target = join(root, `${name}.${predecessor}`);
			}
		}
		throw new Error("Recovery handoff generation limit reached.");
	} finally {
		if (existsSync(candidate)) {
			try { unlinkSync(join(candidate, "owner.json")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			try { rmdirSync(candidate); } catch { /* Retain a failed cleanup. */ }
		}
	}
}
