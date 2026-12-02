import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { actionsScript, listScript } from "../src/operations.ts";

const grant = { account: "account", reference: "op://vault/item/field", url: "https://example.com/api?mode=check", header: "bearer" };
const secret = 'fixture-secret"\\value';

async function fixture(t: test.TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-op-operations-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = (name: string) => join(dir, name);
	const executable = async (name: string, body: string) => {
		await writeFile(file(name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	};
	await executable("op", `printf '%s\\n' "$@" > '${file("op-args")}'\n/usr/bin/env > '${file("op-env")}'\ncase "$1" in read) /bin/cat '${file("secret")}' ;; *) /bin/cat '${file("rows")}' ;; esac`);
	await executable("codesign", `test ! -f '${file("reject-signature")}'`);
	await executable("curl", `/usr/bin/env > '${file("curl-env")}'\nprintf '%s\\n' "$@" > '${file("curl-args")}'\n/bin/cat > '${file("curl-input")}'\n/bin/cat '${file("status")}'`);
	await writeFile(file("secret"), secret);
	await writeFile(file("status"), "HTTP/2 204\r\n\r\n");
	const grants = async (value: unknown) => writeFile(file("actions.json"), JSON.stringify(value), { mode: 0o600 });
	const run = (original: string) => {
		const marker = "/usr/bin/perl -e '";
		const at = original.indexOf(marker) + marker.length;
		assert.ok(at >= marker.length);
		let source = original.slice(at, -1).replaceAll("'\\''", "'");
		source = source.replace("('/', '/Library', '/Library/Application Support', '/Library/Application Support/pi-1password', '/Library/Application Support/pi-1password/actions.json')", `('${dir}', '${file("actions.json")}')`);
		source = source.replace("('/opt/homebrew/bin/op', '/usr/local/bin/op', '/usr/bin/op', '/bin/op')", `('${file("op")}')`);
		source = source.replace("my @paths = ('/');", "my @paths = ();");
		source = source.replace("for my $part (grep { length } @parts) { $path .= '/' . $part; push @paths, $path }", "push @paths, $op;");
		source = source.replaceAll("$s[4] == 0", `$s[4] == ${process.getuid!()}`);
		source = source.replace("'/usr/bin/codesign'", `'${file("codesign")}'`);
		// GNU ls has no macOS ACL display option. The ACL regression runs on macOS.
		if (process.platform !== "darwin") source = source.replaceAll("'/bin/ls', '-dle'", "'/bin/ls', '-ld'");
		source = source.replace("'/usr/bin/curl'", `'${file("curl")}'`);
		const command = original.slice(0, at) + source.replaceAll("'", "'\\''") + "'";
		return spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", env: { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: "injected", HTTPS_PROXY: "http://evil", CURL_CA_BUNDLE: "/evil", CURL_HOME: "/evil" } });
	};
	return { file, grants, run };
}

test("list uses the bridge arguments, filters metadata on the Mac and scrubs its environment", async (t) => {
	const f = await fixture(t);
	await writeFile(f.file("rows"), JSON.stringify([{ id: "item", title: "Title", category: "LOGIN", vault: { id: "v", name: "Vault", hidden: secret }, fields: [{ value: secret }] }]));
	const result = f.run(listScript({ operation: "items", account: "account ' $()", vault: "My vault" }));
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { result: [{ id: "item", title: "Title", category: "LOGIN", vault: { id: "v", name: "Vault" } }] });
	assert.ok(!result.stdout.includes(secret));
	assert.deepEqual((await readFile(f.file("op-args"), "utf8")).trim().split("\n"), ["item", "list", "--format=json", "--vault=My vault", "--account=account ' $()"]);
	const env = await readFile(f.file("op-env"), "utf8");
	assert.match(env, /OP_BIOMETRIC_UNLOCK_ENABLED=true/);
	assert.doesNotMatch(env, /OP_SERVICE_ACCOUNT_TOKEN|HTTPS_PROXY|CURL_CA_BUNDLE/);
	await writeFile(f.file("rows"), JSON.stringify([{ id: "v", name: "Vault", extra: secret }]));
	assert.deepEqual(JSON.parse(f.run(listScript({ operation: "vaults" })).stdout), { result: [{ id: "v", name: "Vault" }] });
	await writeFile(f.file("rows"), `invalid ${secret}`);
	const failure = f.run(listScript({ operation: "vaults" }));
	assert.equal(failure.status, 0);
	assert.equal(failure.stderr, "");
	assert.ok(!failure.stdout.includes(secret));
	assert.throws(() => listScript({ operation: "vaults", vault: "v" }));
});

test("discovery requires protected grants and rejects invalid files", async (t) => {
	const f = await fixture(t);
	assert.deepEqual(JSON.parse(f.run(actionsScript()).stdout), { actions: [] });
	await f.grants({ zebra: grant, alpha: { ...grant, header: "x-api-key", url: "https://[::1]/my%20service" } });
	assert.deepEqual(JSON.parse(f.run(actionsScript()).stdout), { actions: ["alpha", "zebra"] });
	await chmod(f.file("."), 0o777);
	assert.equal(JSON.parse(f.run(actionsScript()).stdout).error, "access");
	await chmod(f.file("."), 0o700);
	await chmod(f.file("actions.json"), 0o666);
	assert.equal(JSON.parse(f.run(actionsScript()).stdout).error, "access");
	await chmod(f.file("actions.json"), 0o600);
	if (process.platform === "darwin") {
		const acl = spawnSync("/bin/chmod", ["+a", "everyone allow write", f.file("actions.json")]);
		assert.equal(acl.status, 0);
		assert.equal(JSON.parse(f.run(actionsScript()).stdout).error, "access");
		assert.equal(spawnSync("/bin/chmod", ["-N", f.file("actions.json")]).status, 0);
	}
	await f.grants(null);
	assert.deepEqual(JSON.parse(f.run(actionsScript()).stdout), { error: "json" });
	for (const url of ["https://example.com/a/../other", "https://example.com@evil.example/", "https://127.1/", "https://0x7f000001/"]) {
		await f.grants({ a: { ...grant, url } });
		assert.deepEqual(JSON.parse(f.run(actionsScript()).stdout), { error: "url" });
	}
	await f.grants({ a: { ...grant, header: "cookie" } });
	assert.deepEqual(JSON.parse(f.run(actionsScript()).stdout), { error: "header" });
	await writeFile(f.file("actions.json"), `{ "${secret}`);
	assert.deepEqual(JSON.parse(f.run(actionsScript()).stdout), { error: "json" });
	const { header: _header, ...partial } = grant;
	await f.grants({ verify: { ...partial, hedder: secret } });
	assert.deepEqual(JSON.parse(f.run(actionsScript("verify")).stdout), { error: "header" });
	await assert.rejects(readFile(f.file("curl-input")), { code: "ENOENT" });
	await rm(f.file("actions.json"));
	await symlink(f.file("secret"), f.file("actions.json"));
	assert.equal(JSON.parse(f.run(actionsScript()).stdout).error, "access");
	assert.throws(() => actionsScript("bad;command"));
});

test("actions pass credentials only through curl stdin and report success only for 2xx", async (t) => {
	const f = await fixture(t);
	await f.grants({ verify: grant });
	const result = f.run(actionsScript("verify"));
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { completed: true });
	assert.equal(await readFile(f.file("curl-input"), "utf8"), 'header = "Authorization: Bearer fixture-secret\\"\\\\value"\n');
	for (const name of ["op-args", "op-env", "curl-args", "curl-env"]) assert.ok(!(await readFile(f.file(name), "utf8")).includes(secret));
	const args = await readFile(f.file("curl-args"), "utf8");
	assert.match(args, /^-q\n--config\n-\n/);
	assert.match(args, /--noproxy\n\*\n/);
	assert.match(args, /--url\nhttps:\/\/example\.com\/api\?mode=check\n/);
	assert.doesNotMatch(await readFile(f.file("curl-env"), "utf8"), /HTTPS_PROXY|CURL_CA_BUNDLE|CURL_HOME|OP_SERVICE_ACCOUNT_TOKEN/);
	await writeFile(f.file("status"), "HTTP/2 302\r\n\r\n");
	const failure = f.run(actionsScript("verify"));
	assert.equal(failure.status, 0);
	assert.deepEqual(JSON.parse(failure.stdout), { error: "The 1Password operation failed." });
	assert.equal(failure.stderr, "");
	assert.ok(!failure.stdout.includes(secret));
	assert.equal(JSON.parse(f.run(actionsScript("missing")).stdout).error, "The 1Password operation failed.");
	await writeFile(f.file("status"), "HTTP/2 204\r\n\r\n");
	await f.grants({ verify: { ...grant, header: "x-api-key" } });
	assert.equal(f.run(actionsScript("verify")).status, 0);
	assert.match(await readFile(f.file("curl-input"), "utf8"), /^header = "X-API-Key: /);
	await chmod(f.file("op"), 0o777);
	assert.equal(JSON.parse(f.run(actionsScript("verify")).stdout).error, "The 1Password operation failed.");
	await chmod(f.file("op"), 0o700);
	await writeFile(f.file("reject-signature"), "");
	assert.equal(JSON.parse(f.run(actionsScript("verify")).stdout).error, "The 1Password operation failed.");
});
