import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { IdOnlySchema } from "../dist/schema.js";
import { createWorkspaceCleanupRunner, readWorkspaceStatus, type WorkspaceRunner } from "../dist/workspace.js";
import type { WorkspaceState } from "../dist/workspace-schema.js";

export function registerWorkspaceExtension(pi: ExtensionAPI, runner?: Pick<WorkspaceRunner, "status" | "action">) {
	const parameters = Type.Object({ ...IdOnlySchema.properties, action: Type.Union([Type.Literal("status"), Type.Literal("cleanup")]) }, { additionalProperties: false });
	const result = (state: WorkspaceState) => {
		// Keep identities complete. Check output stays in the private state, not in a large inline dump.
		const evidence = (value: WorkspaceState["final"]) => value && { ...value, results: value.results.map(({ stdout: _stdout, stderr: _stderr, ...item }) => item) };
		const details = { ...state, preliminary: evidence(state.preliminary), final: evidence(state.final) };
		return { content: [{ type: "text" as const, text: `Workspace ${state.request.id}: ${state.status}. ${state.failure ?? ""}\n${JSON.stringify(details)}` }], details };
	};
	pi.registerTool({
		name: "subagent_workspace", label: "Saved workspace", exposure: "model-only",
		description: "Inspect a saved multi-repository request or explicitly clean up its promoted resources.", parameters,
		async execute(_id, params, signal, _update, ctx) {
			if (!Check(parameters, params)) throw new Error("Saved workspaces support only status and cleanup.");
			if (params.action === "status") return result(await (runner ? runner.status(ctx.cwd, params.id) : readWorkspaceStatus(ctx.cwd, params.id)));
			return result(await (runner ?? createWorkspaceCleanupRunner()).action(params, ctx.cwd, signal));
		},
	});
}
