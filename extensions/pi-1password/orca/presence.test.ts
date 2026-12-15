import assert from "node:assert/strict";
import test from "node:test";
import { localHostName, parseSignals, pick, type Presence } from "./presence.ts";

const hubIp = "192.0.2.1";
const secondIp = "198.51.100.2";
const at = (over: Partial<Presence> = {}): Presence =>
	({ console: "person", user: "person", locked: "no", lid_closed: "no", hid_idle_s: "3", vnc_peers: "", ...over });
const hub = at;
const second = at;

test("automatic picks the Mac the person sits at", () => {
	const cases: [string, Record<string, Presence | string>, string | null, string, Record<string, string>][] = [
		["hub-mac screen-shared from second-mac", { "hub-mac": hub({ vnc_peers: `${secondIp},` }), "second-mac": second() },
			"second-mac", "second-mac is the only Mac in use.", { "hub-mac": "screen-shared into", "second-mac": "present" }],
		["second-mac screen-shared from hub-mac", { "hub-mac": hub(), "second-mac": second({ vnc_peers: `${hubIp},` }) },
			"hub-mac", "hub-mac is the only Mac in use.", { "hub-mac": "present", "second-mac": "screen-shared into" }],
		["hub-mac used 5 s ago, second-mac 600 s ago", { "hub-mac": hub({ hid_idle_s: "5" }), "second-mac": second({ hid_idle_s: "600" }) },
			"hub-mac", "hub-mac was used 5 s ago, second-mac 600 s ago.", { "hub-mac": "present", "second-mac": "present" }],
		["hub-mac idle 700 s, second-mac 3 s", { "hub-mac": hub({ hid_idle_s: "700" }), "second-mac": second({ hid_idle_s: "3" }) },
			"second-mac", "second-mac was used 3 s ago, hub-mac 700 s ago.", { "hub-mac": "present", "second-mac": "present" }],
		["hub-mac shared into and second-mac locked", { "hub-mac": hub({ vnc_peers: `${secondIp},` }), "second-mac": second({ locked: "yes" }) },
			null, "No Mac is in use.", { "hub-mac": "screen-shared into", "second-mac": "locked" }],
		["both used in the last 60 s", { "hub-mac": hub({ hid_idle_s: "30" }), "second-mac": second({ hid_idle_s: "40" }) },
			null, "More than one Mac was used in the last 60 s.", { "hub-mac": "present", "second-mac": "present" }],
		["hub-mac screen-shared from an unreachable second-mac", { "hub-mac": hub({ vnc_peers: `${secondIp},` }), "second-mac": "unreachable" },
			null, "No Mac is in use.", { "hub-mac": "screen-shared into", "second-mac": "unreachable" }],
		["hub-mac screen-shared from an unknown peer", { "hub-mac": hub({ vnc_peers: "203.0.113.9," }) },
			null, "No Mac is in use.", { "hub-mac": "screen-shared into" }],
		["hub-mac locked and second-mac unreachable", { "hub-mac": hub({ locked: "yes" }), "second-mac": "unreachable" },
			null, "No Mac is in use.", { "hub-mac": "locked", "second-mac": "unreachable" }],
		["another user at the console", { "hub-mac": hub({ console: "someone-else" }) },
			null, "No Mac is in use.", { "hub-mac": "not at the console" }],
		["an unknown idle time", { "hub-mac": hub({ hid_idle_s: "" }), "second-mac": second({ hid_idle_s: "900" }) },
			null, "More than one Mac was used in the last 60 s.", { "hub-mac": "present", "second-mac": "present" }],
	];
	for (const [name, macs, mac, reason, why] of cases) assert.deepEqual(pick(macs), { mac, reason, why }, name);
});

test("a missing or unknown lock value reads as locked", () => {
	assert.equal(parseSignals("console=someone\nlid_closed=no").locked, "yes");
	assert.equal(parseSignals("locked=maybe").locked, "yes");
	assert.equal(parseSignals("locked=no").locked, "no");
	assert.deepEqual(parseSignals("user=person\nvnc_peers=198.51.100.2,"), {
		console: "", user: "person", locked: "yes", lid_closed: "no", hid_idle_s: "", vnc_peers: "198.51.100.2,", identity: "",
	});
});

test("the Mac name is the LocalHostName, and a bad one fails", () => {
	assert.equal(localHostName(() => "Second-Mac\n"), "Second-Mac");
	assert.throws(() => localHostName(() => { throw new Error("spawn scutil ENOENT"); }), /^Error: This Mac has no valid LocalHostName\./);
	for (const bad of ["", "\n", "Mac.lan\n", "-mac\n"]) assert.throws(() => localHostName(() => bad), /no valid LocalHostName/, JSON.stringify(bad));
});
