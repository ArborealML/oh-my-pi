import { nativeRendering } from "@oh-my-pi/pi-tui";
import { terminalCapabilities } from "@oh-my-pi/pi-tui/driver/session";
import { cfgAdvisorEnabled } from "../advisor/settings";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgComposerPredictions, cfgDisplayUsageEnabled, cfgDisplayUsageItems, cfgTuiVimMode } from "../modes/settings";
import { USAGE_ITEMS } from "../modes/view-model/overlays/usage-row";
import { cfgPlanAutosave, cfgPlanEnabled } from "../plan-mode/settings";
import { cfgDefaultThinkingLevel, cfgRetryUsageAwareFallback, resetWindowSettings } from "../session/settings";
import { orderedSettings } from "./all-settings";
import { all, type AnySetting, lookup } from "./registry";
import type { SettingTab } from "./settings-defs";
import { bundledExtensions } from "../extensibility/extensions/bundled";
import { bundledRows } from "./companion-bundles";
import { moduleRows } from "./companion-modules";
import { pluginRows } from "./companion-plugins";
import type { ExtensionInventory, ExtensionRow } from "./companion-extension-types";

export type CompanionSettingValue = boolean | number | string;

type CatalogLayer = "effective" | "saved" | "inherited";

/** Values resolved for the requested scope. Inherited is the effective value after resetting the target YAML field. */
export interface CompanionSettingsSnapshot {
	get(id: string, layer: CatalogLayer): unknown;
	source(id: string): string;
	/** A fixed public explanation when the target field cannot be edited safely. */
	editReason?(id: string): string | undefined;
}

type ScalarKind = "boolean" | "number" | "enum";

type SettingSource = "default" | "global" | "project" | "overlay" | "env" | "runtime" | "unavailable";

export interface CompanionSettingEntry {
	id: string;
	group: string;
	label: string;
	description: string;
	kind: ScalarKind | "action" | "readonly";
	value?: CompanionSettingValue;
	saved?: CompanionSettingValue;
	inherited?: CompanionSettingValue;
	source: SettingSource;
	options?: readonly string[];
	reason?: string;
}

const TAB_LABELS: Record<SettingTab, string> = {
	appearance: "Appearance",
	model: "Model",
	interaction: "Interaction",
	context: "Context",
	memory: "Memory",
	files: "Files",
	shell: "Shell",
	tools: "Tools",
	tasks: "Tasks",
	providers: "Providers",
};

const FILE_ONLY_LABELS: Readonly<Record<string, string>> = {
	"auth.encrypt": "Credential Encryption Preference",
	extensions: "Extension Paths",
	disabledExtensions: "Disabled Extensions",
	enabledExtensions: "Enabled Extensions",
};

const FILE_ONLY_GROUPS: Readonly<Record<string, string>> = {
	auth: "Providers / Privacy",
	extensions: "Tools / Extensions",
	disabledExtensions: "Tools / Extensions",
	enabledExtensions: "Tools / Extensions",
	skills: "Interaction / Skills",
	modelRoles: "Model / Roles & Presets",
	modelPreset: "Model / Roles & Presets",
	modelPresets: "Model / Roles & Presets",
	modelTags: "Model / Roles & Presets",
};

// Terminal descriptions can render key hints through the active theme. Do not call those getters in a detached read.
const DETACHED_DESCRIPTIONS: Readonly<Record<string, string>> = {
	"auth.encrypt":
		"Preference for sealing stored credentials. This setting does not report whether the credential store is encrypted.",
	extensions: "Extension paths to load at the start of a session.",
	disabledExtensions: "Add extension IDs to the list of extensions that OMP does not load.",
	enabledExtensions: "Let OMP load these extensions even if the disabled list includes them.",
	"tui.screen": "Choose how much of the terminal screen OMP uses.",
	"tui.codexResetFireworks": "Celebrate unscheduled Codex usage resets with a fireworks overlay.",
	"tui.mouse": "Choose how the terminal mouse interacts with the conversation.",
	"tui.vimMode": "Use Vim Normal, Insert, and Visual modes to edit prompts.",
	"composer.recallClearedDrafts": "Keep cleared drafts in local history until OMP exits.",
	"composer.predictions": "Ask the active model to suggest your next message. This sends one billed request per turn.",
	"composer.predictionAlternatives": "Ask for up to four possible next messages in one request.",
	"retry.waitForUsageReset":
		"Let a retry wait for the provider's usage reset even if that wait exceeds the retry delay limit.",
};

