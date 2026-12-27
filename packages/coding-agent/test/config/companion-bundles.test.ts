import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bundledRows } from "../../src/config/companion-bundles";
import type { ExtensionInventory } from "../../src/config/companion-extension-types";
import { CompanionSettingsFiles } from "../../src/config/companion-settings-files";
import type { BundledExtension } from "../../src/extensibility/extensions/bundled";

const OLD = 'export default () => "old";\n';
const NEW = 'export default () => "new";\n';
const NEXT = 'export default () => "next";\n';
const EDIT = 'export default () => "local edit";\n';
const CONFIG = "# User configuration stays byte-for-byte intact\ndisabledExtensions: [extension-module:air]\n";
const ID = "bundle:air";

let profile: string | undefined;

afterEach(() => {
	if (profile) fs.rmSync(profile, { recursive: true, force: true });
	profile = undefined;
});

function fixture() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-companion-bundle-")));
	profile = root;
	const extensions = path.join(root, "extensions");
	const file = path.join(extensions, "air.js");
	const config = path.join(root, "config.yml");
	fs.writeFileSync(config, CONFIG);
	const { uid, gid } = fs.statSync(root, { bigint: true });
	const inventory = (workspace = false, beforeVerify?: () => void): ExtensionInventory => {
		const files = new CompanionSettingsFiles(uid, gid);
		files.exists(config);
		return {
			files,
			scope: {
				profile: root,
				cwd: root,
				uid,
				gid,
				workspace,
				context: root,
				verify() {
					beforeVerify?.();
					if (!files.unchanged()) throw new Error("Observed file changed");
				},
			},
			settings: { get: () => undefined, source: () => "unavailable" },
		};
	};
	return { root, extensions, file, config, inventory };
}

function catalog(source: string): readonly BundledExtension[] {
	return [
		{ name: "air", source, description: "private-catalog-description" },
		{ name: "other", source: NEXT, description: "other" },
	];
}

function select(inventory: ExtensionInventory, source: string) {
	const selected = bundledRows(inventory, catalog(source)).find(row => row.entry.id === ID);
	if (!selected) throw new Error("Expected the AIR bundle");
	return selected;
}

it("installs only the confirmed bundle, updates from a new build and restores the exact previous bytes", async () => {
	const box = fixture();
	expect(bundledRows(box.inventory(true), catalog(OLD))).toEqual([]);
	const ready = select(box.inventory(), OLD);
	expect(ready.entry.options).toEqual(["Install"]);
	expect(JSON.stringify(ready.entry)).not.toContain("private-catalog-description");
	expect(await ready.apply?.(undefined)).toBe("invalid");
	expect(fs.existsSync(box.extensions)).toBe(false);
	expect(await ready.apply?.("Install")).toBeUndefined();
	expect(fs.readdirSync(box.extensions)).toEqual(["air.js"]);
	expect(fs.readFileSync(box.file, "utf8")).toBe(OLD);
	const update = select(box.inventory(), NEW);
	expect(update.entry.options).toEqual(["Update"]);
	expect(await update.apply?.("Update")).toBeUndefined();
	expect(fs.readFileSync(box.file, "utf8")).toBe(NEW);
	const rollback = select(box.inventory(), NEW);
	expect(rollback.entry.options).toEqual(["Roll back"]);
	expect(await rollback.apply?.("Roll back")).toBeUndefined();
	expect(fs.readFileSync(box.file, "utf8")).toBe(OLD);
	expect(fs.readFileSync(box.config, "utf8")).toBe(CONFIG);
	expect(select(box.inventory(), NEW).entry.options).toEqual(["Update"]);
});

it("tracks a byte-for-byte CLI install only on request and then allows a future update", async () => {
	const box = fixture();
	fs.mkdirSync(box.extensions, { mode: 0o700 });
	fs.writeFileSync(box.file, OLD, { mode: 0o600 });
	const originalInode = fs.statSync(box.file).ino;
	expect(select(box.inventory(), NEW).apply).toBeUndefined();
	const installed = select(box.inventory(), OLD);
	expect(installed.entry.options).toEqual(["Track installed version"]);
	expect(select(box.inventory(), NEW).apply).toBeUndefined();
	expect(await installed.apply?.("Track installed version")).toBeUndefined();
	expect(fs.statSync(box.file).ino).toBe(originalInode);
	const upgrade = select(box.inventory(), NEW);
	expect(await upgrade.apply?.("Update")).toBeUndefined();
	expect(fs.readFileSync(box.file, "utf8")).toBe(NEW);
});

