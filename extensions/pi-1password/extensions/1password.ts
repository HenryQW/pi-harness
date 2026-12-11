import { hostname } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { isActionName, localApproval, metadata, parseProbe, probeOutput, probeScript, runOp } from "../src/bridge.mjs";
import { desktopCheck, NativeTerminal, validTarget } from "../src/native.ts";
import { actionsScript, listScript } from "../src/operations.ts";

// Codemode lists these tools by name in one namespace, so they add no declarations to each request.
const namespace = { name: "onepassword", aliases: ["1password"], description: "1Password vault and item metadata lists and approved actions on the selected approval Mac" };
const Vault = Type.Object({ id: Type.String(), name: Type.String() });
const Item = Type.Object({ id: Type.String(), title: Type.String(), category: Type.String(), vault: Vault });
const ListOutput = Type.Object({ piHost: Type.String(), approvalMac: Type.String(), rows: Type.Union([Type.Array(Vault), Type.Array(Item)]) });
const ActionsOutput = Type.Object({ approvalMac: Type.String(), actions: Type.Array(Type.String()) });
const json = (value: Static<typeof ListOutput> | Static<typeof ActionsOutput>) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value, details: undefined });

const profileId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const remoteProbe = `/bin/sh -c '${[desktopCheck, probeScript].join("\n").replaceAll("'", "'\\''")}'`;

const grantIssues = new Map<string, string>([
	["access", "Check file size, read access, ownership, and permissions on the file and its parent directories."],
	["json", "Use a valid JSON object with one entry per action."],
	["name", "Use a valid action name for each entry."],
	["fields", "Each entry must contain exactly account, reference, header, and url."],
	["account", "Set account to a nonempty account name."],
	["reference", "Set reference to an exact 1Password field reference."],
	["header", "Set header to bearer or x-api-key."],
	["url", "Set url to a valid HTTPS destination."],
]);

type Machine = { id: string; label: string; target: string; enabled: boolean };
type ApprovalMachine = Machine & { identity: string };
type Selection = { kind: "local"; executable: string } | { kind: "remote"; machine: ApprovalMachine };

async function listMachines(probe: typeof probeOutput): Promise<Machine[]> {
	const output = await probe("herdr", ["machine", "list", "--json"]);
	if (output === null) throw new Error("Cannot list saved Herdr machines. Check that Herdr is installed and herdr machine list works on the Pi host.");
	let profiles: unknown;
	try {
		profiles = JSON.parse(output);
	} catch {
		throw new Error("Herdr returned an invalid machine list.");
	}
	if (!Array.isArray(profiles)) throw new Error("Herdr returned an invalid machine list.");
	return profiles.map((entry: unknown) => {
		const machine = entry as Partial<Machine> | null;
		if (!machine || typeof machine.id !== "string" || !profileId.test(machine.id) ||
			typeof machine.label !== "string" || !machine.label.trim() || /[\u0000-\u001f\u007f]/u.test(machine.label) ||
			typeof machine.target !== "string" || typeof machine.enabled !== "boolean") {
			throw new Error("Herdr returned an invalid machine profile.");
		}
		return { id: machine.id, label: machine.label, target: machine.target, enabled: machine.enabled };
	});
}

async function eligibleMachines(probe: typeof probeOutput, profiles: Machine[]) {
	const available = await Promise.all(profiles.map(async (machine) => {
		if (!machine.enabled || !validTarget(machine.target)) return null;
		const output = await probe("/usr/bin/ssh", [
			"-nTax", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ClearAllForwardings=yes",
			"-o", "PermitLocalCommand=no", "-o", "ControlPath=none", "-o", "ForkAfterAuthentication=no",
			"-o", "UpdateHostKeys=no", "-o", "ConnectTimeout=4", "--", machine.target, remoteProbe,
		]);
		const approval = output && parseProbe(output);
		return approval ? { ...machine, identity: approval.identity } : null;
	}));
	return available.filter((machine) => machine !== null);
}

