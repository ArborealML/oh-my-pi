import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import {
	buildCompanionExtensionRows,
	buildCompanionSettingsEntries,
	type CompanionSettingEntry,
	validateCompanionSettingsEdit,
} from "../../src/config/companion-catalog";
import { bundledRows } from "../../src/config/companion-bundles";
import { Settings } from "../../src/config/settings";
import { lookup } from "../../src/config/registry";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
const CANARY = "private-settings-probe-76d2";
const ID = "compaction.enabled";

type ResponseLine = { revision: string; entries: CompanionSettingEntry[] } | { error: string };

let temp: string | undefined;

afterEach(() => {
	if (temp) fs.rmSync(temp, { recursive: true, force: true });
	temp = undefined;
});

function fixture(): Fixture {
	temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-companion-config-"));
	const root = fs.realpathSync(temp);
	const home = path.join(root, "home");
	const profile = path.join(root, "agent");
	const project = path.join(root, "work");
	for (const dir of [home, profile, project]) fs.mkdirSync(dir, { mode: 0o700 });
	const yaml = path.join(profile, "config.yml");
	const projectDir = path.join(project, ".omp");
	const projectYaml = path.join(projectDir, "config.yml");
	return { home, profile, project, yaml, projectDir, projectYaml };
}

async function request(box: Fixture, workspace: boolean, input: string, overrides: Record<string, string> = {}) {
	const cwd = workspace ? box.project : box.profile;
	const a = fs.statSync(box.profile, { bigint: true });
	const b = fs.statSync(cwd, { bigint: true });
	const child = Bun.spawn([process.execPath, "--no-env-file", CLI, "--companion-lifecycle", "settings"], {
		cwd,
		env: {
			HOME: box.home,
			PATH: process.env.PATH,
			PI_CODING_AGENT_DIR: box.profile,
			OMP_COMPANION_MANAGED_PROFILE: box.profile,
			OMP_COMPANION_MANAGED_CWD: cwd,
			OMP_COMPANION_MANAGED_CONTEXT: `${a.dev}:${a.ino}:${b.dev}:${b.ino}`,
			...overrides,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = child.stdout.getReader();
	const stderr = new Response(child.stderr).text();
	try {
		const decoder = new TextDecoder();
		let first = "";
		while (!first.includes("\n")) {
			const chunk = await stdout.read();
			if (chunk.done) throw new Error(`No settings handshake: ${await stderr}`);
			first += decoder.decode(chunk.value, { stream: true });
		}
		// No request bytes have been sent yet: an incompatible binary must never receive a setting value.
		expect(first).toBe("OMP-SETTINGS/1\n");
		child.stdin.write(input);
		await child.stdin.end();
		let body = "";
		for (;;) {
			const chunk = await stdout.read();
			if (chunk.done) break;
			body += decoder.decode(chunk.value, { stream: true });
		}
		body += decoder.decode();
		expect(await child.exited).toBe(0);
		expect(body.split("\n")).toHaveLength(2);
		expect(body + (await stderr)).not.toContain(CANARY);
		return JSON.parse(body) as ResponseLine;
	} finally {
		if (child.exitCode === null) child.kill();
		stdout.releaseLock();
		await child.exited;
	}
}

interface Fixture {
	home: string;
	profile: string;
	project: string;
	yaml: string;
	projectDir: string;
	projectYaml: string;
}

function snapshot(result: ResponseLine) {
	if ("error" in result) throw new Error(`Expected settings, got ${result.error}`);
	return result;
}

function entry(result: ResponseLine, id = ID): CompanionSettingEntry {
	const found = snapshot(result).entries.find(item => item.id === id);
	if (!found) throw new Error(`Missing setting ${id}`);
	return found;
}

function edit(box: Fixture, workspace: boolean, revision: string, value?: boolean) {
	return request(box, workspace, `${JSON.stringify({ workspace, edit: { revision, id: ID, value } })}\n`);
}

describe.skipIf(!process.getuid)("managed settings CLI", () => {
	it("gates only the selected installed module, keeps unrelated disables and rejects replaced files", async () => {
		const box = fixture();
		const dir = path.join(box.profile, "extensions");
		fs.mkdirSync(dir);
		const module = path.join(dir, "review.js");
		fs.writeFileSync(module, `throw new Error("${CANARY}")`);
		fs.writeFileSync(box.yaml, `# keep me\ndisabledExtensions: [skill:other]\n`);
		const id = "module:review";
		const load = () => request(box, false, '{"workspace":false}\n');
		const change = (revision: string, value: string) =>
			request(box, false, JSON.stringify({ workspace: false, edit: { id, value, revision } }) + "\n");
		const first = snapshot(await load());
		expect(entry(first, id).options).toEqual(["Disable"]);
		expect(await change(first.revision, "Enable")).toEqual({ error: "invalid" });
		fs.renameSync(module, module + ".old");
		fs.writeFileSync(module, "export default () => {};");
		expect(await change(first.revision, "Disable")).toEqual({ error: "stale" });
		const off = snapshot(await change(snapshot(await load()).revision, "Disable"));
		expect(entry(off, id).options).toEqual(["Enable"]);
		expect(Bun.YAML.parse(fs.readFileSync(box.yaml, "utf8"))).toEqual({
			disabledExtensions: ["skill:other", "extension-module:review"],
		});
		expect(entry(await change(off.revision, "Enable"), id).options).toEqual(["Disable"]);
		expect(Bun.YAML.parse(fs.readFileSync(box.yaml, "utf8"))).toEqual({ disabledExtensions: ["skill:other"] });
		expect(fs.readFileSync(box.yaml, "utf8")).toContain("# keep me");
	});

	it("rejects a different bundled payload behind the same Install choice", async () => {
		const box = fixture();
		const { uid, gid } = fs.statSync(box.profile, { bigint: true });
		const scope = {
			profile: box.profile,
			cwd: box.profile,
			uid,
			gid,
			context: "test",
			workspace: false,
			verify() {},
		};
		const offer = (source: string, edit?: { revision: string; id: string; value: string }) =>
			Settings.companionSettings(
				scope,
				edit,
				buildCompanionSettingsEntries,
				validateCompanionSettingsEdit,
				inventory => bundledRows(inventory, [{ name: "air", source, description: "AIR" }]),
			);
		const original = snapshot(await offer("export default () => 1;"));
		expect(entry(original, "bundle:air").options).toEqual(["Install"]);
		const changed = await offer("export default () => 2;", {
			revision: original.revision,
			id: "bundle:air",
			value: "Install",
		});
		expect("error" in changed && changed.error).toBe("stale");
		expect(fs.existsSync(path.join(box.profile, "extensions/air.js"))).toBe(false);
	});

	it("refuses a switch when a package declares a competing entry point", async () => {
		const box = fixture();
		const dir = path.join(box.profile, "extensions");
		for (const name of ["review", "pkg"]) fs.mkdirSync(path.join(dir, name), { recursive: true });
		fs.writeFileSync(path.join(dir, "review/index.js"), "");
		fs.writeFileSync(path.join(dir, "pkg/review.ts"), "");
		fs.writeFileSync(path.join(dir, "pkg/package.json"), JSON.stringify({ omp: { extensions: ["review.ts"] } }));
		const list = await request(box, false, '{"workspace":false}\n');
		expect(entry(list, "module:review").kind).toBe("readonly");
	});

	it("keeps the competing index when no manifest entry is a string", async () => {
		const box = fixture();
		const dir = path.join(box.profile, "extensions");
		fs.mkdirSync(path.join(dir, "review"), { recursive: true });
		fs.writeFileSync(path.join(dir, "review.ts"), "");
		fs.writeFileSync(path.join(dir, "review/index.js"), "");
		fs.writeFileSync(path.join(dir, "review/package.json"), JSON.stringify({ omp: { extensions: [null] } }));
		expect(entry(await request(box, false, '{"workspace":false}\n'), "module:review").kind).toBe("readonly");
	});

	it("does not fall through a linked TypeScript entry point to JavaScript", async () => {
		const box = fixture();
		const dir = path.join(box.profile, "extensions/review");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "index.js"), "");
		fs.symlinkSync("index.js", path.join(dir, "index.ts"));
		expect(entry(await request(box, false, '{"workspace":false}\n'), "module:review").kind).toBe("readonly");
	});

	it("rejects a competing direct module added while staging the enable", async () => {
		const box = fixture();
		const dir = path.join(box.profile, "extensions");
		fs.mkdirSync(path.join(dir, "review"), { recursive: true });
		fs.writeFileSync(path.join(dir, "review/index.js"), "");
		const original = "disabledExtensions: [extension-module:review]\n";
		fs.writeFileSync(box.yaml, original);
		const { uid, gid } = fs.statSync(box.profile, { bigint: true });
		const scope = {
			profile: box.profile,
			cwd: box.profile,
			uid,
			gid,
			context: "test",
			workspace: false,
			verify() {},
		};
		const readOrEdit = (edit?: { revision: string; id: string; value: string }) =>
			Settings.companionSettings(
				scope,
				edit,
				buildCompanionSettingsEntries,
				validateCompanionSettingsEdit,
				buildCompanionExtensionRows,
			);
		const list = snapshot(await readOrEdit());
		expect(entry(list, "module:review").options).toEqual(["Enable"]);
		const chmod = fs.promises.chmod;
		const hook = spyOn(fs.promises, "chmod").mockImplementation(async (file, mode) => {
			await chmod(file, mode);
			if (typeof file === "string" && file.startsWith(`${box.yaml}.`) && file.endsWith(".tmp"))
				fs.writeFileSync(path.join(dir, "review.ts"), "");
		});
		try {
			const result = await readOrEdit({ revision: list.revision, id: "module:review", value: "Enable" });
			expect(fs.existsSync(path.join(dir, "review.ts"))).toBe(true);
			expect("error" in result && result.error).toBe("stale");
			expect(fs.readFileSync(box.yaml, "utf8")).toBe(original);
		} finally {
			hook.mockRestore();
		}
	});

	it("does not grant a global switch for links, explicit enables or project code", async () => {
		const box = fixture();
		const dir = path.join(box.profile, "extensions");
		fs.mkdirSync(dir);
		fs.writeFileSync(path.join(dir, "review.js"), "");
		fs.symlinkSync(path.join(box.home, CANARY), path.join(dir, "linked.ts"));
		fs.writeFileSync(box.yaml, "enabledExtensions: [extension-module:review]\n");
		const list = await request(box, false, '{"workspace":false}\n');
		expect(entry(list, "module:review").kind).toBe("readonly");
		expect(entry(list, "module:linked").kind).toBe("readonly");
		fs.mkdirSync(path.join(box.projectDir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(box.projectDir, "extensions", "project.js"), "");
		const project = await request(box, true, '{"workspace":true}\n');
		expect(entry(project, "module:project")).toMatchObject({ kind: "readonly", source: "project" });
	});

	it("projects safe values before sessions exist and does not mutate the profile on read", async () => {
		const box = fixture();
		const config =
			`compaction:\n  enabled: false # keep this comment\nlive:\n  endpoint: https://${CANARY}.invalid\n` +
			`unknown: ${CANARY}\ntui:\n  motion: reduced\nextensions: [./probe.ts]\n`;
		fs.writeFileSync(box.yaml, config);
		const marker = path.join(box.home, "extension-ran");
		fs.writeFileSync(path.join(box.profile, "probe.ts"), `await Bun.write(${JSON.stringify(marker)}, "ran");`);
		const before = fs.statSync(box.yaml, { bigint: true });
		const result = await request(box, false, '{"workspace":false}\n', {
			OMP_BRIDGE_TOKEN: CANARY,
			OMP_HUB_TOKEN: CANARY,
			PI_MOTION: "none",
		});
		expect(entry(result)).toMatchObject({ value: false, saved: false, source: "global" });
		expect(entry(result, "tui.motion")).toMatchObject({
			value: "none",
			saved: "reduced",
			inherited: "none",
			source: "env",
		});
		const privateEntry = entry(result, "live.endpoint");
		expect(privateEntry.kind).toBe("readonly");
		expect(privateEntry).not.toHaveProperty("value");
		expect(privateEntry).not.toHaveProperty("saved");
		expect(fs.readdirSync(box.profile).sort()).toEqual(["config.yml", "probe.ts"]);
		expect(fs.existsSync(marker)).toBe(false);
		expect(fs.readFileSync(box.yaml, "utf8")).toBe(config);
		expect(fs.statSync(box.yaml, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
	});

	it("commits one competing edit and preserves comments, private data, and unknown keys", async () => {
		const box = fixture();
		const privateText = `# private config\nlive:\n  endpoint: https://${CANARY}.invalid\nextra: { keep: true }\n`;
		fs.writeFileSync(box.yaml, privateText);
		const { revision } = snapshot(await request(box, false, '{"workspace":false}\n'));
		const results = await Promise.all([edit(box, false, revision, false), edit(box, false, revision, false)]);
		expect(results.filter(result => "error" in result)).toEqual([{ error: "stale" }]);
		const committed = results.find(result => "entries" in result)!;
		expect(entry(committed)).toMatchObject({ value: false, saved: false, source: "global" });
		const content = fs.readFileSync(box.yaml, "utf8");
		expect(content).toContain(privateText);
		expect(content).toContain("enabled: false");
		const denied = await request(
			box,
			false,
			JSON.stringify({
				workspace: false,
				edit: { revision: snapshot(committed).revision, id: "live.endpoint", value: "https://example.invalid" },
			}) + "\n",
		);
		expect(denied).toEqual({ error: "readonly" });
		expect(fs.readFileSync(box.yaml, "utf8")).toBe(content);
	});

	it("resets only workspace YAML, revealing JSON exactly as a normal OMP reload does", async () => {
		const box = fixture();
		fs.writeFileSync(box.yaml, "compaction:\n  enabled: false\n");
		fs.chmodSync(box.project, 0o775);
		fs.mkdirSync(box.projectDir);
		fs.chmodSync(box.projectDir, 0o775);
		const json = path.join(box.projectDir, "settings.json");
		fs.writeFileSync(json, '{"compaction":{"enabled":true}}');
		const first = snapshot(await request(box, true, '{"workspace":true}\n'));
		expect(entry(first)).toMatchObject({ value: true, inherited: true, source: "project" });
		expect(entry(first)).not.toHaveProperty("saved");
		const written = snapshot(await edit(box, true, first.revision, false));
		expect(entry(written)).toMatchObject({ value: false, saved: false, inherited: true, source: "project" });
		const reset = snapshot(await edit(box, true, written.revision));
		expect(entry(reset)).toMatchObject({ value: true, inherited: true, source: "project" });
		expect(entry(reset)).not.toHaveProperty("saved");
		expect(fs.readFileSync(json, "utf8")).toBe('{"compaction":{"enabled":true}}');
		expect(fs.readFileSync(box.yaml, "utf8")).toBe("compaction:\n  enabled: false\n");
		const native = await Settings.loadReadOnly({ agentDir: box.profile, cwd: box.project });
		expect(lookup(ID)?.get(native)).toBe(true);
	});

	it("does not shadow legacy settings, but permits editing after an empty database is checkpointed", async () => {
		const box = fixture();
		const database = path.join(box.profile, "agent.db");
		{
			using db = new Database(database);
			db.run("PRAGMA journal_mode=WAL; CREATE TABLE settings (key TEXT, value TEXT)");
			db.run("INSERT INTO settings VALUES (?, ?)", [ID, "false"]);
		}
		const legacy = snapshot(await request(box, false, '{"workspace":false}\n'));
		expect(entry(legacy)).toMatchObject({ kind: "readonly", source: "unavailable" });
		expect(entry(legacy)).not.toHaveProperty("value");
		expect(await edit(box, false, legacy.revision, true)).toEqual({ error: "unavailable" });
		expect(fs.readdirSync(box.profile)).toEqual(["agent.db"]);
		{
			using db = new Database(database);
			db.run("DELETE FROM settings");
		}
		const clean = snapshot(await request(box, false, '{"workspace":false}\n'));
		expect(fs.readdirSync(box.profile)).toEqual(["agent.db"]);
		expect(entry(await edit(box, false, clean.revision, false))).toMatchObject({ saved: false });
	});

	it("checks workspace prerequisites against the current global layer before creating project YAML", async () => {
		const box = fixture();
		const alternate = path.join(box.profile, "config.yaml");
		fs.writeFileSync(alternate, "advisor:\n  enabled: true\n");
		const first = snapshot(await request(box, true, '{"workspace":true}\n'));
		const id = "advisor.immuneTurns";
		expect(entry(first, id).kind).toBe("number");

		const native = await Settings.loadIsolated({ agentDir: box.profile, cwd: box.project });
		lookup("advisor.enabled")?.set(native, false);
		await native.flush();

		const send = (revision: string) =>
			request(
				box,
				true,
				`${JSON.stringify({
					workspace: true,
					edit: { revision, id, value: 4 },
				})}\n`,
			);
		expect(await send(first.revision)).toEqual({ error: "stale" });
		const current = snapshot(await request(box, true, '{"workspace":true}\n'));
		expect(entry(current, id).kind).toBe("readonly");
		expect(await send(current.revision)).toEqual({ error: "unavailable" });
		expect(fs.existsSync(box.projectDir)).toBe(false);
		expect(fs.existsSync(box.yaml)).toBe(false);
	});

	it("keeps linked configuration outside the managed view private", async () => {
		const box = fixture();
		const target = path.join(box.home, "foreign.yml");
		const foreign = `live:\n  endpoint: https://${CANARY}.invalid\ncompaction:\n  enabled: false\n`;
		fs.writeFileSync(target, foreign);
		fs.symlinkSync(target, box.yaml);
		const linked = snapshot(await request(box, false, '{"workspace":false}\n'));
		expect(entry(linked)).toMatchObject({ kind: "readonly", source: "unavailable" });
		expect(entry(linked)).not.toHaveProperty("value");
		expect(await edit(box, false, linked.revision, true)).toEqual({ error: "unavailable" });
		expect(fs.readFileSync(target, "utf8")).toBe(foreign);
		expect(fs.lstatSync(box.yaml).isSymbolicLink()).toBe(true);
	});

	it("rejects a reset that would expose an invalid value masked by workspace YAML", async () => {
		const box = fixture();
		fs.mkdirSync(box.projectDir);
		fs.writeFileSync(path.join(box.projectDir, "settings.json"), JSON.stringify({ find: { timeoutMs: CANARY } }));
		const content = "find:\n  timeoutMs: 20000\n";
		fs.writeFileSync(box.projectYaml, content);
		const { revision } = snapshot(await request(box, true, '{"workspace":true}\n'));
		const result = await request(
			box,
			true,
			`${JSON.stringify({ workspace: true, edit: { revision, id: "find.timeoutMs" } })}\n`,
		);
		expect("error" in result && result.error).toBe("invalid");
		expect(fs.readFileSync(box.projectYaml, "utf8")).toBe(content);
		const native = await Settings.loadReadOnly({ agentDir: box.profile, cwd: box.project });
		expect(lookup("find.timeoutMs")?.get(native)).toBe(20_000);
	});

	it.each([false, undefined])("preserves an object at a scalar key when editing it to %p", async value => {
		const box = fixture();
		const content = `compaction:\n  enabled:\n    future: ${CANARY}\n`;
		fs.writeFileSync(box.yaml, content);
		const { revision } = snapshot(await request(box, false, '{"workspace":false}\n'));
		const result = await edit(box, false, revision, value);
		expect("error" in result && result.error).toBe("readonly");
		expect(fs.readFileSync(box.yaml, "utf8")).toBe(content);
	});

	it("does not publish over an unrelated editor's change during file staging", async () => {
		const box = fixture();
		const original = "compaction:\n  enabled: true\n";
		const external = "# Saved by another editor\ncompaction:\n  enabled: true\n";
		fs.writeFileSync(box.yaml, original);
		const stat = fs.statSync(box.profile, { bigint: true });
		const scope = {
			profile: box.profile,
			cwd: box.profile,
			uid: stat.uid,
			gid: stat.gid,
			context: `${stat.dev}:${stat.ino}:${stat.dev}:${stat.ino}`,
			workspace: false,
			verify() {},
		};
		const readOrEdit = (edit?: { revision: string; id: string; value: boolean }) =>
			Settings.companionSettings(scope, edit, buildCompanionSettingsEntries, validateCompanionSettingsEdit);
		const { revision } = snapshot(await readOrEdit());
		const chmod = fs.promises.chmod;
		const hook = spyOn(fs.promises, "chmod").mockImplementation(async (file, mode) => {
			await chmod(file, mode);
			if (typeof file !== "string" || !file.startsWith(`${box.yaml}.`) || !file.endsWith(".tmp")) return;
			const editor = Bun.spawnSync(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					'import * as fs from "node:fs"; const [file, text] = process.argv.slice(1); fs.writeFileSync(file + ".editor", text); fs.renameSync(file + ".editor", file);',
					box.yaml,
					external,
				],
				{ cwd: box.profile, env: { HOME: box.home } },
			);
			expect(editor.exitCode).toBe(0);
		});
		try {
			const result = await readOrEdit({ revision, id: ID, value: false });
			expect("error" in result && result.error).toBe("stale");
		} finally {
			hook.mockRestore();
		}
		expect(fs.readFileSync(box.yaml, "utf8")).toBe(external);
		expect(fs.readdirSync(box.profile).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	it("previews and applies a reset through an overlay that names the same global file", async () => {
		const box = fixture();
		fs.writeFileSync(box.yaml, "compaction:\n  enabled: false\n");
		const env = { PI_CONFIG_FILES: box.yaml };
		const first = snapshot(await request(box, false, '{"workspace":false}\n', env));
		expect(entry(first)).toMatchObject({ saved: false, value: false, source: "overlay", inherited: true });
		const result = await request(
			box,
			false,
			`${JSON.stringify({ workspace: false, edit: { revision: first.revision, id: ID } })}\n`,
			env,
		);
		expect(entry(result)).toMatchObject({ value: true, inherited: true, source: "default" });
		expect(entry(result)).not.toHaveProperty("saved");
		const native = await Settings.loadReadOnly({ agentDir: box.profile, cwd: box.profile, configFiles: [box.yaml] });
		expect(lookup(ID)?.get(native)).toBe(true);
	});

	it("rejects an edit that would put the reconciled YAML above the managed read limit", async () => {
		const box = fixture();
		const limit = 2 * 1024 * 1024;
		const prefix = "extra: ";
		const content = `${prefix}${"é".repeat((limit - prefix.length - 1) / 2)}\n`;
		fs.writeFileSync(box.yaml, content);
		const first = snapshot(await request(box, false, '{"workspace":false}\n'));
		expect(entry(first).kind).toBe("boolean");
		const result = await edit(box, false, first.revision, false);
		expect("error" in result && result.error).toBe("invalid");
		expect(fs.statSync(box.yaml).size).toBe(limit);
		expect(fs.readFileSync(box.yaml, "utf8") === content).toBe(true);
	});

	it("rejects a workspace dotenv link before reading settings", async () => {
		const box = fixture();
		const target = path.join(box.home, "outside.env");
		fs.writeFileSync(target, "PI_TEST=sentinel\n", { mode: 0o600 });
		fs.symlinkSync(target, path.join(box.project, ".env"));
		expect(await request(box, true, '{"workspace":true}\n')).toEqual({ error: "unavailable" });
	});

	it("rejects oversized input and unbound workspaces without creating settings", async () => {
		const box = fixture();
		expect(await request(box, false, `${" ".repeat(16384)}\n`)).toEqual({ error: "invalid" });
		expect(await request(box, true, '{"workspace":true}\n', { OMP_COMPANION_MANAGED_CONTEXT: "1:2:3:4" })).toEqual({
			error: "unavailable",
		});
		expect(fs.readdirSync(box.profile)).toEqual([]);
		expect(fs.readdirSync(box.project)).toEqual([]);
	});
});