it("discloses model delegation in the actions for both default-on proxy extensions", () => {
	const box = fixture();
	const rows = bundledRows(box.inventory(), [
		{ name: "auto-approve", source: OLD, description: "" },
		{ name: "ask-proxy", source: OLD, description: "" },
	]);
	expect(rows.find(row => row.entry.id === "bundle:auto-approve")?.entry.description).toContain(
		"By default, the model can approve or deny tool use on your behalf.",
	);
	expect(rows.find(row => row.entry.id === "bundle:ask-proxy")?.entry.description).toContain(
		"By default, the model can answer questions on your behalf.",
	);
});

it("does not overwrite a locally edited source or a same-name alias", async () => {
	const box = fixture();
	await select(box.inventory(), OLD).apply?.("Install");
	fs.writeFileSync(box.file, EDIT);
	const edited = select(box.inventory(), NEW);
	expect(edited.entry.kind).toBe("readonly");
	expect(edited.apply).toBeUndefined();
	expect(fs.readFileSync(box.file, "utf8")).toBe(EDIT);
	const alias = path.join(box.extensions, "pi-air.ts");
	fs.renameSync(box.file, alias);
	const aliased = select(box.inventory(), NEW);
	expect(aliased.entry.kind).toBe("readonly");
	expect(aliased.apply).toBeUndefined();
	expect(fs.readdirSync(box.extensions)).toEqual(["pi-air.ts"]);
	expect(fs.readFileSync(alias, "utf8")).toBe(EDIT);
});

it("does not update linked source even when its bytes match a verified prior version", async () => {
	const box = fixture();
	await select(box.inventory(), OLD).apply?.("Install");
	const linked = path.join(box.root, "linked.js");
	fs.linkSync(box.file, linked);
	expect(select(box.inventory(), NEW).apply).toBeUndefined();
	fs.unlinkSync(box.file);
	fs.symlinkSync(linked, box.file);
	expect(select(box.inventory(), NEW).apply).toBeUndefined();
	expect(fs.readFileSync(linked, "utf8")).toBe(OLD);
});

it("fails an update when an alias appears during staging, without changing source or configuration", async () => {
	const box = fixture();
	await select(box.inventory(), OLD).apply?.("Install");
	const alias = path.join(box.extensions, "OMP-AIR.ts");
	const update = select(
		box.inventory(false, () => {
			if (!fs.readdirSync(box.extensions).some(name => name.startsWith("air.js.") && name.endsWith(".tmp"))) return;
			fs.writeFileSync(alias, EDIT, { flag: "wx" });
		}),
		NEW,
	);
	expect(await update.apply?.("Update")).toBe("stale");
	expect(fs.readFileSync(box.file, "utf8")).toBe(OLD);
	expect(fs.readFileSync(alias, "utf8")).toBe(EDIT);
	expect(fs.readFileSync(box.config, "utf8")).toBe(CONFIG);
	expect(select(box.inventory(), NEW).apply).toBeUndefined();
	fs.unlinkSync(alias);
	expect(select(box.inventory(), NEW).entry.options).toEqual(["Update"]);
});

it("leaves a concurrently edited configuration and the active source intact when an update fails", async () => {
	const box = fixture();
	await select(box.inventory(), OLD).apply?.("Install");
	const external = "# The operator saved new settings\n";
	const update = select(
		box.inventory(false, () => {
			if (fs.readdirSync(box.extensions).some(name => name.startsWith("air.js.") && name.endsWith(".tmp"))) {
				fs.writeFileSync(box.config, external);
			}
		}),
		NEW,
	);
	expect(await update.apply?.("Update")).toBe("stale");
	expect(fs.readFileSync(box.file, "utf8")).toBe(OLD);
	expect(fs.readFileSync(box.config, "utf8")).toBe(external);
	expect(select(box.inventory(), NEW).entry.options).toEqual(["Update"]);
});

it("never replaces an install destination created after approval", async () => {
	const box = fixture();
	fs.mkdirSync(box.extensions);
	const pick = select(box.inventory(), OLD);
	fs.writeFileSync(box.file, EDIT, { flag: "wx" });
	expect(await pick.apply?.("Install")).toBe("stale");
	expect(fs.readFileSync(box.file, "utf8")).toBe(EDIT);
});

