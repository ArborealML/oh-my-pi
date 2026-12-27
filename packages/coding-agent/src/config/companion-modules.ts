import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectAgentDir, isRecord } from "@oh-my-pi/pi-utils";
import { getExtensionNameFromPath } from "../discovery/helpers";
import type { ExtensionInventory, ExtensionRow } from "./companion-extension-types";
import { CompanionSettingsFiles } from "./companion-settings-files";

const MODULE_NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/;
const LIMIT = 128;

function ids(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** Reflect the name-based gate in the native extension loader. Never import a factory to inspect it. */
export function moduleRows({ scope, files, settings }: ExtensionInventory): ExtensionRow[] {
	const modules = new Map<string, { workspace: boolean; problem?: string }>();
	const rows: ExtensionRow[] = [];
	const membership = new CompanionSettingsFiles(scope.uid, scope.gid);
	const modulesUnchanged = () => membership.unchanged();
	let unknownEntries = false;
	let scanned = 0;
	let incomplete = false;
	function add(name: string, workspace: boolean, problem?: string): void {
		if (!MODULE_NAME.test(name) || modules.size >= LIMIT) {
			incomplete = true;
			return;
		}
		if (modules.has(name)) problem = "Multiple modules share this name. Check their load order on the host.";
		modules.set(name, { workspace, problem });
	}
	function regular(file: string): boolean | undefined {
		if (!files.exists(file)) return undefined;
		const stat = fs.lstatSync(file, { bigint: true });
		return stat.isFile() && stat.nlink === 1n && stat.uid === scope.uid && !(stat.mode & 0o002n);
	}
	function scan(root: string, workspace: boolean): void {
		const dir = path.join(root, "extensions");
		if (!membership.exists(dir)) return;
		files.directory(dir);
		const handle = fs.opendirSync(dir);
		try {
			for (let item = handle.readSync(); item; item = handle.readSync()) {
				if (++scanned > LIMIT) {
					incomplete = true;
					break;
				}
				if (item.name.startsWith(".")) {
					if (item.isDirectory() || item.isSymbolicLink()) unknownEntries = true;
					continue;
				}
				const file = path.join(dir, item.name);
				const name = getExtensionNameFromPath(file);
				if (item.isSymbolicLink()) {
					// Native discovery also looks for package manifests inside linked directories.
					unknownEntries = true;
					add(name, workspace, "Linked module. Companion does not follow its target.");
				} else if (item.isDirectory()) {
					try {
						files.directory(file);
						membership.exists(file);
						const manifest = path.join(file, "package.json");
						const stat = fs.lstatSync(manifest, { throwIfNoEntry: false });
						if (stat && stat.size > 65536) throw new Error("Large manifest");
						const raw = files.text(manifest);
						const pkg: unknown = raw === undefined ? {} : JSON.parse(raw);
						if (!isRecord(pkg)) throw new Error("Invalid manifest");
						const declared = pkg.omp ?? pkg.pi;
						// Native discovery falls back to the index if no string entries remain.
						const entries = isRecord(declared) ? declared.extensions : undefined;
						if (entries !== undefined && !ids(entries)) throw new Error("Invalid extension entry points");
						if (entries?.length) {
							const reason = "This package provides its own entry points. Manage it on the host.";
							for (const entry of entries) {
								if (++scanned > LIMIT) {
									incomplete = true;
									break;
								}
								// Directory entries may resolve to an index. Reserve both possible names
								// without probing a manifest path outside the approved module tree.
								const resolved = path.resolve(file, entry);
								const name = getExtensionNameFromPath(resolved);
								add(name, workspace, reason);
								if (path.basename(resolved) !== name) add(path.basename(resolved), workspace, reason);
							}
						} else {
							const safe = regular(path.join(file, "index.ts")) ?? regular(path.join(file, "index.js"));
							if (safe !== undefined) add(item.name, workspace, safe ? undefined : "Unsafe module entry point.");
							else if (stat) add(item.name, workspace, "No readable module entry point.");
						}
					} catch {
						unknownEntries = true;
						add(item.name, workspace, "The extension folder or its manifest could not be read safely.");
					}
				} else if (/\.(ts|js)$/.test(item.name)) {
					add(name, workspace, regular(file) ? undefined : "Not an owned, regular module file.");
				}
			}
		} finally {
			handle.closeSync();
		}
	}
	scan(scope.profile, false);
	if (scope.workspace) scan(getProjectAgentDir(scope.cwd), true);
	const raw = settings.get("disabledExtensions", "saved");
	const saved = raw === undefined ? [] : raw;
	const disabled = settings.get("disabledExtensions", "effective");
	const enabled = settings.get("enabledExtensions", "effective");
	const paths = settings.get("extensions", "effective");
	for (const name of [...modules.keys()].sort()) {
		const { workspace, problem } = modules.get(name)!;
		const key = `extension-module:${name}`;
		const blocked = ids(disabled) && disabled.includes(key) && ids(enabled) && !enabled.includes(key);
		const reason =
			problem ??
			(scope.workspace
				? "Change the module switch in Server defaults."
				: !ids(saved) ||
					  !ids(disabled) ||
					  !ids(enabled) ||
					  !Bun.deepEquals(saved, disabled) ||
					  enabled.includes(key) ||
					  settings.source("disabledExtensions") === "overlay" ||
					  !ids(paths) ||
					  paths.length ||
					  unknownEntries ||
					  incomplete
					? "Other extension rules can affect this module. Manage it on the host."
					: undefined);
		const origin = workspace ? "Workspace" : "Profile";
		rows.push({
			entry: {
				id: `module:${name}`,
				group: "Extensions / Installed modules",
				label: name,
				description: `${origin} module${problem ? "" : blocked ? " · Disabled" : " · Enabled"}. Runs with full host access.${
					["auto-approve", "omp-auto-approve"].includes(name)
						? " A model can approve tools on your behalf."
						: ["ask-proxy", "omp-ask-proxy"].includes(name)
							? " A model can answer questions on your behalf."
							: ""
				}`,
				source: workspace ? "project" : "global",
				kind: reason ? "readonly" : "action",
				reason,
				options: reason ? undefined : [blocked ? "Enable" : "Disable"],
			},
			disabledList: reason || !ids(saved) ? undefined : blocked ? saved.filter(id => id !== key) : [...saved, key],
			modulesUnchanged,
		});
	}
	if (incomplete)
		rows.push({
			entry: {
				id: "module-list:limit",
				group: "Extensions / Installed modules",
				label: "More modules",
				description: "Some names or folders exceed the safe inventory limit.",
				source: "unavailable",
				kind: "readonly",
				reason: "Review these modules on the host.",
			},
		});
	return rows;
}
