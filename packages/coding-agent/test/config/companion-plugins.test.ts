import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionInventory } from "@oh-my-pi/pi-coding-agent/config/companion-extension-types";
import { pluginRows } from "@oh-my-pi/pi-coding-agent/config/companion-plugins";
import { CompanionSettingsFiles } from "@oh-my-pi/pi-coding-agent/config/companion-settings-files";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import * as utils from "@oh-my-pi/pi-utils";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const PLUGIN = "@fixtures/demo";
const LOCK = "omp-plugins.lock.json";
const BUILTIN_CREDENTIAL = "credential-value-not-for-companion";

function write(file: string, data: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function writeLock(dir: string, raw: Record<string, unknown> = {}): void {
	write(path.join(dir, LOCK), {
		plugins: { [PLUGIN]: { version: "1.0.0", enabled: true, enabledFeatures: null, stateExtension: "keep" } },
		...raw,
	});
}

function install(dir: string, manifest: Record<string, unknown>, spec = "^1.0.0"): string {
	write(path.join(dir, "package.json"), { dependencies: { [PLUGIN]: spec } });
	const pkg = path.join(dir, "node_modules", PLUGIN);
	write(path.join(pkg, "package.json"), { name: PLUGIN, version: "1.0.0", omp: manifest });
	return pkg;
}

function fixture(temp: TempDir) {
	const base = fs.realpathSync(temp.path());
	const profile = path.join(base, "profile", "agent");
	const root = path.join(base, "profile", "plugins");
	const cwd = path.join(base, "work");
	const project = path.join(cwd, ".omp");
	fs.mkdirSync(profile, { recursive: true });
	fs.mkdirSync(project, { recursive: true });
	spyOn(dirs, "getPluginsDir").mockReturnValue(root);
	spyOn(dirs, "getConfigDirName").mockReturnValue(".omp");
	spyOn(utils, "getPluginsLockfile").mockReturnValue(path.join(root, LOCK));
	spyOn(utils, "getProjectPluginOverridesPath").mockReturnValue(path.join(project, "plugin-overrides.json"));
	const filesFor = (workspace: boolean): ExtensionInventory => {
		const uid = BigInt(process.getuid!());
		const gid = BigInt(process.getgid!());
		const files = new CompanionSettingsFiles(uid, gid);
		return {
			files,
			scope: {
				workspace,
				profile,
				cwd: workspace ? cwd : profile,
				uid,
				gid,
				context: "fixture",
				verify: () => {
					if (!files.unchanged()) throw new Error("Test context changed");
				},
			},
			settings: { get: () => undefined, source: () => "unavailable" },
		};
	};
	return { root, cwd, project, filesFor };
}

function row(inventory: ExtensionInventory, id = `plugin:${PLUGIN}`) {
	const rows = pluginRows(inventory);
	const found = rows.find(row => row.entry.id === id);
	if (!found)
		throw new Error(`Missing test row: ${id}; found: ${rows.map(({ entry }) => entry.description).join("; ")}`);
	return found;
}

function field(inventory: ExtensionInventory, key: string, project = false) {
	return row(inventory, `plugin:${project ? "project:" : ""}${PLUGIN}:setting:${key}`);
}

afterEach(() => vi.restoreAllMocks());

describe("companion plugin inventory", () => {
	test("accepts only the current explicit action and preserves manager state and private values", async () => {
		using temp = TempDir.createSync("omp-companion-plugin-");
		const { root, filesFor } = fixture(temp);
		const pkg = install(root, { extensions: ["main.ts"] });
		fs.writeFileSync(path.join(pkg, "main.ts"), 'throw new Error("Never activate this fixture");');
		const lock = path.join(root, LOCK);
		writeLock(root, { settings: { [PLUGIN]: { token: BUILTIN_CREDENTIAL } }, future: { untouched: true } });
		const first = row(filesFor(false));
		expect(first.entry.description).toContain("Declared entry files found");
		expect(first.entry.description).toContain("Full host access");
		expect(first.entry).toMatchObject({ kind: "action", options: ["Disable plugin"] });
		expect(first.entry).not.toHaveProperty("value");
		expect(await first.apply!(undefined)).toBe("invalid");
		expect(await first.apply!("Enable plugin")).toBe("invalid");
		expect(await first.apply!("Disable plugin")).toBeUndefined();
		const saved = JSON.parse(fs.readFileSync(lock, "utf8"));
		expect(saved).toMatchObject({
			plugins: { [PLUGIN]: { enabled: false, stateExtension: "keep", enabledFeatures: null } },
			settings: { [PLUGIN]: { token: BUILTIN_CREDENTIAL } },
			future: { untouched: true },
		});
		expect(fs.statSync(lock).mode & 0o777).toBe(0o600);
		const next = row(filesFor(false));
		expect(next.entry).toMatchObject({ kind: "action", options: ["Enable plugin"] });
		expect(await next.apply!("Enable plugin")).toBeUndefined();
		expect(JSON.parse(fs.readFileSync(lock, "utf8")).plugins[PLUGIN].enabled).toBe(true);
	});

	test("projects native values and refuses unsupported schemas or existing private values", async () => {
		using temp = TempDir.createSync("omp-companion-plugin-schema-");
		const { root, filesFor } = fixture(temp);
		install(root, {
			description: "unreviewed-package-description",
			settings: {
				active: { type: "boolean", default: true },
				count: { type: "number", default: 2, min: 1, max: 10 },
				mode: { type: "enum", values: ["basic", "advanced"], default: "basic" },
				secretFlag: { type: "boolean", secret: true, default: true },
				environment: { type: "number", env: "HIDDEN_ENV_VARIABLE", default: 777 },
				text: { type: "string", default: BUILTIN_CREDENTIAL },
				unsafeChoice: { type: "enum", values: ["standard", "https://example.invalid/private"] },
				legacyNumber: { type: "number" },
				constructor: { type: "boolean" },
				"broken.key": { type: "boolean" },
			},
		});
		writeLock(root, {
			settings: { [PLUGIN]: { active: false, legacyNumber: BUILTIN_CREDENTIAL, mode: "advanced" } },
		});
		const inventory = filesFor(false);
		const entries = pluginRows(inventory).map(row => row.entry);
		const wire = JSON.stringify(entries);
		for (const hidden of [
			BUILTIN_CREDENTIAL,
			"HIDDEN_ENV_VARIABLE",
			"unreviewed-package-description",
			"https://",
			"broken.key",
			":constructor",
		]) {
			expect(wire).not.toContain(hidden);
		}
		expect(field(inventory, "active").entry).toMatchObject({
			kind: "boolean",
			value: false,
			saved: false,
			inherited: true,
		});
		expect(field(inventory, "mode").entry).toMatchObject({
			kind: "enum",
			value: "advanced",
			inherited: "basic",
			options: ["basic", "advanced"],
		});
		for (const key of ["secretFlag", "environment", "text", "unsafeChoice", "legacyNumber"]) {
			const item = field(inventory, key);
			expect(item.entry.kind).toBe("readonly");
			for (const privateField of ["value", "saved", "inherited", "options"])
				expect(item.entry).not.toHaveProperty(privateField);
			expect(item.apply).toBeUndefined();
		}
		const count = field(inventory, "count");
		expect(await count.apply!(11)).toBe("invalid");
		expect(await count.apply!(Number.POSITIVE_INFINITY)).toBe("invalid");
		expect(await count.apply!("5")).toBe("invalid");
		expect(await count.apply!(5)).toBeUndefined();
		expect(field(filesFor(false), "count").entry).toMatchObject({
			source: "global",
			value: 5,
			saved: 5,
			inherited: 2,
		});
	});

	test("uses the active workspace schema, global fallback, and deletes only the project override on reset", async () => {
		using temp = TempDir.createSync("omp-companion-plugin-workspace-");
		const { root, project, filesFor } = fixture(temp);
		const projectRoot = path.join(project, "plugins");
		install(root, { settings: { power: { type: "number", min: 0, max: 10 } } });
		install(projectRoot, { settings: { power: { type: "number", default: 1 } } });
		writeLock(root, { settings: { [PLUGIN]: { power: 3 } } });
		writeLock(projectRoot, { settings: { [PLUGIN]: { power: 999 } } });
		const overrides = path.join(project, "plugin-overrides.json");
		write(overrides, {
			disabled: ["other-plugin"],
			settings: { [PLUGIN]: { power: 0, private: BUILTIN_CREDENTIAL } },
			future: 42,
		});
		expect(row(filesFor(true)).entry).toMatchObject({
			kind: "readonly",
			reason: expect.stringContaining("takes precedence"),
		});
		const fieldEntry = field(filesFor(true), "power", true);
		expect(fieldEntry.entry).toMatchObject({ kind: "number", value: 0, saved: 0, inherited: 3, source: "project" });
		expect(await fieldEntry.apply!(undefined)).toBeUndefined();
		expect(JSON.parse(fs.readFileSync(overrides, "utf8"))).toEqual({
			disabled: ["other-plugin"],
			settings: { [PLUGIN]: { private: BUILTIN_CREDENTIAL } },
			future: 42,
		});
		expect(field(filesFor(true), "power", true).entry).toMatchObject({ value: 3, source: "global" });
		const id = `plugin:project:${PLUGIN}`;
		expect(await row(filesFor(true), id).apply!("Disable plugin in this workspace")).toBeUndefined();
		expect(JSON.parse(fs.readFileSync(overrides, "utf8")).disabled).toEqual(["other-plugin", PLUGIN]);
		expect(JSON.parse(fs.readFileSync(path.join(root, LOCK), "utf8")).plugins[PLUGIN].enabled).toBe(true);
		expect(await row(filesFor(true), id).apply!("Enable plugin in this workspace")).toBeUndefined();
		expect(JSON.parse(fs.readFileSync(overrides, "utf8")).disabled).toEqual(["other-plugin"]);
		writeLock(projectRoot, { plugins: { [PLUGIN]: { enabled: false, enabledFeatures: null, version: "1.0.0" } } });
		expect(row(filesFor(true), id).entry.reason).toContain("enabled profile copy");
		expect(field(filesFor(true), "power").entry.kind).toBe("number");
	});

	test.each([
		["secret", { type: "number", secret: true }],
		["environment-backed", { type: "number", env: "PLUGIN_PRIVATE_POWER" }],
		["incompatible bounds", { type: "number", max: 100 }],
		["missing declaration", undefined],
	] as const)(
		"does not use a workspace declaration to expose a profile value with a %s declaration",
		(_kind, schema) => {
			using temp = TempDir.createSync("omp-companion-plugin-mask-");
			const { root, project, filesFor } = fixture(temp);
			install(root, { settings: schema && { power: schema } });
			install(path.join(project, "plugins"), { settings: { power: { type: "number", default: 2 } } });
			const profileValue = 978402778;
			writeLock(root, { settings: { [PLUGIN]: { power: profileValue } } });
			for (const overrides of [{}, { settings: { [PLUGIN]: { power: 9 } } }]) {
				write(path.join(project, "plugin-overrides.json"), overrides);
				const item = field(filesFor(true), "power", true);
				expect(JSON.stringify(item.entry)).not.toContain(String(profileValue));
				expect(item.apply).toBeUndefined();
			}
		},
	);

	test("a cached ordinary plugin panel cannot discard a Companion change", async () => {
		using temp = TempDir.createSync("omp-companion-plugin-panel-");
		const { root, cwd, filesFor } = fixture(temp);
		install(root, { settings: { count: { type: "number", default: 1 } } });
		writeLock(root, { settings: { [PLUGIN]: { count: 4, token: BUILTIN_CREDENTIAL } }, future: 42 });
		const manager = new PluginManager(cwd);
		expect(await manager.getPluginSettings(PLUGIN)).toMatchObject({ count: 4 });
		expect(await row(filesFor(false)).apply!("Disable plugin")).toBeUndefined();
		await expect(manager.setPluginSetting(PLUGIN, "count", 5)).rejects.toThrow("changed");
		expect(await manager.getPluginSettings(PLUGIN)).toMatchObject({ count: 4 });
		await manager.setPluginSetting(PLUGIN, "count", 5);
		expect(JSON.parse(fs.readFileSync(path.join(root, LOCK), "utf8"))).toMatchObject({
			plugins: { [PLUGIN]: { enabled: false } },
			settings: { [PLUGIN]: { count: 5, token: BUILTIN_CREDENTIAL } },
			future: 42,
		});
	});

	test("an upgrade stops when Companion disables the plugin during its initial runtime read", async () => {
		using temp = TempDir.createSync("omp-companion-plugin-upgrade-conflict-");
		const { root, cwd, filesFor } = fixture(temp);
		spyOn(utils, "getPluginsDir").mockReturnValue(root);
		spyOn(utils, "getPluginsNodeModules").mockReturnValue(path.join(root, "node_modules"));
		spyOn(utils, "getPluginsPackageJson").mockReturnValue(path.join(root, "package.json"));
		install(root, {});
		writeLock(root);
		const lock = path.join(root, LOCK);
		const manager = new PluginManager(cwd);
		const installer = spyOn(manager, "install").mockRejectedValue(
			new Error("This fixture must not start an install"),
		);
		const actualFile = Bun.file;
		const disable = row(filesFor(false));
		let interleaved = false;
		spyOn(Bun, "file").mockImplementation((source, options) => {
			if (typeof source === "number") return actualFile(source, options);
			if (typeof source !== "string" && !(source instanceof URL)) return actualFile(source, options);
			const file = actualFile(source, options);
			if (source === lock && !interleaved) {
				const json = file.json.bind(file);
				file.json = async () => {
					const oldConfig = await json();
					interleaved = true;
					expect(await disable.apply!("Disable plugin")).toBeUndefined();
					return oldConfig;
				};
			}
			return file;
		});
		await expect(manager.upgrade(PLUGIN)).rejects.toThrow("Plugin settings changed on disk");
		expect(installer).not.toHaveBeenCalled();
		expect(JSON.parse(fs.readFileSync(lock, "utf8")).plugins[PLUGIN].enabled).toBe(false);
	});

	test("ignores stale project packages when resolving the active declaration and feature files", async () => {
		using temp = TempDir.createSync("omp-companion-plugin-precedence-");
		const { root, project, filesFor } = fixture(temp);
		install(root, {
			features: { optional: { default: true, extensions: ["missing.ts"] } },
			settings: { count: { type: "number", default: 3 } },
		});
		const projectRoot = path.join(project, "plugins");
		install(projectRoot, { settings: { count: { type: "string" } } });
		writeLock(projectRoot);
		write(path.join(projectRoot, "package.json"), { dependencies: {} });
		const overrides = path.join(project, "plugin-overrides.json");
		write(overrides, { features: { [PLUGIN]: [] } });
		expect(row(filesFor(true), `plugin:project:${PLUGIN}`).entry.description).toContain("stale runtime record");
		const count = field(filesFor(true), "count");
		expect(count.entry).toMatchObject({ kind: "number", source: "default", value: 3 });
		expect(await count.apply!(4)).toBeUndefined();
		expect(JSON.parse(fs.readFileSync(overrides, "utf8"))).toEqual({
			features: { [PLUGIN]: [] },
			settings: { [PLUGIN]: { count: 4 } },
		});
		expect(row(filesFor(false)).entry.description).toContain("entry file is missing");
	});

	test("shows unsafe installs and marketplaces as metadata without following their targets", () => {
		using temp = TempDir.createSync("omp-companion-plugin-metadata-");
		const { root, project, filesFor } = fixture(temp);
		const target = temp.join("private-source-root");
		write(path.join(target, "package.json"), {
			omp: { settings: { hiddenSetting: { type: "boolean", default: true } } },
		});
		const link = path.join(root, "node_modules", PLUGIN);
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(target, link);
		writeLock(root);
		write(path.join(root, "installed_plugins.json"), {
			version: 2,
			plugins: { "hidden@fixture": [{ enabled: false, installPath: target }], "bad/identifier@source": [{}] },
		});
		write(path.join(project, "plugins", "installed_plugins.json"), {
			version: 2,
			plugins: { "hidden@fixture": [{ enabled: false, installPath: target }, { installPath: target }] },
		});
		const inventory = filesFor(false);
		const entries = pluginRows(inventory).map(row => row.entry);
		expect(entries.find(entry => entry.id === `plugin:${PLUGIN}`)).toMatchObject({
			kind: "readonly",
			description: expect.stringContaining("Linked package"),
		});
		expect(entries.find(entry => entry.id === "plugin:marketplace:global:hidden@fixture")).toMatchObject({
			kind: "readonly",
			description: expect.stringContaining("Disabled in the registry"),
		});
		const wire = JSON.stringify(entries);
		for (const hidden of [target, "hiddenSetting", "bad/identifier"]) expect(wire).not.toContain(hidden);
		expect([...inventory.files.revisionInputs()].some(([file]) => file.startsWith(target))).toBe(false);
		expect(row(filesFor(true), "plugin:marketplace:global:hidden@fixture").entry.description).toContain(
			"workspace registry entry takes precedence",
		);
	});

	test("fails closed on unsafe or missing entries, unapproved roots, and lossy config rewrites", async () => {
		using temp = TempDir.createSync("omp-companion-plugin-invalid-");
		const { root, filesFor } = fixture(temp);
		const pkg = install(root, { tools: "missing.ts" });
		writeLock(root);
		expect(row(filesFor(false)).entry).toMatchObject({
			kind: "readonly",
			description: expect.stringContaining("entry file is missing"),
		});
		write(path.join(pkg, "package.json"), { version: "1.0.0", omp: { tools: "../../not-inside.ts" } });
		expect(row(filesFor(false)).entry).toMatchObject({
			kind: "readonly",
			description: expect.stringContaining("could not all be verified"),
		});
		write(path.join(pkg, "package.json"), { version: "1.0.0", omp: { settings: { enabled: { type: "boolean" } } } });
		fs.writeFileSync(path.join(root, LOCK), '{"unknown":9007199254740993}');
		expect(field(filesFor(false), "enabled").apply).toBeUndefined();
		expect(row(filesFor(false)).apply).toBeUndefined();
		expect(fs.readFileSync(path.join(root, LOCK), "utf8")).toContain("9007199254740993");
		const unapproved = filesFor(false);
		spyOn(dirs, "getPluginsDir").mockReturnValue(pkg);
		expect(pluginRows(unapproved).map(row => row.entry)).toMatchObject([
			{ kind: "readonly", description: expect.stringContaining("outside the approved profile") },
		]);
		expect([...unapproved.files.revisionInputs()]).toEqual([]);
	});

	test("bounds both declarations and package probes, reporting an incomplete inventory", () => {
		using temp = TempDir.createSync("omp-companion-plugin-limit-");
		const { root, filesFor } = fixture(temp);
		const settings = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field${i}`, { type: "boolean" }]));
		install(root, { settings });
		const names = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`extras-${i}`, "1.0.0"]));
		write(path.join(root, "package.json"), { dependencies: { [PLUGIN]: "1.0.0", ...names } });
		const inventory = filesFor(false);
		const rows = pluginRows(inventory);
		expect(rows.some(({ entry }) => entry.label === "Installed plugin limit")).toBe(true);
		expect(rows.some(({ entry }) => entry.label === "More settings")).toBe(true);
		expect(rows.some(({ entry }) => entry.label === "field39")).toBe(false);
		expect(rows.some(({ apply }) => apply !== undefined)).toBe(false);
		expect([...inventory.files.revisionInputs()].some(([file]) => file.endsWith("extras-63"))).toBe(false);
	});

	test("refuses to publish a stale edit after the normal manager replaced its lock file", async () => {
		using temp = TempDir.createSync("omp-companion-plugin-stale-");
		const { root, filesFor } = fixture(temp);
		install(root, { settings: { count: { type: "number", default: 1 } } });
		writeLock(root);
		const pending = field(filesFor(false), "count");
		const replacement = path.join(root, "replacement");
		write(replacement, { settings: { [PLUGIN]: { count: 4 } } });
		fs.renameSync(replacement, path.join(root, LOCK));
		expect(await pending.apply!(8)).toBe("stale");
		expect(field(filesFor(false), "count").entry).toMatchObject({ value: 4, saved: 4 });
	});
});