// Only these string settings use reviewed, fixed choices. A runtime list, path, URI, or free-text value is never sent.
const FIXED_STRING_CHOICES = { "live.voice": true, "wait.idleTimeout": true, "spotlight.model": true };

// The terminal hides these controls when a project value would be written back to the global layer.
// The companion reads that layer separately and cannot edit these operator preferences at workspace scope.
const HOST_ONLY_CONDITIONS = {
	lspProjectConfigNotProject: true,
	lspLocalBinariesNotProject: true,
	lspWorkspaceDiagnosticsNotProject: true,
};

const EXTERNAL_RESOLUTION = { "auth.encrypt": true, "task.perCallModel": true };

// Do not turn a companion settings edit into a change to tool permissions or an explicit host consent decision.
const HOST_ADMINISTRATION = {
	"tools.approvalMode": true,
	"toolInterceptor.enabled": true,
	"bashInterceptor.enabled": true,
	"bash.allowCompoundCommands": true,
	"bash.gitGuard": true,
	"dev.autoqa": true,
	"dev.autoqaConsent": true,
};

const SAVED_RESET_CONSENT_IDS = new Set<string>();
for (const windows of Object.values(resetWindowSettings)) {
	for (const setting of Object.values(windows)) SAVED_RESET_CONSENT_IDS.add(setting.id);
}

interface Condition {
	allows(snapshot: CompanionSettingsSnapshot): boolean;
	reason: string;
}

function enabled(id: string, reason: string): Condition {
	return { allows: snapshot => snapshot.get(id, "effective") === true, reason };
}

// Same named prerequisites as the terminal settings panel, evaluated against the requested snapshot, not Settings.instance.
const CONDITIONS: Readonly<Record<string, Condition>> = {
	macOS: { allows: () => process.platform === "darwin", reason: "This setting requires macOS." },
	hasImageProtocol: {
		allows: () => terminalCapabilities().images !== null,
		reason: "This setting requires a terminal that supports images.",
	},
	nativeRendering: { allows: nativeRendering, reason: "This setting requires the native terminal renderer." },
	advisorEnabled: enabled(cfgAdvisorEnabled.id, "Turn on Advisor to change this setting."),
	vimModeEnabled: enabled(cfgTuiVimMode.id, "Turn on Vim Mode to change this setting."),
	composerPredictionsEnabled: enabled(
		cfgComposerPredictions.id,
		"Turn on Composer Predictions to change this setting.",
	),
	usageLinesShown: enabled(cfgDisplayUsageEnabled.id, "Turn on Usage Lines to change this setting."),
	requestUsageShown: {
		allows: snapshot => {
			if (snapshot.get(cfgDisplayUsageEnabled.id, "effective") !== true) return false;
			const items = snapshot.get(cfgDisplayUsageItems.id, "effective");
			return Array.isArray(items) && USAGE_ITEMS.some(item => item.startsWith("request.") && items.includes(item));
		},
		reason: "Turn on Usage Lines and select a request usage item to change this setting.",
	},
	hindsightActive: {
		allows: snapshot => snapshot.get(cfgMemoryBackend.id, "effective") === "hindsight",
		reason: "Select Hindsight as the memory backend to change this setting.",
	},
	mnemopiActive: {
		allows: snapshot => snapshot.get(cfgMemoryBackend.id, "effective") === "mnemopi",
		reason: "Select Mnemopi as the memory backend to change this setting.",
	},
	autolearnActive: enabled(cfgAutolearnEnabled.id, "Turn on Auto-Learn to change this setting."),
	autoThinkingActive: {
		allows: snapshot => snapshot.get(cfgDefaultThinkingLevel.id, "effective") === "auto",
		reason: "Select Auto as the default thinking level to change this setting.",
	},
	usageAwareFallbackEnabled: enabled(
		cfgRetryUsageAwareFallback.id,
		"Turn on Usage-Aware Fallback to change this setting.",
	),
	planModeEnabled: enabled(cfgPlanEnabled.id, "Turn on Plan Mode to change this setting."),
	planAutosaveEnabled: {
		allows: snapshot =>
			snapshot.get(cfgPlanEnabled.id, "effective") === true &&
			snapshot.get(cfgPlanAutosave.id, "effective") === true,
		reason: "Turn on Plan Mode and Plan Autosave to change this setting.",
	},
};