it("binds approval to the exact offered source even if displayed actions do not change", async () => {
	const box = fixture();
	const install = select(box.inventory(), OLD);
	const differentInstall = select(box.inventory(), NEW);
	expect(install.entry).toEqual(differentInstall.entry);
	expect(install.revisionKey).toMatch(/^[0-9a-f]{64}$/);
	expect(differentInstall.revisionKey).not.toBe(install.revisionKey);
	expect(await install.apply?.("Install")).toBeUndefined();
	const update = select(box.inventory(), NEW);
	const differentUpdate = select(box.inventory(), NEXT);
	expect(update.entry).toEqual(differentUpdate.entry);
	expect(update.revisionKey).toMatch(/^[0-9a-f]{64}$/);
	expect(differentUpdate.revisionKey).not.toBe(update.revisionKey);
});

it("can update again after reinstalling a version that already had a receipt", async () => {
	const box = fixture();
	expect(await select(box.inventory(), OLD).apply?.("Install")).toBeUndefined();
	expect(await select(box.inventory(), NEW).apply?.("Update")).toBeUndefined();
	fs.unlinkSync(box.file);
	expect(await select(box.inventory(), NEW).apply?.("Install")).toBeUndefined();
	const next = select(box.inventory(), NEXT);
	expect(next.entry.options).toEqual(["Update"]);
	expect(await next.apply?.("Update")).toBeUndefined();
	expect(fs.readFileSync(box.file, "utf8")).toBe(NEXT);
});

function stopDuringPublish(root: string, source: string, action: "Install" | "Update"): number | null {
	const implementation = new URL("../../src/config/companion-bundles.ts", import.meta.url).href;
	const reader = new URL("../../src/config/companion-settings-files.ts", import.meta.url).href;
	const code = `
import * as fs from "node:fs";
import * as path from "node:path";
import { spyOn } from "bun:test";
import { bundledRows } from ${JSON.stringify(implementation)};
import { CompanionSettingsFiles } from ${JSON.stringify(reader)};
const [profile, source, action] = process.argv.slice(1);
const dir = path.join(profile, "extensions");
if (action === "Install") {
	const link = fs.linkSync;
	spyOn(fs, "linkSync").mockImplementation((from, to) => {
		link(from, to);
		process.exit(78);
	});
}
const { uid, gid } = fs.statSync(profile, { bigint: true });
const files = new CompanionSettingsFiles(uid, gid);
const scope = {
	profile, cwd: profile, uid, gid, workspace: false, context: profile,
	verify() {
		if (!files.unchanged()) throw new Error("Observed file changed");
		if (action === "Update" && fs.readdirSync(dir).some(name => name.startsWith("air.js.") && name.endsWith(".tmp"))) {
			process.exit(78);
		}
	},
};
const settings = { get: () => undefined, source: () => "unavailable" };
const [row] = bundledRows({ scope, files, settings }, [{ name: "air", source, description: "" }]);
if (!row.apply) process.exit(77);
await row.apply(action);
`;
	return Bun.spawnSync([process.execPath, "--no-env-file", "-e", code, root, source, action], {
		cwd: root,
		env: { HOME: root },
	}).exitCode;
}

it("recovers an install interrupted after linking without changing the executable", async () => {
	const box = fixture();
	expect(stopDuringPublish(box.root, OLD, "Install")).toBe(78);
	expect(fs.statSync(box.file).nlink).toBe(2);
	const recovery = select(box.inventory(), NEW);
	expect(fs.statSync(box.file).nlink).toBe(2);
	expect(recovery.entry.options).toEqual(["Finish install"]);
	expect(await recovery.apply?.("Finish install")).toBeUndefined();
	expect(fs.readdirSync(box.extensions)).toEqual(["air.js"]);
	expect(fs.statSync(box.file).nlink).toBe(1);
	expect(fs.readFileSync(box.file, "utf8")).toBe(OLD);
	expect(select(box.inventory(), NEW).entry.options).toEqual(["Update"]);
});

