import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

export type Presence = { console: string; user: string; locked: "yes" | "no"; lid_closed: "yes" | "no"; hid_idle_s: string; vnc_peers: string; ips: string };
export type Signals = Presence & { identity: string };
export type Pick = { mac: string | null; reason: string; why: Record<string, string> };

const exec = promisify(execFile);
const signalsScript = String.raw`echo console=$(/usr/bin/stat -f %Su /dev/console)
echo user=$(/usr/bin/id -un)
/usr/sbin/ioreg -n Root -d1 -a | /usr/bin/plutil -extract IOConsoleUsers xml1 -o - - 2>/dev/null | /usr/bin/grep -A1 CGSSessionScreenIsLocked | /usr/bin/grep -q '<true/>' && echo locked=yes || echo locked=no
echo hid_idle_s=$(/usr/sbin/ioreg -c IOHIDSystem | /usr/bin/awk '/HIDIdleTime/ {printf "%d", $NF/1000000000; exit}')
echo lid_closed=$(/usr/sbin/ioreg -r -k AppleClamshellState -d1 | /usr/bin/awk '/AppleClamshellState/{print ($NF=="Yes")?"yes":"no"; exit}')
echo vnc_peers=$(/usr/sbin/netstat -anp tcp | /usr/bin/awk '$4 ~ /\.5900$/ && $6=="ESTABLISHED"{sub(/\.[0-9]+$/,"",$5); print $5}' | /usr/bin/sort -u | /usr/bin/tr '\n' ',')
echo ips=$(/sbin/ifconfig | /usr/bin/awk '$1=="inet" && $2 !~ /^127\./ {print $2}' | /usr/bin/tr '\n' ',')
echo identity=$(/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice | /usr/bin/awk -F '"' '$2 == "IOPlatformUUID" {print $4}')`;

// The Bonjour name (System Settings > Sharing). os.hostname() can be a DHCP name that changes with the network.
export function localHostName(read = () => execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { encoding: "utf8", timeout: 5000 })): string {
	const name = read().trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(name)) throw new Error("This Mac has no valid LocalHostName. Set one in System Settings > General > Sharing.");
	return name;
}

export async function readSignals(): Promise<Signals> {
	const { stdout } = await exec("/bin/sh", ["-c", signalsScript], { encoding: "utf8", timeout: 5000 });
	return parseSignals(stdout);
}

export function parseSignals(output: string): Signals {
	const facts = new Map(output.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
	const text = (key: string) => facts.get(key) ?? "";
	return {
		console: text("console"),
		user: text("user"),
		locked: facts.get("locked") === "no" ? "no" : "yes",
		lid_closed: facts.get("lid_closed") === "yes" ? "yes" : "no",
		hid_idle_s: text("hid_idle_s"),
		vnc_peers: text("vnc_peers"),
		ips: text("ips"),
		identity: text("identity"),
	};
}

const list = (text: string) => text.split(",").filter(Boolean);

export function pick(macs: Record<string, Presence | string>): Pick {
	const why: Record<string, string> = {};
	const known = Object.entries(macs).filter((entry): entry is [string, Presence] => typeof entry[1] !== "string");
	for (const [mac, p] of Object.entries(macs)) {
		why[mac] = typeof p === "string" ? p : !p.user || p.console !== p.user ? "not at the console" : p.locked !== "no" ? "locked" : p.lid_closed !== "no" ? "lid closed" : "present";
	}
	for (const [mac, p] of known) {
		const others = new Set(known.filter(([other]) => other !== mac).flatMap(([, q]) => list(q.ips)));
		if (why[mac] === "present" && list(p.vnc_peers).some((peer) => others.has(peer))) why[mac] = "screen-shared into";
	}
	const left = known.filter(([mac]) => why[mac] === "present")
		.map(([mac, p]) => ({ mac, idle: /^\d{1,9}$/.test(p.hid_idle_s) ? Number(p.hid_idle_s) : Number.NaN }))
		.sort((a, b) => a.idle - b.idle);
	if (!left.length) return { mac: null, reason: "No Mac is in use.", why };
	if (left.length === 1) return { mac: left[0].mac, reason: `${left[0].mac} is the only Mac in use.`, why };
	const [first, next] = left;
	if (left.some(({ idle }) => Number.isNaN(idle)) || next.idle - first.idle < 60) return { mac: null, reason: "More than one Mac was used in the last 60 s.", why };
	return { mac: first.mac, reason: `${first.mac} was used ${first.idle} s ago, ${next.mac} ${next.idle} s ago.`, why };
}