function sourceOf(source: string): SettingSource {
	switch (source) {
		case "default":
		case "global":
		case "project":
		case "overlay":
		case "env":
		case "runtime":
			return source;
		default:
			return "unavailable";
	}
}

function ownValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hiddenReason(setting: AnySetting, workspace: boolean): string | undefined {
	if (setting.isCredential) return "Credential values are private. Change them on the host.";
	if (Object.hasOwn(EXTERNAL_RESOLUTION, setting.id)) {
		return "OMP resolves this preference separately. Manage it on the host.";
	}
	const condition = setting.ui?.condition;
	if (workspace && condition && Object.hasOwn(HOST_ONLY_CONDITIONS, condition)) {
		return "This setting applies to the host, not to a workspace.";
	}
	if (setting.ui?.options === "runtime") return "OMP loads these choices at runtime. Change this setting on the host.";
	if (setting.type === "string" && !Object.hasOwn(FIXED_STRING_CHOICES, setting.id)) {
		return "Text values are not shared with the companion. Change this setting on the host.";
	}
	if (setting.type === "array" || setting.type === "record") {
		return "List and object values are not shared with the companion. Change this setting on the host.";
	}
	return undefined;
}

function optionsFor(setting: AnySetting): readonly string[] | undefined {
	if (setting.type === "enum") return setting.enumValues;
	if (setting.type !== "string") return undefined;
	const options = setting.ui?.options;
	return options === "runtime" ? undefined : options?.map(option => option.value);
}

function readonlyReason(setting: AnySetting, snapshot: CompanionSettingsSnapshot): string | undefined {
	if (SAVED_RESET_CONSENT_IDS.has(setting.id)) return "Change spending consent for saved resets on the host.";
	if (Object.hasOwn(HOST_ADMINISTRATION, setting.id)) return "Change this administrative setting on the host.";
	if (!setting.ui) return "Change this advanced setting in the host configuration.";
	return snapshot.editReason?.(setting.id);
}

function unavailableReason(setting: AnySetting, snapshot: CompanionSettingsSnapshot): string | undefined {
	const name = setting.ui?.condition;
	if (!name || Object.hasOwn(HOST_ONLY_CONDITIONS, name)) return undefined;
	const condition = ownValue(CONDITIONS, name);
	if (!condition) return "The companion cannot check this setting's requirements.";
	return condition.allows(snapshot) ? undefined : condition.reason;
}

function isSafeValue(
	setting: AnySetting,
	choices: readonly string[] | undefined,
	value: unknown,
): value is CompanionSettingValue {
	switch (typeof value) {
		case "boolean":
		case "number":
			if (!setting.accepts(value)) return false;
			break;
		case "string":
			if (!choices?.includes(value)) return false;
			break;
		default:
			return false;
	}
	try {
		setting.checkRaw(value);
		setting.definition.validate?.(value);
		return true;
	} catch {
		return false;
	}
}

function describe(setting: AnySetting): Pick<CompanionSettingEntry, "id" | "group" | "label" | "description"> {
	const { id, ui } = setting;
	if (ui) {
		const tab = TAB_LABELS[ui.tab];
		const staticDescription: unknown = Object.getOwnPropertyDescriptor(ui, "description")?.value;
		const description =
			typeof staticDescription === "string" ? staticDescription : (ownValue(DETACHED_DESCRIPTIONS, id) ?? ui.label);
		return {
			id,
			group: ui.group ? `${tab} / ${ui.group}` : tab,
			label: ui.label,
			description: ui.warning ? `${description} ${ui.warning}` : description,
		};
	}
	return {
		id,
		group: ownValue(FILE_ONLY_GROUPS, setting.segments[0]) ?? "Advanced",
		label: ownValue(FILE_ONLY_LABELS, id) ?? id,
		description: ownValue(DETACHED_DESCRIPTIONS, id) ?? "OMP configuration setting.",
	};
}

