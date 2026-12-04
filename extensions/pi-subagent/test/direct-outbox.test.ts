import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createDirectOutbox, DIRECT_OUTBOX_ANCHOR, DIRECT_RESULT_TYPE, type DirectCompletion } from "../extensions/direct-outbox.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function completion(id: string, outcome: "completed" | "failed" = "completed"): DirectCompletion {
	return { customType: DIRECT_RESULT_TYPE, display: true, content: `exact ${id} ${outcome}`, details: { taskId: id, outcome, mode: "single", entries: [{ id, index: 0, name: id, role: "worker", status: outcome === "completed" ? "succeeded" : "rejected", summary: id }] } };
}
function fixture(root: string) {
	let branch: any[] = [];
	const sent: any[] = [];
	const errors: string[] = [];
	let failSend = false;
	const sessionFile = join(root, "session.jsonl");
	const ctx = { sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "session", getBranch: () => branch } } as unknown as ExtensionContext;
	const pi = {
		appendEntry(customType: string, data: unknown) { branch.push({ id: `entry-${branch.length}`, type: "custom", customType, data }); },
		sendMessage(message: any, options: any) {
			if (failSend) throw new Error("send failed");
			// Delivery must not precede the durable write.
			const records = readdirSync(`${sessionFile}.subagent-outbox`).flatMap((name) => { try { return [JSON.parse(readFileSync(join(`${sessionFile}.subagent-outbox`, name), "utf8"))]; } catch { return []; } });
			for (const item of message.details.completions ?? [message]) assert.deepEqual(records.find((record) => record.result.details.taskId === item.details.taskId)?.result, item);
			sent.push({ message, options });
		},
	} as unknown as ExtensionAPI;
	const outbox = createDirectOutbox(pi, (error) => errors.push(error));
	return { ctx, outbox, sent, errors, sessionFile, get branch() { return branch; }, set branch(value: any[]) { branch = value; }, set failSend(value: boolean) { failSend = value; } };
}

test("coalesces ready independent results at the parent turn boundary and preserves each result", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "direct-outbox-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const f = fixture(root); f.outbox.activate(f.ctx); f.outbox.startTurn();
	const one = f.outbox.anchor(f.ctx); const two = f.outbox.anchor(f.ctx); const later = f.outbox.anchor(f.ctx);
	f.outbox.complete(one, completion("one"), true); f.outbox.complete(two, completion("two", "failed"), true);
	await tick(); assert.equal(f.sent.length, 0);
	f.outbox.endTurn(f.ctx); await tick();
	assert.equal(f.sent.length, 1);
	assert.deepEqual(f.sent[0].message.details.completions, [completion("one"), completion("two", "failed")]);
	assert.match(f.sent[0].message.content, /exact one completed/); assert.match(f.sent[0].message.content, /exact two failed/);
	assert.deepEqual(f.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	f.outbox.complete(later, completion("later"), true); await tick();
	assert.deepEqual(f.sent[1].message, completion("later"));
});

test("recovers only the active branch and uses saved messages as receipts", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "direct-outbox-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const f = fixture(root); f.outbox.activate(f.ctx);
	const scope = f.outbox.anchor(f.ctx); const original = [...f.branch];
	f.branch = [{ id: "other", type: "custom", customType: DIRECT_OUTBOX_ANCHOR }]; f.outbox.branch(f.ctx);
	f.outbox.complete(scope, completion("one"), false); await tick(); assert.equal(f.sent.length, 0);
	f.branch = original; f.outbox.branch(f.ctx); await tick(); assert.equal(f.sent.length, 1);
	// A send alone is not a receipt. A reload can repeat it.
	const reload = createDirectOutbox({ sendMessage: (message: any) => f.sent.push({ message }) } as unknown as ExtensionAPI, (error) => f.errors.push(error));
	reload.activate(f.ctx); await tick(); assert.equal(f.sent.length, 2);
	f.branch.push({ id: "receipt", type: "custom_message", customType: DIRECT_RESULT_TYPE, details: f.sent[1].message.details });
	const again = createDirectOutbox({ sendMessage: (message: any) => f.sent.push({ message }) } as unknown as ExtensionAPI, (error) => f.errors.push(error));
	again.activate(f.ctx); await tick(); assert.equal(f.sent.length, 2); assert.deepEqual(f.errors, []);
});

test("failed sends remain recoverable and saved batch receipts cover every member", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "direct-outbox-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const f = fixture(root); f.outbox.activate(f.ctx); f.outbox.startTurn();
	const one = f.outbox.anchor(f.ctx); const two = f.outbox.anchor(f.ctx);
	f.outbox.complete(one, completion("one"), true); f.outbox.complete(two, completion("two", "failed"), true);
	f.failSend = true; f.outbox.endTurn(f.ctx); await tick();
	assert.equal(f.sent.length, 0); assert.match(f.errors[0]!, /send failed/);
	f.failSend = false; f.outbox.settled(f.ctx); await tick(); assert.equal(f.sent.length, 1);
	f.branch.push({ id: "receipt", type: "custom_message", customType: DIRECT_RESULT_TYPE, details: f.sent[0].message.details });
	f.outbox.branch(f.ctx); await tick(); assert.equal(f.sent.length, 1);
});

test("retries an unreceipted send after settlement without duplicates during a tool loop", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "direct-outbox-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const f = fixture(root); f.outbox.activate(f.ctx);
	const scope = f.outbox.anchor(f.ctx); f.outbox.complete(scope, completion("one"), true);
	await tick(); assert.equal(f.sent.length, 1);
	f.outbox.settled(f.ctx); await tick(); assert.equal(f.sent.length, 1);
	f.outbox.startTurn(); f.outbox.endTurn(f.ctx);
	assert.equal(f.sent.length, 1);
	f.outbox.settled(f.ctx); await tick();
	assert.equal(f.sent.length, 2);
	f.branch.push({ id: "receipt", type: "custom_message", customType: DIRECT_RESULT_TYPE, details: f.sent[1].message.details });
	f.outbox.startTurn(); f.outbox.endTurn(f.ctx); assert.equal(f.sent.length, 2);
});

test("a damaged record reports an error without blocking other completions", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "direct-outbox-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const f = fixture(root); f.outbox.activate(f.ctx); f.outbox.startTurn();
	const scope = f.outbox.anchor(f.ctx); f.outbox.complete(scope, completion("one"), true);
	writeFileSync(join(`${f.sessionFile}.subagent-outbox`, "damaged.json"), "{");
	f.outbox.endTurn(f.ctx); await tick();
	assert.deepEqual(f.sent[0].message, completion("one"));
	assert.match(f.errors[0]!, /damaged.json/);
});

test("retains an unsaved completion and retries before any delivery", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "direct-outbox-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const f = fixture(root); f.outbox.activate(f.ctx); const scope = f.outbox.anchor(f.ctx);
	writeFileSync(`${f.sessionFile}.subagent-outbox`, "blocked");
	f.outbox.complete(scope, completion("one"), true); await tick();
	assert.equal(f.sent.length, 0); assert.match(f.errors[0]!, /could not be saved/);
	rmSync(`${f.sessionFile}.subagent-outbox`); mkdirSync(`${f.sessionFile}.subagent-outbox`);
	f.outbox.settled(f.ctx); await tick(); assert.deepEqual(f.sent[0].message, completion("one"));
});
