import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BeforeAgentStartEvent, ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, KeybindingsManager, TUI_KEYBINDINGS, type AutocompleteProvider, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import skillMentions from "../extensions/skill-mentions.ts";

type Command = ReturnType<ExtensionAPI["getCommands"]>[number];

function command(name: string, source: Command["source"], path: string): Command {
	return { name, source, sourceInfo: { path, source: "test", scope: "temporary", origin: "top-level" } };
}

function load(commands: Command[]) {
	const handlers = new Map<string, (...args: never[]) => unknown>();
	skillMentions({
		getCommands: () => commands,
		on: (event: string, handler: (...args: never[]) => unknown) => { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	return (event: string, ...args: unknown[]) => handlers.get(event)!(...args as never[]);
}

function startEditor(emit: ReturnType<typeof load>) {
	let editorFactory: Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0];
	let provider: AutocompleteProvider = new CombinedAutocompleteProvider([{ name: "model" }], process.cwd(), null);
	const ui: Partial<ExtensionContext["ui"]> = {
		getEditorComponent: () => editorFactory,
		setEditorComponent: (factory) => { editorFactory = factory; },
		addAutocompleteProvider: (wrap) => { provider = wrap(provider); },
	};
	emit("session_start", { type: "session_start" }, { mode: "tui", ui });
	const color = (text: string) => text;
	const theme: EditorTheme = {
		borderColor: color,
		selectList: { selectedPrefix: color, selectedText: color, description: color, scrollInfo: color, noMatch: color },
	};
	const keybindings = new KeybindingsManager(TUI_KEYBINDINGS) as Parameters<NonNullable<typeof editorFactory>>[2];
	const tui = { requestRender() {}, terminal: { rows: 24 } } as TUI;
	const editor = editorFactory!(tui, theme, keybindings);
	editor.setAutocompleteProvider!(provider);
	return editor;
}

test("slash picks an inline Skill or Prompt Template and keeps leading command completion", async () => {
	const editor = startEditor(load([
		command("skill:alpha", "skill", "/skills/alpha/SKILL.md"),
		command("review", "prompt", "/prompts/review.md"),
	]));
	const submissions: string[] = [];
	editor.onSubmit = (text) => submissions.push(text);
	editor.setText("Use ");
	editor.handleInput("/");
	await setImmediate();
	assert.match(editor.render(80).join("\n"), /alpha/);
	editor.handleInput("a");
	await setImmediate();
	editor.handleInput("\r");
	assert.equal(editor.getText(), "Use /skill:alpha ");
	assert.deepEqual(submissions, []);

	editor.setText("Use /skill:alpha\n");
	for (const key of "/re") editor.handleInput(key);
	await setImmediate();
	editor.handleInput("\r");
	assert.equal(editor.getText(), "Use /skill:alpha\n/prompt:review ");
	assert.deepEqual(submissions, []);

	editor.setText("");
	for (const key of "/mo") editor.handleInput(key);
	await setImmediate();
	editor.handleInput("\r");
	assert.deepEqual(submissions, ["/model"]);
});

test("an xterm shifted slash opens the inline mention picker", async () => {
	const editor = startEditor(load([command("skill:alpha", "skill", "/skills/alpha/SKILL.md")]));
	editor.setText("Use ");
	editor.handleInput("\x1b[27;2;47~");
	await setImmediate();
	assert.match(editor.render(80).join("\n"), /alpha/);
});

test("model requests resolve explicit references against the current registry", () => {
	const commands = [command("skill:alpha", "skill", "/skills/alpha/SKILL.md")];
	const emit = load(commands);
	commands.push(command("alpha", "prompt", "/prompts/alpha.md"));
	commands.push(command("alpha + draft", "prompt", "/prompts/alpha + draft.md"));
	const start = { systemPromptOptions: { sections: {} } };
	emit("before_agent_start", start);
	assert.match((start.systemPromptOptions.sections as BeforeAgentStartEvent["systemPromptOptions"]["sections"]).skill_mentions, /read the chosen file/);

	const userText = 'Use (/skill:alpha), then "/prompt:alpha + draft" and /prompt:alpha. Leave /alpha, /skill:unknown and /skill:alpha/file alone.';
	const expected = 'Use (/skill:alpha (skill: /skills/alpha/SKILL.md)), then "/prompt:alpha + draft (prompt: /prompts/alpha + draft.md)" and /prompt:alpha (prompt: /prompts/alpha.md). Leave /alpha, /skill:unknown and /skill:alpha/file alone.';
	const messages = [
		{ role: "user", content: userText },
		{ role: "user", content: [{ type: "text", text: userText }, { type: "image", data: "data", mimeType: "image/png" }] },
		{ role: "assistant", content: [{ type: "text", text: userText }] },
	];
	const result = emit("context", { messages: structuredClone(messages) }) as ContextEvent;
	assert.deepEqual(result.messages, [
		{ role: "user", content: expected },
		{ role: "user", content: [{ type: "text", text: expected }, { type: "image", data: "data", mimeType: "image/png" }] },
		messages[2],
	]);
});
