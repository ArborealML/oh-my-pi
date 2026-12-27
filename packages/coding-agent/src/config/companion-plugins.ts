import * as fs from "node:fs";
import * as path from "node:path";
import {
	getBaseConfigRoot,
	getConfigDirName,
	getPluginsDir,
	getProjectAgentDir,
	normalizePathForComparison,
} from "@oh-my-pi/pi-utils/dirs";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { getProjectDiscoveryCeilings } from "../discovery/helpers";
import { isGitSpec } from "../extensibility/plugins/git-url";
import { parsePluginId } from "../extensibility/plugins/marketplace/types";
import { writeFileAtomically } from "../utils/atomic-file";
import type { CompanionSettingEntry, CompanionSettingValue } from "./companion-catalog";
import type { ExtensionInventory, ExtensionRow } from "./companion-extension-types";

const MAX_DOCUMENT = 256 * 1024;
const MAX_MANIFEST = 64 * 1024;
const MAX_PLUGINS = 32;
const MAX_FIELDS = 16;
const MAX_ENTRIES = 16;
const MAX_FEATURES = 32;
const MAX_CHOICES = 16;
const MANUAL = "Inspect or change this plugin in OMP on the host.";
const RESTART = "Restart OMP sessions to apply changes.";
const UNVERIFIED = "This installation could not be safely verified.";
const PRIVATE = "The companion does not show or edit secret, environment-backed, or free-text settings.";
const UNSUPPORTED = "This setting does not declare a supported control.";
const UNSAFE_CONFIG = "The companion cannot safely read or save this plugin configuration.";
const ENTRY_KEYS = ["extensions", "tools", "hooks", "commands"] as const;
const INDEX_FILES = ["index.ts", "index.js", "index.mjs", "index.cjs"];
const RESERVED_SETTING = /(?:secret|password|passwd|token|credential|api.?key|private.?key)/i;
const ENUM_CHOICE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const PACKAGE_NAME = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._~-]*$/;

interface Document {
	path: string;
	raw: Record<string, unknown>;
	present: boolean;
	writable: boolean;
}

interface RootConfig {
	lock: Document;
	states: Record<string, unknown>;
	settings: Record<string, unknown>;
}

interface WorkspaceConfig {
	document: Document;
	disabled: string[];
	features: Record<string, unknown>;
	settings: Record<string, unknown>;
}

interface Install {
	name: string;
	origin: string;
	version?: string;
	state?: Record<string, unknown>;
	enabled?: boolean;
	/** A missing package or stale record cannot shadow a verified copy at the other scope. */
	skipped?: boolean;
	manifest?: Record<string, unknown>;
	status: string;
	reason?: string;
}

interface Root {
	config?: RootConfig;
	installs: Map<string, Install>;
	complete: boolean;
}

function own(record: Record<string, unknown> | undefined, key: string): unknown {
	return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function safeKey(key: string): boolean {
	return !Object.hasOwn(Object.prototype, key) && key !== "prototype";
}

function mapping(raw: unknown): Record<string, unknown> {
	if (!isRecord(raw)) throw new Error("Expected an object");
	return raw;
}

function optionalMapping(raw: unknown): Record<string, unknown> {
	return raw == null ? {} : mapping(raw);
}

function document(inventory: ExtensionInventory, file: string, limit = MAX_DOCUMENT, editable = false): Document {
	const { files } = inventory;
	const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (
		stat &&
		(!stat.isFile() ||
			stat.size > limit ||
			(stat.mode & 0o002n) !== 0n ||
			((stat.mode & 0o020n) !== 0n && stat.gid !== inventory.scope.gid))
	) {
		files.exists(file);
		throw new Error("Unsafe plugin file");
	}
	const text = files.text(file);
	if (text === undefined) return { path: file, raw: {}, present: false, writable: editable };
	const raw = mapping(JSON.parse(text));
	// Refuse to rewrite JSON that stringification would change beyond whitespace (e.g. duplicate keys
	// or a private integer beyond JavaScript's precision). Normal manager output round-trips exactly.
	let writable = false;
	if (editable) {
		try {
			writable =
				JSON.stringify(raw) ===
				text.replace(/"(?:\\[\s\S]|[^"\\])*"|[\t\n\r ]+/g, token => (token.startsWith('"') ? token : ""));
		} catch {
			// Excessive nesting can be readable but cannot be rewritten losslessly.
		}
	}
	return { path: file, raw, present: true, writable };
}

