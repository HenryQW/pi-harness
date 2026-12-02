import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const opPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
// 1Password's Developer ID signing requirement for the native CLI.
const opRequirement = 'anchor apple generic and identifier "com.1password.op" and certificate leaf[subject.OU] = "2BUA8C4S2C"';
export const probeScript = [
	`PATH=${opPath}; export PATH`,
	'test "$(/usr/bin/uname -s)" = Darwin || exit 1',
	'op=$(command -v op) || exit 1',
	`/usr/bin/codesign --verify --strict -R='${opRequirement}' "$op" || exit 1`,
	`identity=$(/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice | /usr/bin/awk -F '"' '$2 == "IOPlatformUUID" {print $4}')`,
	'printf "%s\\n" "$identity" "$op"',
	'exec "$op" --version',
].join("\n");

/** @param {string} output */
export function parseProbe(output) {
	const [identity, executable, version, extra] = output.trim().split("\n");
	if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(identity) ||
		!executable?.startsWith("/") || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version) || extra !== undefined) return null;
	return { identity: identity.toLowerCase(), executable };
}

/** @param {string} file @param {string[]} args */
export async function probeOutput(file, args) {
	try {
		const { stdout } = await exec(file, args, { timeout: 6000, maxBuffer: 64 * 1024, killSignal: "SIGKILL" });
		return stdout;
	} catch {
		return null;
	}
}

/** @param {typeof probeOutput} [probe] */
export async function localApproval(probe = probeOutput) {
	if (process.platform !== "darwin") return null;
	const output = await probe("/bin/sh", ["-c", probeScript]);
	const approval = output && parseProbe(output);
	return approval ? { ...approval, executable: await realpath(approval.executable) } : null;
}
const resultBytes = 1024 * 1024;
const timeoutMs = 60_000;

/** @param {unknown} value @returns {value is string} */
export function isActionName(value) {
	return typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function validText(value) {
	return typeof value === "string" && value.trim() === value && value.length > 0 &&
		Buffer.byteLength(value) <= 1024 && !/\p{C}/u.test(value);
}

/** @param {unknown} input */
export function opArgs(input) {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid 1Password request.");
	const { operation, account, vault } = /** @type {Record<string, unknown>} */ (input);
	const accepted = ["operation", "account"];
	let args;
	switch (operation) {
		case "vaults":
			args = ["vault", "list", "--format=json"];
			break;
		case "items":
			accepted.push("vault");
			if (vault !== undefined && !validText(vault)) throw new Error("Invalid vault.");
			args = ["item", "list", "--format=json"];
			if (vault) args.push(`--vault=${vault}`);
			break;
		default:
			throw new Error("This route supports vault lists and item lists.");
	}
	if (Object.keys(input).some((key) => !accepted.includes(key))) throw new Error("Unexpected 1Password request field.");
	if (account !== undefined && !validText(account)) throw new Error("Invalid account.");
	if (account) args.push(`--account=${account}`);
	return args;
}

/**
 * @param {string} operation
 * @param {unknown} rows
 */
export function metadata(operation, rows) {
	if (!Array.isArray(rows)) throw new Error("1Password returned invalid list data.");
	return rows.map((row) => {
		if (!row || typeof row.id !== "string") throw new Error("1Password returned invalid list data.");
		if (operation === "vaults") return { id: row.id, name: String(row.name ?? "") };
		return {
			id: row.id,
			title: String(row.title ?? ""),
			category: String(row.category ?? ""),
			vault: { id: String(row.vault?.id ?? ""), name: String(row.vault?.name ?? "") },
		};
	});
}

/**
 * @param {string} executable
 * @param {{ operation: string }} input
 * @param {AbortSignal} [signal]
 */
export async function runOp(executable, input, signal) {
	const stdout = await runNativeOp(executable, opArgs(input), signal);
	return metadata(input.operation, parseMessage(stdout));
}

/**
 * @param {string} executable
 * @param {string[]} args
 * @param {AbortSignal} [signal]
 */
export async function runNativeOp(executable, args, signal) {
	signal?.throwIfAborted();
	// Use desktop authentication even if Pi or the shell has a service token.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OP_")));
	env.OP_BIOMETRIC_UNLOCK_ENABLED = "true";
	env.PATH = opPath;
	/** @type {string} */
	let stdout;
	try {
		const pending = exec(executable, args, { env, signal, encoding: "utf8", timeout: timeoutMs, maxBuffer: resultBytes, killSignal: "SIGKILL" });
		const closed = new Promise((resolve) => pending.child.once("close", resolve));
		try {
			({ stdout } = await pending);
		} finally {
			await closed;
		}
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT") throw new Error("Install the native 1Password CLI on the approval Mac.");
		if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("1Password output exceeded the limit.");
		throw new Error("1Password did not complete the request. Check approval and desktop integration on the selected Mac.");
	}
	return stdout;
}

/** @param {string} data */
function parseMessage(data) {
	try {
		return JSON.parse(data);
	} catch {
		throw new Error("Invalid JSON in 1Password response or request.");
	}
}
