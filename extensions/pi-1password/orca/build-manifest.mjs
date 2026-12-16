import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const manifest = {
	manifestVersion: 2,
	id: "op-approval",
	name: "1Password approval",
	version: "0.10.0",
	description: "Approve 1Password lists and named actions with Touch ID on the Mac you use, for every Orca agent.",
	engines: { orca: ">=1.4.305" },
	execution: "trusted-worker",
	pluginApi: 1,
	main: "orca/worker.ts",
	contributes: {
		panels: [{ id: "op-approval", title: "1Password approval", icon: "blocks", entry: "orca/panel/index.html" }],
		statusBarItems: [{ id: "link", text: "1Password", icon: "link", tooltip: "1Password approval: the link of this Mac to the hub" }],
	},
	capabilities: [{ kind: "storage:own" }],
};

export function render() {
	const relay = readFileSync(new URL("mcp.mjs", import.meta.url), "utf8").split("\n").map((line) => line.trim()).filter(Boolean).join(" ");
	const mcpServers = [{ name: "op-approval", command: "node", args: ["--input-type=module", "-e", relay] }];
	return `${JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, mcpServers } }, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(new URL("../orca-plugin.json", import.meta.url), render());
