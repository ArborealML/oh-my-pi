import { expect, mock, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { AutocompleteItem, AutocompleteProvider, SlashCommand } from "../../src/autocomplete/autocomplete";
import { createModelMentionSource } from "../../src/autocomplete/model-mention";
import { PromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import { Settings } from "../../src/config/settings";
import { completeCompanionSlashArgument } from "../../src/modes/companion-completion";
import { createModelBrowserSource } from "../../src/modes/model-browser-source";
import type { InteractiveModeContext } from "../../src/modes/types";
import { buildTuiBuiltinSlashCommands } from "../../src/slash-commands/builtin-registry";
import { getTestModel } from "../helpers/model-fixtures";

function builtinCommands(settings: Settings, runInline?: (name: string, argument?: string) => void) {
	const ctx = { settings } as InteractiveModeContext;
	return [...buildTuiBuiltinSlashCommands({ ctx }, runInline)];
}

function complete(text: string, commands: readonly SlashCommand[], provider?: PromptActionAutocompleteProvider) {
	return completeCompanionSlashArgument(text, new AbortController().signal, commands, provider, provider);
}

function promptProvider(
	commands: SlashCommand[],
	settings: Settings,
	models: Model[],
	retryUnavailableDiscovery: () => undefined,
) {
	const modelHost = {
		source: createModelBrowserSource(settings),
		registry: {
			getAll: () => models,
			getAvailable: () => models,
			getError: () => undefined,
			retryUnavailableDiscovery,
		},
		scopedModels: () => [],
	};
	return new PromptActionAutocompleteProvider(
		commands,
		process.cwd(),
		[],
		undefined,
		undefined,
		createModelMentionSource(modelHost),
		undefined,
		{ mentionModels: modelHost },
	);
}

test("Companion inserts bare selectors from the model palette for empty and filtered /switch arguments", async () => {
	const settings = Settings.isolated();
	const models = [getTestModel("anthropic"), getTestModel("openai")];
	const selectors = models.map(model => `${model.provider}/${model.id}`);
	const commands = builtinCommands(settings);
	const picker = promptProvider(commands, settings, models, () => {
		throw new Error("A Companion preview must not retry discovery");
	});
	expect(new Set(await complete("/switch ", commands, picker))).toEqual(
		new Set(selectors.map(selector => `/switch ${selector} `)),
	);
	expect(await complete(`/switch ${selectors[0]!.slice(0, -1)}`, commands, picker)).toEqual([
		`/switch ${selectors[0]} `,
	]);
	expect(await complete(`/models ^${selectors[1]}`, commands, picker)).toEqual([`/models ${selectors[1]} `]);

	settings.setModelRole("smol", selectors[0]!);
	expect(await complete("/switch @smo", commands, picker)).toEqual(["/switch @smol "]);
});

test("Companion previews advisor verbs and inserts inline-only toggles without invoking them", async () => {
	const commands = builtinCommands(Settings.isolated(), () => {
		throw new Error("Preview invoked an inline command");
	});
	expect(new Set(await complete("/advisor ", commands))).toEqual(
		new Set(["/advisor on ", "/advisor off ", "/advisor status ", "/advisor dump ", "/advisor configure "]),
	);
	expect(await complete("/advisor st", commands)).toEqual(["/advisor status "]);
	expect(await complete("/fast of", commands)).toEqual(["/fast off"]);
});

test("Companion uses an extension's multiword argument rather than its label or invalid multiline rows", async () => {
	const commands: SlashCommand[] = [
		{
			name: "deploy",
			getArgumentCompletions: prefix =>
				prefix === "stage eu"
					? [
							{ label: "Europe", value: "stage eu-west" },
							{ label: "Invalid", value: "stage eu-north\n/exit" },
						]
					: null,
		},
	];
	expect(await complete("/deploy stage eu", commands)).toEqual(["/deploy stage eu-west"]);
	const provider = new PromptActionAutocompleteProvider(commands, process.cwd(), []);
	expect(await complete("/deploy stage eu", commands, provider)).toEqual(["/deploy stage eu-west"]);
});

test("Companion queries an extension once before suggesting GitHub references", async () => {
	const lookup = mock(async (_prefix: string) => null);
	const commands = [{ name: "deploy", getArgumentCompletions: lookup }];
	const provider = new PromptActionAutocompleteProvider(commands, process.cwd(), []);
	expect(await complete("/deploy fix #123", commands, provider)).toEqual([
		"/deploy fix pr://123 ",
		"/deploy fix issue://123 ",
	]);
	expect(lookup.mock.calls).toEqual([["fix #123"]]);
});

test("Companion falls back to GitHub references when the goal command has no matching subcommand", async () => {
	const commands = builtinCommands(Settings.isolated());
	const provider = new PromptActionAutocompleteProvider(commands, process.cwd(), []);
	expect(await complete("/goal set fix #123", commands, provider)).toEqual([
		"/goal set fix pr://123 ",
		"/goal set fix issue://123 ",
	]);
	expect(await complete("/goal set fix issue #123", commands, provider)).toEqual(["/goal set fix issue://123 "]);
});

test("Companion completes plan model mentions with the caret and space without retrying discovery", async () => {
	const settings = Settings.isolated();
	const commands = builtinCommands(settings);
	const model = getTestModel("anthropic", candidate => candidate.id.includes("opus"));
	const retryDiscovery = mock(() => undefined);
	const provider = promptProvider(commands, settings, [model], retryDiscovery);
	const completion = await complete("/plan ^opus", commands, provider);
	const unmatched = await complete("/plan use ^zzzznomodel", commands, provider);
	expect({ completion, unmatched, discoveryRetries: retryDiscovery.mock.calls.length }).toEqual({
		completion: [`/plan ^${model.provider}/${model.id} `],
		unmatched: [],
		discoveryRetries: 0,
	});
});

test("Companion uses provider insertion text without running its editor callback", async () => {
	const fallback: AutocompleteProvider = {
		async getSuggestions() {
			return { prefix: "re", items: [{ value: "report.html", label: "Report" }] };
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			const line = `${lines[cursorLine]!.slice(0, cursorCol - prefix.length)}"${item.value}" `;
			return {
				lines: [line],
				cursorLine,
				cursorCol: line.length,
				onApplied: () => {
					throw new Error("Preview ran an editor callback");
				},
			};
		},
	};
	expect(
		await completeCompanionSlashArgument(
			"/export --themes re",
			new AbortController().signal,
			builtinCommands(Settings.isolated()),
			undefined,
			fallback,
		),
	).toEqual(['/export --themes "report.html" ']);
});

test("Companion discards argument rows from an async provider once the request aborts", async () => {
	const controller = new AbortController();
	const pending = Promise.withResolvers<AutocompleteItem[]>();
	const commands = [{ name: "deploy", getArgumentCompletions: () => pending.promise }];
	const result = completeCompanionSlashArgument("/deploy sta", controller.signal, commands);
	controller.abort();
	pending.resolve([{ value: "stage", label: "Stage" }]);
	expect(await result).toEqual([]);
});