function metadata(
	id: string,
	label: string,
	description: string,
	reason: string,
	source: CompanionSettingEntry["source"] = "unavailable",
	group = "Plugins",
): ExtensionRow {
	return { entry: { id, group, label, description, kind: "readonly", source, reason } };
}

function notice(rows: ExtensionRow[], code: string, label: string, description: string): void {
	rows.push(metadata(`plugin:notice:${code}`, label, description, MANUAL));
}

function safeDirectory(inventory: ExtensionInventory, dir: string): boolean {
	try {
		inventory.files.directory(dir);
		return true;
	} catch {
		return false;
	}
}

function readWorkspace(inventory: ExtensionInventory, dir: string): WorkspaceConfig | undefined {
	try {
		const file = document(inventory, path.join(dir, "plugin-overrides.json"), MAX_DOCUMENT, true);
		const disabled = own(file.raw, "disabled") ?? [];
		if (!Array.isArray(disabled) || !disabled.every(name => typeof name === "string")) return undefined;
		return {
			document: file,
			disabled,
			features: optionalMapping(own(file.raw, "features")),
			settings: optionalMapping(own(file.raw, "settings")),
		};
	} catch {
		return undefined;
	}
}

function installOrigin(spec: unknown): string {
	if (typeof spec !== "string" || spec.length > 512) return "Unclassified package source";
	if (/^(?:file|link|workspace|portal):/i.test(spec)) return "Local package";
	if (isGitSpec(spec)) return "Git package";
	if (/^(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?[\w.*^~<>=|+ -]+$/.test(spec)) return "Registry package";
	return "Unclassified package source";
}

type Loadability = "found" | "missing" | "unknown" | "none";

/** Check declared files, not extension code or transitive dependencies. Never follow manifest paths out of the package. */
function entryStatus(inventory: ExtensionInventory, dir: string, entry: unknown, kind: string): Loadability {
	if (
		typeof entry !== "string" ||
		entry.length > 256 ||
		!/^[a-zA-Z0-9_./-]+$/.test(entry) ||
		path.isAbsolute(entry) ||
		entry.split("/").includes("..")
	)
		return "unknown";
	const parts = entry.split("/").filter(part => part !== "." && part !== "");
	if (parts.length > 8) return "unknown";
	let candidate = dir;
	for (const part of parts.slice(0, -1)) {
		candidate = path.join(candidate, part);
		if (!safeDirectory(inventory, candidate)) return "unknown";
	}
	candidate = parts.length === 0 ? candidate : path.join(candidate, parts[parts.length - 1]);
	try {
		const file = (target: string) => {
			const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
			inventory.files.exists(target);
			return stat;
		};
		const stat = file(candidate);
		if (!stat) return "missing";
		if (stat.isDirectory()) {
			if (!safeDirectory(inventory, candidate)) return "unknown";
			// The extension loader can inspect nested manifests or scan child directories. Do not
			// emulate that scan here. A direct index is definitive only without a nested manifest.
			if (kind === "extensions" && inventory.files.exists(path.join(candidate, "package.json"))) return "unknown";
			for (const name of INDEX_FILES) {
				const index = file(path.join(candidate, name));
				if (index) return index.isFile() && index.uid === inventory.scope.uid ? "found" : "unknown";
			}
			return kind === "extensions" ? "unknown" : "missing";
		}
		return stat.isFile() && stat.uid === inventory.scope.uid ? "found" : "unknown";
	} catch {
		return "unknown";
	}
}

function declaredEntries(
	inventory: ExtensionInventory,
	dir: string,
	manifest: Record<string, unknown>,
	features: unknown,
): Loadability {
	if (
		features != null &&
		(!Array.isArray(features) || features.length > MAX_FEATURES || !features.every(x => typeof x === "string"))
	) {
		return "unknown";
	}
	let total = 0;
	let missing = false;
	function inspect(fields: Record<string, unknown>, feature: boolean): boolean {
		for (const kind of ENTRY_KEYS) {
			const declared = own(fields, kind);
			if (!declared) continue;
			if (feature && !Array.isArray(declared)) return false;
			const entries = Array.isArray(declared) ? declared : [declared];
			total += entries.length;
			if (total > MAX_ENTRIES) return false;
			for (const entry of entries) {
				const result = entryStatus(inventory, dir, entry, kind);
				if (result === "unknown") return false;
				if (result === "missing") missing = true;
			}
		}
		return true;
	}
	if (!inspect(manifest, false)) return "unknown";
	const definitions = own(manifest, "features");
	if (definitions != null) {
		if (!isRecord(definitions)) return "unknown";
		let count = 0;
		for (const name of Object.keys(definitions)) {
			if (++count > MAX_FEATURES) return "unknown";
			if (Array.isArray(features) && !features.includes(name)) continue;
			const feature = definitions[name];
			if (!isRecord(feature)) return "unknown";
			if ((features != null || feature.default) && !inspect(feature, true)) return "unknown";
		}
	}
	return missing ? "missing" : total === 0 ? "none" : "found";
}

function inspectInstall(
	inventory: ExtensionInventory,
	modules: string,
	name: string,
	deps: Document,
	dependencies: Record<string, unknown>,
	config: RootConfig,
	workspace: WorkspaceConfig | undefined,
): Install | undefined {
	const spec = own(dependencies, name);
	const origin = installOrigin(spec);
	const stored = own(config.states, name);
	const state = isRecord(stored) ? stored : undefined;
	const enabled = stored === undefined ? true : typeof state?.enabled === "boolean" ? state.enabled : undefined;
	const issue = (status: string, options?: { linked?: boolean; skipped?: boolean }): Install => ({
		name,
		origin: options?.linked ? "Linked package" : origin,
		status,
		reason: UNVERIFIED,
		skipped: options?.skipped,
		enabled: options?.linked ? enabled : undefined,
	});
	try {
		const dir = path.join(modules, name);
		const parent = path.dirname(dir);
		if (parent !== modules && !safeDirectory(inventory, parent)) return issue("Package scope not verified.");
		const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
		inventory.files.exists(dir);
		if (stat?.isSymbolicLink()) return issue("The link target is not inspected.", { linked: true });
		if (deps.present && !Object.hasOwn(dependencies, name)) {
			return issue("A stale runtime record is not loaded by OMP.", { skipped: true });
		}
		if (!stat) return issue("Installed package files are missing.", { skipped: true });
		if (!safeDirectory(inventory, dir)) return issue("Package directory not verified.");
		const pkg = document(inventory, path.join(dir, "package.json"), MAX_MANIFEST);
		if (!pkg.present) return issue("The package manifest is missing.", { skipped: true });
		const manifest = own(pkg.raw, "omp") || own(pkg.raw, "pi");
		if (!manifest) return undefined; // The runtime also skips ordinary non-plugin dependencies.
		if (!isRecord(manifest)) return issue("The plugin manifest is not supported.");
		const version = own(pkg.raw, "version");
		const knownVersion =
			typeof version === "string" && /^[0-9][a-zA-Z0-9.+-]{0,63}$/.test(version) ? version : undefined;
		const features = own(workspace?.features, name) ?? state?.enabledFeatures;
		const loadability = declaredEntries(inventory, dir, manifest, features);
		const status = {
			found: "Declared entry files found; code and dependencies were not loaded.",
			missing: "A declared entry file is missing.",
			unknown: "Declared entry files could not all be verified.",
			none: "No code entry files are declared for the selected features.",
		}[loadability];
		const reason =
			enabled === undefined ||
			loadability === "missing" ||
			loadability === "unknown" ||
			(origin !== "Registry package" && origin !== "Git package")
				? UNVERIFIED
				: undefined;
		return { name, origin, version: knownVersion, state, enabled, manifest, status, reason };
	} catch {
		return issue("The package manifest could not be read.");
	}
}

function inspectMarketplace(
	inventory: ExtensionInventory,
	rows: ExtensionRow[],
	root: string,
	project: boolean,
	workspaceMarketplace: Set<string>,
): void {
	const source = project ? "project" : "global";
	try {
		const registry = document(inventory, path.join(root, "installed_plugins.json"));
		if (!registry.present) return;
		if (typeof registry.raw.version !== "number") throw new Error("Invalid plugin registry");
		const plugins = mapping(registry.raw.plugins);
		let count = 0;
		for (const id of Object.keys(plugins)) {
			if (++count > MAX_PLUGINS) {
				notice(
					rows,
					`${source}:marketplace-limit`,
					"Marketplace plugin limit",
					"More marketplace records exist on the host.",
				);
				break;
			}
			if (id.length > 128 || !parsePluginId(id)) continue;
			const entries = plugins[id];
			if (!Array.isArray(entries) || entries.length === 0) continue;
			let enabled = false;
			let disabled = entries.length <= MAX_PLUGINS;
			for (let i = 0; i < Math.min(entries.length, MAX_PLUGINS); i++) {
				const entry: unknown = entries[i];
				if (!isRecord(entry) || entry.enabled !== false) {
					disabled = false;
					if (isRecord(entry) && typeof entry.installPath === "string" && entry.installPath !== "") enabled = true;
				}
			}
			if (project && enabled) workspaceMarketplace.add(id);
			const status =
				!project && workspaceMarketplace.has(id)
					? "A workspace registry entry takes precedence."
					: enabled
						? "An enabled registry entry is present."
						: disabled
							? "Disabled in the registry."
							: "Registry enablement could not be verified.";
			rows.push(
				metadata(
					`plugin:marketplace:${source}:${id}`,
					id,
					`Marketplace plugin · ${project ? "Workspace registry" : "Profile registry"}. ${status} Loadability not checked. Full host access when loaded. ${RESTART}`,
					"Marketplace changes must keep the registry and runtime links in sync. Use OMP on the host.",
					source,
				),
			);
		}
	} catch {
		notice(
			rows,
			`${source}:marketplace`,
			"Marketplace plugins",
			"The marketplace registry could not be safely read.",
		);
	}
}

function inspectRoot(
	inventory: ExtensionInventory,
	rows: ExtensionRow[],
	root: string,
	project: boolean,
	workspaceMarketplace: Set<string>,
	workspace: WorkspaceConfig | undefined,
): Root {
	const installs = new Map<string, Install>();
	const source = project ? "project" : "global";
	try {
		if (!safeDirectory(inventory, root)) throw new Error("Unsafe plugin directory");
		inspectMarketplace(inventory, rows, root, project, workspaceMarketplace);
		const lock = document(inventory, path.join(root, "omp-plugins.lock.json"), MAX_DOCUMENT, true);
		const config = { lock, states: optionalMapping(lock.raw.plugins), settings: optionalMapping(lock.raw.settings) };
		const deps = document(inventory, path.join(root, "package.json"));
		const dependencies = optionalMapping(deps.raw.dependencies);
		const modules = path.join(root, "node_modules");
		if (!safeDirectory(inventory, modules)) throw new Error("Unsafe plugin modules");
		const names = new Set<string>();
		for (const source of [dependencies, config.states]) {
			for (const name of Object.keys(source)) {
				if (names.size > MAX_PLUGINS) break;
				names.add(name);
			}
		}
		const complete = names.size <= MAX_PLUGINS;
		if (!complete)
			notice(rows, `${source}:limit`, "Installed plugin limit", "More installed packages exist on the host.");
		let count = 0;
		for (const name of names) {
			if (++count > MAX_PLUGINS) break;
			if (name.length > 128 || !PACKAGE_NAME.test(name) || !safeKey(name)) continue;
			const result = inspectInstall(inventory, modules, name, deps, dependencies, config, workspace);
			if (result) installs.set(name, result);
		}
		return { config, installs, complete };
	} catch {
		notice(
			rows,
			`${source}:root`,
			project ? "Workspace plugins" : "Profile plugins",
			"The runtime inventory could not be safely read.",
		);
		return { installs, complete: false };
	}
}

async function publish(
	inventory: ExtensionInventory,
	doc: Document,
	replacement: Record<string, unknown>,
): Promise<"invalid" | "stale" | "unavailable" | undefined> {
	const content = JSON.stringify(replacement, null, 2);
	if (Buffer.byteLength(content) > MAX_DOCUMENT) return "invalid";
	let stale = false;
	const verify = () => {
		try {
			inventory.scope.verify();
		} catch (error) {
			stale = true;
			throw error;
		}
	};
	try {
		verify();
		inventory.files.assertLockTarget(doc.path);
		await withFileLock(
			doc.path,
			async () => {
				verify();
				await writeFileAtomically(doc.path, content, 0o600, verify);
			},
			{ retries: 10, retryDelayMs: 50 },
		);
		return undefined;
	} catch {
		return stale ? "stale" : "unavailable";
	}
}

interface Control {
	kind: "boolean" | "number" | "enum";
	options?: readonly string[];
	accepts(value: unknown): value is CompanionSettingValue;
}

function control(schema: Record<string, unknown>): Control | undefined {
	switch (schema.type) {
		case "boolean":
			return { kind: "boolean", accepts: (value): value is boolean => typeof value === "boolean" };
		case "number": {
			const min = own(schema, "min");
			const max = own(schema, "max");
			if (
				(min !== undefined && (typeof min !== "number" || !Number.isFinite(min))) ||
				(max !== undefined && (typeof max !== "number" || !Number.isFinite(max))) ||
				(min !== undefined && max !== undefined && min > max)
			)
				return undefined;
			return {
				kind: "number",
				accepts: (value): value is number =>
					typeof value === "number" &&
					Number.isFinite(value) &&
					(min === undefined || value >= min) &&
					(max === undefined || value <= max),
			};
		}
		case "enum": {
			const values: unknown = schema.values;
			if (
				!Array.isArray(values) ||
				values.length === 0 ||
				values.length > MAX_CHOICES ||
				!values.every(value => typeof value === "string" && ENUM_CHOICE.test(value)) ||
				new Set(values).size !== values.length
			)
				return undefined;
			return {
				kind: "enum",
				options: values,
				accepts: (value): value is string => typeof value === "string" && values.includes(value),
			};
		}
	}
	return undefined;
}

function privateSetting(schema: Record<string, unknown>, key: string): boolean {
	return (
		(Object.hasOwn(schema, "secret") && schema.secret !== false) ||
		Object.hasOwn(schema, "env") ||
		schema.type === "string" ||
		RESERVED_SETTING.test(key)
	);
}

function settingRows(
	inventory: ExtensionInventory,
	rows: ExtensionRow[],
	id: string,
	install: Install,
	profile: Root,
	workspace: WorkspaceConfig | undefined,
	blocked: string | undefined,
): void {
	const declared = own(install.manifest, "settings");
	if (!isRecord(declared)) return;
	const { name } = install;
	const { config } = profile;
	const profileInstall = profile.installs.get(name);
	const profileFields = own(profileInstall?.manifest, "settings");
	const global = own(config?.settings, name);
	const project = own(workspace?.settings, name);
	const document = inventory.scope.workspace ? workspace?.document : config?.lock;
	const target = inventory.scope.workspace ? project : global;
	const settings = inventory.scope.workspace ? workspace?.settings : config?.settings;
	const group = `Plugins / ${name}`;
	let unsafeKeys = false;
	let count = 0;
	for (const key of Object.keys(declared)) {
		if (++count > MAX_FIELDS) {
			rows.push(
				metadata(
					`${id}:field-limit`,
					"More settings",
					"This plugin declares more settings than the companion can show.",
					MANUAL,
					"unavailable",
					group,
				),
			);
			break;
		}
		if (!IDENTIFIER.test(key) || !safeKey(key)) {
			unsafeKeys = true;
			continue;
		}
		const fieldId = `${id}:setting:${key}`;
		const description = `Uses the saved setting or the plugin's declared default. ${RESTART}`;
		const readonly = (reason: string) => rows.push(metadata(fieldId, key, description, reason, "unavailable", group));
		const schema = declared[key];
		if (!isRecord(schema)) {
			readonly(UNSUPPORTED);
			continue;
		}
		if (privateSetting(schema, key)) {
			readonly(PRIVATE);
			continue;
		}
		const field = control(schema);
		if (!field) {
			readonly(UNSUPPORTED);
			continue;
		}
		if (
			blocked ||
			!document?.writable ||
			!settings ||
			(global !== undefined && !isRecord(global)) ||
			(project !== undefined && !isRecord(project))
		) {
			readonly(blocked ?? UNSAFE_CONFIG);
			continue;
		}
		const fallback = own(schema, "default");
		const globalValue = own(isRecord(global) ? global : undefined, key);
		const projectValue = own(isRecord(project) ? project : undefined, key);
		if (globalValue !== undefined && profileInstall !== install) {
			// A workspace-controlled manifest cannot authorize disclosure of a profile value,
			// even as the fallback behind an explicit project override.
			const profileSchema = own(isRecord(profileFields) ? profileFields : undefined, key);
			const profileControl =
				profileInstall && !profileInstall.reason && isRecord(profileSchema) && !privateSetting(profileSchema, key)
					? control(profileSchema)
					: undefined;
			const profileDefault = isRecord(profileSchema) ? own(profileSchema, "default") : undefined;
			if (
				!profileControl?.accepts(globalValue) ||
				(profileDefault !== undefined && !profileControl.accepts(profileDefault))
			) {
				readonly("The profile declaration does not allow sharing this setting. Change it on the host.");
				continue;
			}
		}
		if ([fallback, globalValue, projectValue].some(value => value !== undefined && !field.accepts(value))) {
			readonly("A configured value or default does not match the supported control. Change it on the host.");
			continue;
		}
		const saved = inventory.scope.workspace ? projectValue : globalValue;
		const inherited = inventory.scope.workspace ? (globalValue ?? fallback) : fallback;
		const value = projectValue ?? globalValue ?? fallback;
		rows.push({
			entry: {
				id: fieldId,
				group,
				label: key,
				description,
				kind: field.kind,
				source: projectValue !== undefined ? "project" : globalValue !== undefined ? "global" : "default",
				...(field.options && { options: field.options }),
				...(field.accepts(saved) && { saved }),
				...(field.accepts(inherited) && { inherited }),
				...(field.accepts(value) && { value }),
			},
			async apply(next) {
				if (next !== undefined && !field.accepts(next)) return "invalid";
				if (Object.is(next, saved)) return undefined;
				const changed = { ...(isRecord(target) ? target : undefined) };
				if (next === undefined) delete changed[key];
				else changed[key] = next;
				return publish(inventory, document, { ...document.raw, settings: { ...settings, [name]: changed } });
			},
		});
	}
	if (unsafeKeys) {
		rows.push(
			metadata(
				`${id}:unsafe-fields`,
				"Unsupported settings",
				"Some setting names are not safe to show.",
				MANUAL,
				"unavailable",
				group,
			),
		);
	}
}

function installRows(
	inventory: ExtensionInventory,
	rows: ExtensionRow[],
	install: Install,
	project: boolean,
	profile: Root,
	workspace: WorkspaceConfig | undefined,
	blocked: string | undefined,
): void {
	const { name } = install;
	const id = project ? `plugin:project:${name}` : `plugin:${name}`;
	const source = project ? "project" : "global";
	const workspaceDisabled = workspace?.disabled.includes(name) === true;
	const status =
		install.enabled === undefined
			? "Enablement not verified."
			: !install.enabled
				? "Disabled for this install."
				: inventory.scope.workspace && !workspace
					? "Workspace enablement not verified."
					: workspaceDisabled
						? "Disabled in this workspace."
						: "Enabled in the runtime configuration.";
	const description = `${install.origin} · ${project ? "Workspace install" : "Profile install"}. ${status} ${install.status} Full host access when loaded. ${RESTART}`;
	const reason = blocked ?? install.reason;
	const lock = profile.config?.lock;
	const workspaceEdit = inventory.scope.workspace;
	const canToggle =
		!reason &&
		(workspaceEdit
			? workspace?.document.writable && install.enabled === true
			: lock?.writable && (install.state || install.version));
	if (!canToggle) {
		rows.push(
			metadata(
				id,
				name,
				description,
				reason ??
					(workspaceEdit && install.enabled === false
						? "Enable this installation on the host before using workspace controls."
						: UNSAFE_CONFIG),
				source,
			),
		);
	} else {
		const enable = workspaceEdit ? workspaceDisabled : !install.enabled;
		const option = `${enable ? "Enable" : "Disable"} plugin${workspaceEdit ? " in this workspace" : ""}`;
		rows.push({
			entry: { id, group: "Plugins", label: name, description, kind: "action", source, options: [option] },
			async apply(value) {
				if (value !== option) return "invalid";
				if (workspaceEdit && workspace) {
					const disabled = enable
						? workspace.disabled.filter(item => item !== name)
						: [...workspace.disabled, name];
					return publish(inventory, workspace.document, { ...workspace.document.raw, disabled });
				}
				if (!lock || !profile.config) return "unavailable";
				const state = install.state ?? { version: install.version, enabledFeatures: null };
				return publish(inventory, lock, {
					...lock.raw,
					plugins: { ...profile.config.states, [name]: { ...state, enabled: enable } },
				});
			},
		});
	}
	settingRows(inventory, rows, id, install, profile, workspace, reason);
}

/** Inventory the trusted, in-scope parts of OMP's plugin stores, without discovering or importing plugin code. */
export function pluginRows(inventory: ExtensionInventory): ExtensionRow[] {
	const { scope, files } = inventory;
	const rows: ExtensionRow[] = [];
	const root = getPluginsDir();
	const parent = path.dirname(scope.profile);
	const approvedRoot = path.basename(scope.profile) === "agent" && root === path.join(parent, "plugins");
	let workspace: WorkspaceConfig | undefined;
	let project: Root | undefined;
	const workspaceMarketplace = new Set<string>();
	if (scope.workspace) {
		const dir = getProjectAgentDir(scope.cwd);
		const projectRoot = path.join(dir, "plugins");
		try {
			// A canonical .omp at cwd, without a foreign agent layout, wins the runtime's
			// anchor search. Never walk beyond the approved workspace to find a parent root.
			if (
				getConfigDirName() === ".omp" &&
				!getProjectDiscoveryCeilings().has(normalizePathForComparison(scope.cwd)) &&
				dir !== getBaseConfigRoot() &&
				dir !== parent &&
				projectRoot !== root &&
				safeDirectory(inventory, dir) &&
				fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
				!files.exists(path.join(dir, "agent"))
			) {
				workspace = readWorkspace(inventory, dir);
				project = inspectRoot(inventory, rows, projectRoot, true, workspaceMarketplace, workspace);
			}
		} catch {
			// Without a verified anchor, project precedence is unknown and edits must stay off.
		}
		if (!workspace || !project?.complete) {
			notice(
				rows,
				"workspace",
				"Workspace plugin precedence",
				"The companion cannot verify the active workspace plugin store or overrides.",
			);
		}
	}
	const profile =
		approvedRoot && safeDirectory(inventory, parent)
			? inspectRoot(inventory, rows, root, false, workspaceMarketplace, workspace)
			: undefined;
	if (!profile) {
		notice(
			rows,
			"profile",
			"Profile plugins",
			"The runtime plugin store is outside the approved profile layout or cannot be safely read.",
		);
	}
	const global = profile ?? { installs: new Map<string, Install>(), complete: false };
	const blocked = !global.complete || (scope.workspace && (!project?.complete || !workspace)) ? UNVERIFIED : undefined;
	for (const [name, install] of global.installs) {
		const alternate = project?.installs.get(name);
		const shadowed = alternate && !alternate.skipped && alternate.enabled !== false;
		installRows(
			inventory,
			rows,
			install,
			false,
			global,
			workspace,
			blocked ?? (shadowed ? "The workspace installation takes precedence or cannot be verified." : undefined),
		);
	}
	for (const [name, install] of project?.installs ?? []) {
		const alternate = global.installs.get(name);
		installRows(
			inventory,
			rows,
			install,
			true,
			global,
			workspace,
			blocked ??
				(install.enabled === false && alternate?.enabled === true
					? "The enabled profile copy takes precedence."
					: undefined),
		);
	}
	return rows;
}
