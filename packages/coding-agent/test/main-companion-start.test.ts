import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

it("uses the exact approved model and effort without changing later prompt-only starts", async () => {
	using temp = TempDir.createSync("omp-companion-start-");
	const home = temp.join("home");
	const profile = path.join(home, ".omp", "agent");
	const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, "../src", file));
	const script = `
		import assert from "node:assert/strict";
		import * as path from "node:path";
		import { parseArgs } from ${source("cli/args.ts")};
		import { Settings } from ${source("config/settings.ts")};
		import { runRootCommand } from ${source("main.ts")};
		import { createAgentSession } from ${source("sdk.ts")};
		import { AuthStorage } from ${source("session/auth-storage.ts")};
		import { SessionManager } from ${source("session/session-manager.ts")};
		import { cfgDefaultThinkingLevel } from ${source("session/settings.ts")};
		const fallback = "companion-fixture/default";
		const requested = "companion-fixture/org/model:high";
		await Bun.write(path.join(process.env.PI_CODING_AGENT_DIR, "models.yml"), Bun.YAML.stringify({ providers: {
			"companion-fixture": {
				baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", auth: "none", models: [
					{ id: "default", reasoning: true, thinking: { mode: "effort", efforts: ["low"] } },
					{ id: "org/model:high", reasoning: true, thinking: { mode: "effort", efforts: ["low", "high"], defaultLevel: "low" } },
				],
			},
		} }));
		const settings = Settings.isolated({
			modelRoles: { default: fallback + ":low" }, enabledModels: [fallback], defaultThinkingLevel: "low",
			retry: { enabled: false, modelFallback: false }, compaction: { enabled: false },
			marketplace: { autoUpdate: "off" }, telemetry: { otlpExportEnabled: false },
		});
		Object.defineProperty(process.stdin, "isTTY", { value: true });
		async function startup(selection, expectedModel, expectedEffort) {
			const manager = SessionManager.inMemory(process.cwd());
			const authStorage = await AuthStorage.create(":memory:");
			const stop = new Error("stop before opening the terminal");
			try {
				await runRootCommand(parseArgs([]), [], {
					settings, discoverAuthStorage: async () => authStorage,
					companionLaunch: {
						manager, resumed: false, bridge: { token: "fixture", port: undefined },
						approvedStart: {
							prompt: "Inspect the build",
							selection: selection && { ...selection, refuse: message => { throw new Error(message); } },
							waitForAcceptance: () => assert.fail("Fixture reached prompt admission"),
							dispatched: () => assert.fail("Fixture dispatched a prompt"),
							admit: () => assert.fail("Fixture admitted a prompt"),
						},
						matches: actual => actual === manager,
						ready: () => assert.fail("Fixture reached terminal readiness"),
						restart: () => assert.fail("Fixture reached terminal restart"),
					},
					createAgentSession: async options => {
						const { session } = await createAgentSession(options);
						try {
							assert.equal(session.model?.provider + "/" + session.model?.id, expectedModel);
							assert.equal(session.configuredThinkingLevel(), expectedEffort);
							assert.equal(session.thinkingLevel, expectedEffort);
						} finally {
							await session.dispose();
						}
						throw stop;
					},
				});
			} catch (error) {
				if (error !== stop) throw error;
				return;
			} finally {
				await manager.close();
				authStorage.close();
			}
			assert.fail("Startup returned without creating the session");
		}
		await startup({ model: requested, effort: "high" }, requested, "high");
		await assert.rejects(startup({ model: "companion-fixture/org/model", effort: "high" }), /approved model is unavailable/);
		await assert.rejects(startup({ model: requested, effort: "max" }), /approved effort is unavailable/);
		assert.equal(settings.getModelRole("default"), fallback + ":low");
		assert.equal(cfgDefaultThinkingLevel.get(settings), "low");
		await startup(undefined, fallback, "low");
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
}, 12_000);