export default function onePassword(pi: ExtensionAPI, probe = probeOutput, terminal = new NativeTerminal()) {
	let selected: Selection | undefined;
	const origin = hostname();
	pi.on("session_shutdown", () => { selected = undefined; terminal.close(); });

	function select(selection: Selection) {
		terminal.close();
		selected = selection;
	}

	async function verifyProfile(selection: Extract<Selection, { kind: "remote" }>) {
		const { id, target } = selection.machine;
		const profiles = await listMachines(probe);
		if (!profiles.some(profile => profile.id === id && profile.enabled && profile.target === target)) {
			throw new Error("The selected approval route changed. Select it again with /1password.");
		}
	}

	async function requestRemote(selection: Extract<Selection, { kind: "remote" }>, script: string, field: "result" | "actions" | "completed", signal?: AbortSignal) {
		await verifyProfile(selection);
		if (selected !== selection) throw new Error("The selected approval Mac changed during the request.");
		signal?.throwIfAborted();
		const { target, identity } = selection.machine;
		const output = await terminal.run(target, identity, script, signal);
		let response;
		try {
			response = JSON.parse(output);
		} catch {
			throw new Error("The approval Mac returned an invalid response.");
		}
		if (response?.error) {
			const issue = field !== "result" && grantIssues.get(response.error);
			if (issue) throw new Error(`Fix actions.json on the selected Mac. ${issue}`);
			throw new Error("The 1Password operation failed on the selected Mac.");
		}
		if (!response || !Object.hasOwn(response, field) || Object.keys(response).length !== 1) {
			throw new Error("The approval Mac returned an invalid response.");
		}
		return response[field] as unknown;
	}

	pi.registerCommand("1password", {
		description: "Select or check a 1Password approval Mac",
		getArgumentCompletions(prefix) {
			const typed = prefix.trimStart();
			const indent = prefix.slice(0, prefix.length - typed.length);
			const options = [
				{ label: "status", value: "status", description: "Check the current approval route" },
				{ label: "select", value: "select ", description: "Open the picker or enter a Herdr machine label" },
			];
			if (process.platform === "darwin") {
				options.push({ label: "local", value: "local", description: "Use this Mac for vault and item lists" });
			}
			return options.filter(({ label }) => label.startsWith(typed))
				.map((option) => ({ ...option, value: indent + option.value }));
		},
		async handler(args, ctx) {
			const command = args.trim();
			const explicit = /^select\s+(.+)$/.exec(command);
			const requested = command === "select" ? "" : explicit?.[1] ?? command;
			const notify = (heading: string, lines: string[] = [], level: "info" | "error" = "info") => {
				const status = [`1Password | ${heading}`, `  Pi host: ${origin}`, ...lines].join("\n");
				if (ctx.hasUI) ctx.ui.notify(status, level);
				else process.stderr.write(`${status}\n`);
			};
			if (command === "status") {
				const selection = selected;
				if (selection?.kind === "remote") {
					await verifyProfile(selection);
					const [current] = await eligibleMachines(probe, [selection.machine]);
					if (current?.identity !== selection.machine.identity) throw new Error("The selected Mac is unavailable or changed. Select it again with /1password.");
					notify("Remote approval", [`  Approval Mac: ${current.label}`, `  Terminal: ${terminal.busy ? "Busy" : "Idle"}`, "  1Password approval: Unknown"]);
				} else {
					const local = await localApproval(probe);
					if (local && (!selection || local.executable === selection.executable)) {
						notify(selection ? "Local approval" : "Local approval (default)", ["  Signed op: Available", "  1Password approval: Unknown"]);
					} else if (selection) {
						notify("Local approval check failed", ["", "Run /1password local again to verify the signed op command."], "error");
					} else {
						notify("No approval Mac selected", ["", "Select one with /1password."]);
					}
				}
				return;
			}
			const selectLocal = command === "local";
			const local = (!requested || selectLocal) ? await localApproval(probe) : null;
			if (selectLocal) {
				if (!local) throw new Error("Local approval requires macOS and the native op command.");
				select({ kind: "local", executable: local.executable });
				notify("Local approval selected");
				return;
			}
			let profiles: Machine[];
			try {
				profiles = await listMachines(probe);
			} catch (error) {
				if (requested || !local) throw error;
				profiles = [];
				notify(error instanceof Error ? error.message : "Herdr machine discovery failed.");
			}
			const exact = profiles.find(({ id }) => id === requested);
			const matches = exact ? [exact] : requested ? profiles.filter(({ label }) => label === requested) : profiles;
			if (requested && matches.length > 1) throw new Error("Several Herdr machines use this label. Select the profile ID from /1password.");
			const machines = await eligibleMachines(probe, matches);
			const options = new Map<string, ApprovalMachine | "local">();
			if (local) options.set("local", "local");
			for (const machine of machines) {
				options.set(`${machine.label} (${machine.id})`, machine);
			}
			let choice: ApprovalMachine | "local" | undefined;
			if (requested) {
				if (!machines.length) throw new Error("This Herdr machine is unavailable for approval. Check its desktop login and signed op installation.");
				choice = machines[0];
			} else if (!options.size || !ctx.hasUI) {
				notify(options.size ? `Approval choices: ${Array.from(options.keys()).join(", ")}.` : "No eligible Macs with op found.");
				return;
			} else {
				const defaultChoice = local ? "local" : "none";
				const current = selected?.kind === "local" ? "local" : selected?.machine.label ?? defaultChoice;
				const title = `1Password approval Mac (current: ${current})`;
				const answer = await ctx.ui.select(title, Array.from(options.keys()));
				if (answer === undefined) return;
				choice = options.get(answer);
			}
			if (!choice) return;
			if (choice === "local") {
				if (!local) throw new Error("Local approval requires macOS and the native op command.");
				select({ kind: "local", executable: local.executable });
				notify("Local approval selected");
				return;
			}
			select({ kind: "remote", machine: choice });
			notify("Approval Mac selected", [`  Approval Mac: ${choice.label}`]);
		},
	});

	pi.registerTool({
		name: "onepassword_list",
		label: "1Password list",
		exposure: "codemode",
		namespace,
		outputSchema: ListOutput,
		description: "List 1Password vault or item metadata on the selected approval Mac, or on the Pi host by default when signed op is available on macOS. Use the op skill for account selection and secret handling.",
		parameters: Type.Object({
			operation: Type.Union([Type.Literal("vaults"), Type.Literal("items")]),
			account: Type.Optional(Type.String()),
			vault: Type.Optional(Type.String()),
		}, { additionalProperties: false }),
		async execute(_id, input, signal) {
			if (input?.operation !== "items" && input?.operation !== "vaults") throw new Error("Select vaults or items.");
			const local = selected ? null : await localApproval(probe);
			const selection: Selection | null = selected ?? (local && { kind: "local", executable: local.executable });
			if (!selection) throw new Error("Select an approval Mac with /1password.");
			const rows = selection.kind === "local"
				? await runOp(selection.executable, input, signal)
				: metadata(input.operation, await requestRemote(selection, listScript(input), "result", signal));
			const name = selection.kind === "local" ? "local" : selection.machine.label;
			return json({ piHost: origin, approvalMac: name, rows: rows as Static<typeof ListOutput>["rows"] });
		},
	});

	pi.registerTool({
		name: "onepassword_actions",
		label: "1Password action names",
		exposure: "codemode",
		namespace,
		outputSchema: ActionsOutput,
		description: "List configured action names on the selected remote approval Mac. Use when the user wants to see available actions. This does not request 1Password approval or run an action.",
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute(_id, input, signal) {
			if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) {
				throw new Error("Action discovery takes no parameters.");
			}
			const selection = selected;
			if (selection?.kind !== "remote") throw new Error("Select a remote approval Mac with /1password.");
			const actions = await requestRemote(selection, actionsScript(), "actions", signal);
			if (!Array.isArray(actions) || !actions.every(isActionName)) throw new Error("The approval Mac returned invalid action names.");
			return json({ approvalMac: selection.machine.label, actions });
		},
	});

	pi.registerTool({
		name: "onepassword_action",
		label: "1Password action",
		exposure: "codemode",
		namespace,
		description: "Run a user-requested named action on the selected remote approval Mac. The Mac sets the credential and HTTPS destination. Returns completion status only.",
		parameters: Type.Object({ action: Type.String() }, { additionalProperties: false }),
		async execute(_id, input, signal) {
			if (!input || Object.keys(input).length !== 1 || !isActionName(input.action)) {
				throw new Error("Send only an approved 1Password action name.");
			}
			const selection = selected;
			if (selection?.kind !== "remote") throw new Error("Select a remote approval Mac with /1password.");
			if (await requestRemote(selection, actionsScript(input.action), "completed", signal) !== true) throw new Error("The approved action did not complete.");
			return { content: [{ type: "text", text: "The approved 1Password action completed." }], details: undefined };
		},
	});
}