it("recovers the verified pair when a stale receipt records the same reused inode", async () => {
	const box = fixture();
	expect(await select(box.inventory(), OLD).apply?.("Install")).toBeUndefined();
	const staleName = fs.readdirSync(box.root).find(name => name.endsWith(".receipt"));
	if (!staleName) throw new Error("The original install did not write a receipt");
	const stalePath = path.join(box.root, staleName);
	expect(await select(box.inventory(), NEW).apply?.("Update")).toBeUndefined();
	fs.unlinkSync(box.file);
	expect(stopDuringPublish(box.root, NEW, "Install")).toBe(78);
	const { dev, ino } = fs.statSync(box.file, { bigint: true });
	// Model inode reuse while leaving the stale receipt's old nonce and digest intact.
	const staleReceipt = fs.readFileSync(stalePath, "utf8").replace(/ [0-9]+ [0-9]+\n$/, ` ${dev} ${ino}\n`);
	fs.writeFileSync(stalePath, staleReceipt);
	const recovery = select(box.inventory(), NEW);
	expect(recovery.entry.options).toEqual(["Finish install"]);
	expect(await recovery.apply?.("Finish install")).toBeUndefined();
	expect(fs.readdirSync(box.extensions)).toEqual(["air.js"]);
	expect(fs.readFileSync(box.file, "utf8")).toBe(NEW);
	expect(fs.readFileSync(stalePath, "utf8")).toBe(staleReceipt);
});

it("reserves room for both install paths so a crash stays within the inventory limit", async () => {
	const box = fixture();
	fs.mkdirSync(box.extensions);
	for (let i = 0; i < 4095; i++) fs.writeFileSync(path.join(box.extensions, `fixture-${i}`), "");
	expect(select(box.inventory(), OLD).entry.kind).toBe("readonly");
	expect(fs.existsSync(box.file)).toBe(false);

	const spare = path.join(box.extensions, "fixture-4094");
	fs.unlinkSync(spare);
	const approved = select(box.inventory(), OLD);
	expect(approved.entry.options).toEqual(["Install"]);
	fs.writeFileSync(spare, "");
	expect(await approved.apply?.("Install")).toBe("stale");
	expect(fs.existsSync(box.file)).toBe(false);

	fs.unlinkSync(spare);
	expect(stopDuringPublish(box.root, OLD, "Install")).toBe(78);
	expect(fs.readdirSync(box.extensions)).toHaveLength(4096);
	const recovery = select(box.inventory(), OLD);
	expect(recovery.entry.options).toEqual(["Finish install"]);
	expect(await recovery.apply?.("Finish install")).toBeUndefined();
	expect(fs.statSync(box.file).nlink).toBe(1);
});

it("does not recover a linked install if its executable changed after publication", () => {
	const box = fixture();
	expect(stopDuringPublish(box.root, OLD, "Install")).toBe(78);
	fs.writeFileSync(box.file, EDIT);
	expect(select(box.inventory(), OLD).apply).toBeUndefined();
	expect(fs.statSync(box.file).nlink).toBe(2);
	expect(fs.readFileSync(box.file, "utf8")).toBe(EDIT);
});

it("refuses recovery if another file replaces the staging link after approval", async () => {
	const box = fixture();
	expect(stopDuringPublish(box.root, OLD, "Install")).toBe(78);
	const recovery = select(box.inventory(), OLD);
	expect(recovery.entry.options).toEqual(["Finish install"]);
	const stagedName = fs.readdirSync(box.extensions).find(name => name !== "air.js");
	if (!stagedName) throw new Error("The install did not leave a staging link");
	const staged = path.join(box.extensions, stagedName);
	fs.unlinkSync(staged);
	fs.writeFileSync(staged, EDIT, { flag: "wx" });
	expect(await recovery.apply?.("Finish install")).toBe("stale");
	expect(fs.readFileSync(staged, "utf8")).toBe(EDIT);
	expect(fs.readFileSync(box.file, "utf8")).toBe(OLD);
});

it("keeps the active version and its rollback after an interrupted publication", async () => {
	const box = fixture();
	await select(box.inventory(), OLD).apply?.("Install");
	await select(box.inventory(), NEW).apply?.("Update");
	expect(stopDuringPublish(box.root, NEXT, "Update")).toBe(78);
	expect(fs.readFileSync(box.file, "utf8")).toBe(NEW);
	const recovered = select(box.inventory(), NEXT);
	expect(recovered.entry.options).toEqual(["Update", "Roll back"]);
	expect(await recovered.apply?.("Roll back")).toBeUndefined();
	expect(fs.readFileSync(box.file, "utf8")).toBe(OLD);
	expect(fs.readFileSync(box.config, "utf8")).toBe(CONFIG);
});
