import type { AutocompleteItem, AutocompleteProvider, SlashCommand } from "../autocomplete/autocomplete";
import type { PromptActionAutocompleteProvider } from "../autocomplete/prompt-actions";
import { MODEL_MENTION_CONTEXT_RE } from "../autocomplete/tokens";

type ModelPicker = Pick<PromptActionAutocompleteProvider, "trySyncMentionCompletion" | "applyMentionCompletion">;

function completionLines<T extends AutocompleteItem>(
	items: readonly T[],
	preview: (item: T) => string | undefined,
): string[] {
	const lines = new Set<string>();
	for (const item of items) {
		const line = preview(item);
		if (!line || /[\r\n]/u.test(line)) continue;
		lines.add(line);
		if (lines.size === 64) break;
	}
	return [...lines];
}

/** Preview slash argument insertions without editing the draft or running completion callbacks. */
export async function completeCompanionSlashArgument(
	text: string,
	signal: AbortSignal,
	commands: readonly SlashCommand[],
	modelPicker?: ModelPicker,
	fallback?: AutocompleteProvider,
): Promise<string[]> {
	if (signal.aborted) return [];
	const match = /^\/(\S+)[^\S\r\n]+([^\r\n]*)$/u.exec(text);
	if (!match || match[0] !== text) return [];
	const name = match[1]!;
	const argument = match[2]!;
	const command = commands.find(cmd => cmd.name === name || cmd.aliases?.includes(name));
	if (!command || command.allowArgs === false) return [];

	const before = `/${name} `;
	const modelArgument = command.modelArgument && !argument.startsWith("@") && !/\s/u.test(argument);
	const query = before + argument;
	// A slash model argument inserts a bare selector. For a prompt mention, query the token
	// alone so the slash-argument context does not suppress it. Neither preview retries discovery.
	const modelQuery = modelArgument ? query : MODEL_MENTION_CONTEXT_RE.exec(argument)?.[1];
	// The editor provider already calls the command's completer. Only look it up
	// directly on paths that bypass that provider (notably offline model previews).
	const direct = !fallback || command.modelArgument || modelQuery !== undefined;
	const inline = () => command.getInlineArgumentCompletions?.(argument);
	const insert = (item: AutocompleteItem) => (item.value ? before + item.value : undefined);
	if (!modelArgument && (direct || !command.getArgumentCompletions)) {
		const items = await command.getArgumentCompletions?.(argument);
		if (signal.aborted) return [];
		const matches = items?.length ? items : inline();
		if (matches?.length) return completionLines(matches, insert);
		if (command.modelArgument) return [];
	}
	if (modelQuery !== undefined) {
		if (!modelPicker) return [];
		const result = modelPicker.trySyncMentionCompletion([modelQuery], 0, modelQuery.length);
		return result
			? completionLines(result.items, item =>
					item.category === "models"
						? modelPicker.applyMentionCompletion([query], 0, query.length, item, result.prefix).lines[0]
						: undefined,
				)
			: [];
	}

	if (!fallback) return [];
	const result = await fallback.getSuggestions([query], 0, query.length, signal);
	if (signal.aborted) return [];
	if (!result) return command.getArgumentCompletions ? completionLines(inline() ?? [], insert) : [];
	if (!argument.endsWith(result.prefix)) return [];
	const unchanged = query.slice(0, query.length - result.prefix.length);
	return completionLines(result.items, item => {
		if (item.inlineAction) return undefined;
		// Apply on a scratch line to reuse the provider's insertion rules. Do not run onApplied.
		const { lines } = fallback.applyCompletion([query], 0, query.length, item, result.prefix);
		const line = lines[0];
		if (lines.length === 1 && line?.startsWith(unchanged) && line.length > unchanged.length) return line;
	});
}
