import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, fuzzyFilter, type AutocompleteItem } from "@earendil-works/pi-tui";

const PROMPT = "When the user writes `/skill:name (skill: path)` or `/prompt:name (prompt: path)`, read the chosen file before acting and follow its instructions. Read it again if its instructions are no longer in context.";
const INLINE_QUERY = /(?:^|[\s([{<"'`])(\/(?:(skill|prompt):)?([\p{L}\p{N}_.-]*))$/u;

function inlineQuery(line: string, lineNumber: number, column: number) {
	const beforeCursor = line.slice(0, column);
	if (lineNumber === 0 && beforeCursor.trimStart().startsWith("/")) return null;
	return INLINE_QUERY.exec(beforeCursor);
}

export default function skillMentions(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		const inlineItems = new WeakSet<AutocompleteItem>();
		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: current.triggerCharacters,
			async getSuggestions(lines, line, column, options) {
				const match = inlineQuery(lines[line] ?? "", line, column);
				if (!match || (options.force && !match[2])) {
					return current.getSuggestions(lines, line, column, options);
				}

				const [, prefix, kind, query] = match;
				const items = pi.getCommands().flatMap(({ name, source, description }) => {
					if ((source !== "skill" && source !== "prompt") || (kind && source !== kind)) return [];
					const label = source === "skill" ? name.slice("skill:".length) : name;
					const value = source === "skill" ? `/${name}` : `/prompt:${name}`;
					return [{ value, label, description: description ? `${source} · ${description}` : source }];
				});
				const hits = fuzzyFilter(items, query, (item) => item.label);
				for (const item of hits) inlineItems.add(item);
				return hits.length ? { prefix, items: hits } : null;
			},
			applyCompletion(lines, line, column, item, prefix) {
				if (!inlineItems.has(item)) return current.applyCompletion(lines, line, column, item, prefix);
				const currentLine = lines[line] ?? "";
				const suffix = currentLine.slice(column);
				const separator = /^[\s)\]}>"'`.,!?;]/u.test(suffix) ? "" : " ";
				const before = currentLine.slice(0, column - prefix.length) + item.value + separator;
				const next = [...lines];
				next[line] = before + suffix;
				return { lines: next, cursorLine: line, cursorCol: before.length };
			},
			shouldTriggerFileCompletion: (lines, line, column) =>
				current.shouldTriggerFileCompletion?.(lines, line, column) ?? true,
		}));

		const previousFactory = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = previousFactory?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
			// Pi reserves `/` in its public trigger API. Reuse the native menu on this editor instance.
			const trigger: unknown = Reflect.get(editor, "tryTriggerAutocomplete");
			if (!("getCursor" in editor) || typeof editor.getCursor !== "function" ||
				!("getLines" in editor) || typeof editor.getLines !== "function" ||
				!("isShowingAutocomplete" in editor) || typeof editor.isShowingAutocomplete !== "function" ||
				typeof trigger !== "function") return editor;
			const nativeEditor = editor as CustomEditor;
			const handleInput = nativeEditor.handleInput.bind(nativeEditor);
			nativeEditor.handleInput = (data) => {
				const key = decodeKittyPrintable(data) ?? data;
				if (!/^[\/\p{L}\p{N}_.:-]$/u.test(key)) return handleInput(data);
				const before = nativeEditor.getCursor();
				handleInput(data);
				const { line, col } = nativeEditor.getCursor();
				if (line !== before.line || col !== before.col + key.length || nativeEditor.isShowingAutocomplete()) return;
				const text = nativeEditor.getLines()[line] ?? "";
				if (text.slice(before.col, col) === key && inlineQuery(text, line, col)) trigger.call(nativeEditor);
			};
			return nativeEditor;
		});
	});

	pi.on("before_agent_start", (event) => {
		event.systemPromptOptions.sections.skill_mentions = PROMPT;
	});

	pi.on("context", (event) => {
		const paths = new Map<string, string>();
		for (const { name, source, sourceInfo } of pi.getCommands()) {
			if (source === "skill") paths.set(name, sourceInfo.path);
			if (source === "prompt") paths.set(`prompt:${name}`, sourceInfo.path);
		}
		if (!paths.size) return;

		// Prefer the longer name when two resources share a prefix.
		const names = [...paths.keys()].sort((a, b) => b.length - a.length)
			.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
		const mentions = new RegExp(`(^|[\\s([{<"'\x60])\\/(${names.join("|")})(?=$|[\\s)\\]}>"'\x60!,?;]|\\.(?=\\s|$))`, "gu");
		const annotate = (text: string) => text.replace(mentions, (_match, lead: string, name: string) => {
			const kind = name.slice(0, name.indexOf(":"));
			return `${lead}/${name} (${kind}: ${paths.get(name)})`;
		});
		for (const message of event.messages) {
			if (message.role !== "user") continue;
			if (typeof message.content === "string") message.content = annotate(message.content);
			else for (const block of message.content) if (block.type === "text") block.text = annotate(block.text);
		}
		return { messages: event.messages };
	});
}
