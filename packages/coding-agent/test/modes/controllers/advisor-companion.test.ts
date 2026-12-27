import { beforeAll, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { loadWatchdogConfigFile, saveWatchdogConfigFile } from "../../../src/advisor/config";
import { Settings } from "../../../src/config/settings";
import { commandOutput } from "../../../src/modes/command-output";
import { overlayEvent, overlayRows } from "../../../src/modes/companion-overlay";
import { CommandController } from "../../../src/modes/controllers/command-controller";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import type { AdvisorStats } from "../../../src/session/session-advisors";
import { SessionManager } from "../../../src/session/session-manager";
import type { Shell } from "../../../src/ui/shell/shell";
import { initTheme } from "../../../src/ui/theme/service";
import { type ContextOverrides, createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { until } from "../../helpers/tcodingagen21";

beforeAll(() => initTheme());

async function attached(overrides: ContextOverrides) {
	const ctx = createInteractiveModeContext({ ...overrides, settings: Settings.isolated() });
	const driver = memoryTerminal({ columns: 80, rows: 16 });
	await ctx.shell.start({ native: false, theme: currentTheme, driver: driver.options });
	return { ctx, [Symbol.asyncDispose]: () => ctx.shell.stop() };
}

const submit = {
	verify() {},
	publish() {},
};

function frame(shell: Shell) {
	const projection = shell.projectOverlay(320, 160);
	if (!projection) throw new Error("No projected advisor dialog");
	const { lines } = overlayRows(projection, text => text)!;
	const dialog = { id: "test", cols: projection.columns, lines };
	const input = (key: string, x = 0, y = 0) => overlayEvent({ op: "dialog", target: dialog.id, key, x, y }, dialog);
	const clickAt = (x: number, y: number) => expect(projection.dispatch(input("click", x, y)!)).toBe(true);
	return {
		lines,
		clickAt,
		text: lines.join("\n"),
		input,
		press(key: string) {
			expect(projection.dispatch(input(key)!)).toBe(true);
		},
		click(label: string) {
			const row = lines.findIndex(line => line.includes(label));
			expect(row).toBeGreaterThanOrEqual(0);
			clickAt(4, row);
		},
	};
}

const emptyStats: AdvisorStats = {
	configured: false,
	active: false,
	contextWindow: 0,
	contextTokens: 0,
	tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	cost: 0,
	messages: { user: 0, assistant: 0, total: 0 },
	advisors: [],
};

it("projects even a short advisor status report from an attached terminal and closes it remotely", async () => {
	await using app = await attached({ commandReportRows: () => 100, session: { getAdvisorStats: () => emptyStats } });
	const command = new CommandController(app.ctx);
	await command.handleAdvisorStatusCommand();
	expect(app.ctx.shell.overlays.open()).toBe(false);

	await commandOutput.run(submit, () => command.handleAdvisorStatusCommand());
	const report = frame(app.ctx.shell);
	expect(report.text).toContain("Advisor is disabled.");
	report.press("escape");
	expect(app.ctx.shell.overlays.open()).toBe(false);
});

it("edits and saves advisor settings by projected clicks and keys without exposing instructions", async () => {
	using directory = TempDir.createSync("omp-advisor-companion-");
	const file = directory.join("WATCHDOG.yml");
	const instructions = "private checklist used only by the advisor";
	const personalInstructions = "private reviewer notes used only by this advisor";
	await saveWatchdogConfigFile(file, {
		instructions,
		advisors: [
			{ name: "Reviewer", instructions: personalInstructions },
			...Array.from({ length: 12 }, (_, i) => ({ name: `Extra ${i}` })),
		],
	});
	const models = ["candidate-a", "candidate-b"].map(id =>
		buildModel({
			id,
			name: id,
			api: "ollama-chat",
			provider: "ollama",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10_000,
			maxTokens: 1_000,
		}),
	);
	await using app = await attached({
		sessionManager: SessionManager.inMemory(directory.path()),
		session: {
			modelRegistry: { getAvailable: () => models },
			scopedModels: [],
			getAdvisorStats: () => emptyStats,
			getAdvisorAvailableToolNames: () => ["read", "grep", "glob"],
			reloadAdvisorConfigs: async () => ({ count: 0, warnings: [] }),
		},
	});
	const { shell } = app.ctx;
	commandOutput.run(submit, () => new SelectorController(app.ctx).showAdvisorConfigure());
	await until(() => shell.overlays.open(), "Advisor configuration did not open", 1_000);
	const roster = frame(shell);
	expect(roster.text).not.toContain(instructions);
	expect(roster.text).not.toContain(personalInstructions);
	expect(roster.text).toContain("Enter / click Select");
	expect(roster.input("text:private input")).toBeUndefined();
	roster.click("Reviewer");
	const detail = frame(shell);
	expect(detail.text).not.toContain("Instructions");
	detail.click("Model");
	const picker = frame(shell);
	expect(picker.text).toContain("Available models");
	picker.click("candidate-b");
	frame(shell).press("enter");
	frame(shell).click("Review interval");
	frame(shell).click("Increase by 1");
	frame(shell).click("Use interval 2");
	frame(shell).press("escape");
	frame(shell).press("pageDown");
	frame(shell).press("pageDown");
	frame(shell).click("Save & apply");
	await until(() => frame(shell).text.includes("Saved and applied."), "Save did not finish", 1_000);
	const saved = await loadWatchdogConfigFile(file);
	expect(saved.instructions).toBe(instructions);
	expect(saved.advisors[0]).toMatchObject({
		name: "Reviewer",
		instructions: personalInstructions,
		model: "ollama/candidate-b",
		reviewInterval: 2,
	});
	frame(shell).press("home");
	frame(shell).click("Reviewer");
	frame(shell).click("Enabled");
	frame(shell).press("escape");
	frame(shell).press("pageDown");
	frame(shell).press("pageDown");
	frame(shell).click("Save & apply");
	await until(() => frame(shell).text.includes("Saved and applied."), "Second save did not finish", 1_000);
	expect((await loadWatchdogConfigFile(file)).advisors[0]?.enabled).toBe(false);
	frame(shell).press("escape");
	expect(shell.overlays.open()).toBe(false);
});

async function openConfig(directory: TempDir) {
	const app = await attached({
		sessionManager: SessionManager.inMemory(directory.path()),
		session: {
			modelRegistry: { getAvailable: () => [] },
			scopedModels: [],
			getAdvisorStats: () => emptyStats,
			getAdvisorAvailableToolNames: () => [],
			reloadAdvisorConfigs: async () => ({ count: 0, warnings: [] }),
		},
	});
	const { shell } = app.ctx;
	try {
		commandOutput.run(submit, () => new SelectorController(app.ctx).showAdvisorConfigure());
		await until(() => shell.overlays.open(), "Advisor configuration did not open", 1_000);
		return app;
	} catch (err) {
		await app[Symbol.asyncDispose]();
		throw err;
	}
}

it("does not save when a projected click lands on the divider below an overflowing advisor roster", async () => {
	using directory = TempDir.createSync("omp-advisor-companion-overflow-");
	const file = directory.join("WATCHDOG.yml");
	const original = `# Do not rewrite from a divider click.\nadvisors:\n${Array.from(
		{ length: 10 },
		(_, i) => `  - name: Reviewer ${i}\n`,
	).join("")}`;
	await Bun.write(file, original);
	await using app = await openConfig(directory);
	const { shell } = app.ctx;
	const roster = frame(shell);
	expect(roster.text).not.toContain("Save & apply");
	expect(roster.lines[13]?.[4]).toBe(currentTheme().symbols.box.horizontal);
	roster.clickAt(4, 13);
	frame(shell).click("Reviewer 0");
	expect(frame(shell).text).toContain("Enabled");
	expect(await Bun.file(file).text()).toBe(original);
});

it.each([
	{
		label: "the loaded file changed",
		initialName: "WATCHDOG.yml",
		external: "instructions: private instructions updated outside the dialog\nadvisors:\n  - name: Reviewer\n",
	},
	{
		label: "a malformed .yml shadows the loaded .yaml",
		initialName: "WATCHDOG.yaml",
		external: "advisors:\n  - name: [private malformed entry\n",
	},
])("does not save projected advisor edits when $label", async ({ initialName, external }) => {
	using directory = TempDir.createSync("omp-advisor-companion-stale-");
	const initial = directory.join(initialName);
	const target = directory.join("WATCHDOG.yml");
	const original = "instructions: private original instructions\nadvisors:\n  - name: Reviewer\n";
	await Bun.write(initial, original);
	await using app = await openConfig(directory);
	const { shell } = app.ctx;
	frame(shell).click("Reviewer");
	frame(shell).click("Enabled");
	frame(shell).press("escape");
	await Bun.write(target, external);
	frame(shell).click("Save & apply");
	await until(
		() => {
			const preview = frame(shell)
				.lines.map(row => row.split(/[│|]/u)[2]?.trim())
				.join(" ");
			return /file changed|Saved and applied\./i.test(preview);
		},
		"Save did not report a result",
		1_000,
	);
	expect(await Bun.file(target).text()).toBe(external);
	if (initial !== target) expect(await Bun.file(initial).text()).toBe(original);
	expect(frame(shell).text).not.toContain("Saved and applied.");
	expect(frame(shell).text).not.toContain("private");
});

it("leaves malformed advisor files untouched and shows no raw YAML diagnostics remotely", async () => {
	using directory = TempDir.createSync("omp-advisor-companion-invalid-");
	const file = directory.join("WATCHDOG.yml");
	const malformed = "advisors:\n  - name: [private malformed entry\n";
	await Bun.write(file, malformed);
	await using app = await attached({
		sessionManager: SessionManager.inMemory(directory.path()),
		session: {
			modelRegistry: { getAvailable: () => [] },
			scopedModels: [],
			getAdvisorStats: () => emptyStats,
			getAdvisorAvailableToolNames: () => [],
		},
	});
	const { shell } = app.ctx;
	commandOutput.run(submit, () => new SelectorController(app.ctx).showAdvisorConfigure());
	await until(() => shell.overlays.open(), "Advisor configuration did not open", 1_000);
	const current = frame(shell);
	expect(current.text).not.toContain("private malformed entry");
	current.click("Save & apply");
	// Read the preview without interleaving the sidebar between wrapped lines.
	await until(
		() => {
			const preview = frame(shell)
				.text.split("\n")
				.map(row => row.split(/[│|]/u)[2]?.trim())
				.join(" ");
			return preview.includes("Open the terminal to repair this file before saving.");
		},
		"No visible repair notice",
		1_000,
	);
	expect(await Bun.file(file).text()).toBe(malformed);
});