function project(
	setting: AnySetting,
	snapshot: CompanionSettingsSnapshot,
	workspace: boolean,
	blockedReason: string | undefined,
): CompanionSettingEntry {
	const metadata = describe(setting);
	const hidden = blockedReason ?? hiddenReason(setting, workspace);
	if (hidden) return { ...metadata, kind: "readonly", source: "unavailable", reason: hidden };
	const choices = optionsFor(setting);
	if (setting.type === "string" && !choices?.length) {
		return { ...metadata, kind: "readonly", source: "unavailable", reason: "No fixed choices are available." };
	}
	const saved = snapshot.get(setting.id, "saved");
	const showSaved = isSafeValue(setting, choices, saved);
	const hiddenSavedChoice = setting.type === "string" && saved !== undefined && !showSaved;
	const reason =
		readonlyReason(setting, snapshot) ??
		(hiddenSavedChoice
			? "The companion does not show the saved choice. Change this setting on the host."
			: unavailableReason(setting, snapshot));
	const kind = choices ? "enum" : setting.type === "boolean" ? "boolean" : "number";
	const entry: CompanionSettingEntry = {
		...metadata,
		kind: reason ? "readonly" : kind,
		source: sourceOf(snapshot.source(setting.id)),
	};
	if (reason) entry.reason = reason;
	if (choices) entry.options = choices;
	const value = snapshot.get(setting.id, "effective");
	const inherited = snapshot.get(setting.id, "inherited");
	if (isSafeValue(setting, choices, value)) entry.value = value;
	if (showSaved) entry.saved = saved;
	if (isSafeValue(setting, choices, inherited)) entry.inherited = inherited;
	return entry;
}

/** A damaged plugin store must not block access to unrelated OMP preferences. */
export function buildCompanionExtensionRows(inventory: ExtensionInventory): ExtensionRow[] {
	const rows: ExtensionRow[] = [];
	function add(group: string, collect: () => ExtensionRow[]): void {
		try {
			const items = collect();
			if (items.length > 512 || Buffer.byteLength(JSON.stringify(items.map(item => item.entry))) > 384 * 1024) {
				throw new Error("Extension inventory too large");
			}
			rows.push(...items);
		} catch {
			rows.push({
				entry: {
					id: `extension-inventory:${group}`,
					label: group,
					group: "Extensions",
					kind: "readonly",
					source: "unavailable",
					description: "OMP could not read this extension inventory safely.",
					reason: "Check the installation on the host.",
				},
			});
		}
	}
	if (!inventory.scope.workspace) add("Bundled", () => bundledRows(inventory, bundledExtensions));
	add("Modules", () => moduleRows(inventory));
	add("Plugins", () => pluginRows(inventory));
	return rows;
}

/** Include settings that cannot be shared or edited as searchable metadata, without loading extension code. */
export function buildCompanionSettingsEntries(
	snapshot: CompanionSettingsSnapshot,
	workspace: boolean,
	/** Fixed public explanation when only metadata is available for the entire snapshot. */
	blockedReason?: string,
): CompanionSettingEntry[] {
	const ordered = orderedSettings();
	const entries = ordered.map(setting => project(setting, snapshot, workspace, blockedReason));
	const registered = all();
	if (registered.length > ordered.length) {
		const seen = new Set(ordered);
		for (const setting of registered) {
			if (!seen.has(setting)) entries.push(project(setting, snapshot, workspace, blockedReason));
		}
	}
	return entries;
}

/** Validate a single edit against the same policy as projection, using a fresh snapshot under the write lock. */
export function validateCompanionSettingsEdit(
	snapshot: CompanionSettingsSnapshot,
	workspace: boolean,
	id: string,
	value?: unknown,
): "invalid" | "readonly" | "unavailable" | undefined {
	const setting = lookup(id);
	if (!setting) return "invalid";
	if (hiddenReason(setting, workspace) || readonlyReason(setting, snapshot)) return "readonly";
	const choices = optionsFor(setting);
	if (setting.type === "string") {
		if (!choices?.length) return "readonly";
		// An overlay can hide a custom value. Protect the target layer, not only the effective choice.
		const saved = snapshot.get(id, "saved");
		if (saved !== undefined && !isSafeValue(setting, choices, saved)) return "readonly";
	}
	if (unavailableReason(setting, snapshot)) return "unavailable";
	if (value !== undefined && !isSafeValue(setting, choices, value)) return "invalid";
	return undefined;
}
