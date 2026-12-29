import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

it("persists only the approved tuning workspace at launch and after a live profile reload", async () => {
	using temp = TempDir.createSync("omp-tuning-workspace-");
	const home = temp.join("home");
	const profile = path.join(home, ".omp", "agent");
	const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, "../src", file));
	// The advisor stays locked for the life of the subprocess. Stop before opening the terminal or sending a turn.
	const script = `
		import assert from "node:assert/strict";
		import * as fs from "node:fs/promises";
		import * as path from "node:path";
		import { parseArgs } from ${source("cli/args.ts")};
		import { Settings } from ${source("config/settings.ts")};
		import { runRootCommand } from ${source("main.ts")};
		import { createAgentSession } from ${source("sdk.ts")};
		import { AuthStorage } from ${source("session/auth-storage.ts")};
		import { activateTuningAdvisor } from ${source("session/companion-tuning.ts")};
		import { cfgWorkspaceAdditionalDirectories } from ${source("session/context-settings.ts")};
		import { SessionManager } from ${source("session/session-manager.ts")};
		const root = process.cwd();
		const [cwd, first, second] = ["approved", "external", "added-later"].map(name => path.join(root, name));
		for (const dir of [cwd, first, second]) await fs.mkdir(dir);
		const agentDir = process.env.PI_CODING_AGENT_DIR;
		const config = path.join(agentDir, "config.yml");
		await Bun.write(config, Bun.YAML.stringify({ workspace: { additionalDirectories: [first] } }));
		await Bun.write(path.join(agentDir, "models.yml"), Bun.YAML.stringify({ providers: {
			"fixture-advisor": {
				baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", auth: "none", models: [{ id: "advisor" }],
			}
		} }));
		const settings = await Settings.loadIsolated({ cwd, agentDir });
		assert.deepEqual(cfgWorkspaceAdditionalDirectories.get(settings), [first]);
		activateTuningAdvisor({ mode: "tune", provider: "fixture-advisor", model: "advisor" });
		Object.defineProperty(process.stdin, "isTTY", { value: true });
		const manager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
		const authStorage = await AuthStorage.create(":memory:");
		const done = new Error("stop before the terminal starts");
		const args = ["--cwd", cwd, "--no-title"];
		try {
			await assert.rejects(runRootCommand(parseArgs(args), args, {
				settings, discoverAuthStorage: async () => authStorage,
				companionLaunch: {
					manager, resumed: false, bridge: { token: "fixture", port: undefined },
					matches: candidate => candidate === manager,
					ready: () => assert.fail("Fixture reached terminal readiness"),
					restart: () => assert.fail("Fixture reached terminal restart"),
				},
				createAgentSession: async options => {
					const { session } = await createAgentSession(options);
					try {
						const assertWorkspace = async () => {
							assert.deepEqual(manager.getAdditionalDirectories(), []);
							const rows = await Bun.file(manager.getSessionFile()).text();
							const header = JSON.parse(rows.split("\\n")[1]);
							assert.equal(header.cwd, cwd);
							assert.deepEqual(header.additionalDirectories ?? [], []);
						};
						await manager.ensureOnDisk();
						await assertWorkspace();
						await Bun.write(config, Bun.YAML.stringify({ workspace: { additionalDirectories: [first, second] } }));
						await settings.reloadFromDisk();
						assert.deepEqual(settings.underlyingValue(cfgWorkspaceAdditionalDirectories), [first, second]);
						await manager.flush();
						await assertWorkspace();
					} finally {
						await session.dispose();
					}
					throw done;
				},
			}), error => error === done);
		} finally {
			await manager.close();
			authStorage.close();
		}
		console.log("Checked tuning journal workspace");
		process.exit(0);
	`;
	const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", script], {
		cwd: temp.path(),
		env: {
			PATH: process.env.PATH,
			HOME: home,
			USERPROFILE: home,
			PI_CODING_AGENT_DIR: profile,
			PI_TEST_RUNTIME: "1",
			SystemRoot: process.env.SystemRoot,
			WINDIR: process.env.WINDIR,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(10_000),
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
	expect(stdout, stderr).toContain("Checked tuning journal workspace");
}, 12_000);
