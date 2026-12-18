import { Database } from "bun:sqlite";
import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgDevAutoqa } from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as reportIssue from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import {
	__awaitAutoQaRecordPipelineForTests,
	isReportIssueToolCall,
	flushGrievances,
	isAutoQaEnabled,
} from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import * as piUtils from "@oh-my-pi/pi-utils";
import { specialToolCommands } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { REPORT_ISSUE_COMMAND_NAME } from "@oh-my-pi/pi-coding-agent/tools/report-issue-command";

function openTempDb(): Database {
	const db = new Database(":memory:");
	db.run(`
		CREATE TABLE IF NOT EXISTS grievances (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			model TEXT NOT NULL,
			version TEXT NOT NULL,
			tool TEXT NOT NULL,
			report TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			pushed INTEGER NOT NULL DEFAULT 0,
			push_error TEXT,
			source TEXT
		);
	`);
	return db;
}

function pushSettings(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"dev.autoqa": true,
		// Consent is the push opt-in; `granted` is what `resolvePushConfig`
		// gates on (or `PI_AUTO_QA_PUSH=1` for headless overrides).
		"dev.autoqaConsent": "granted",
		"dev.autoqaPush.endpoint": "https://qa.example.com/grievances",
		...overrides,
	});
}

let originalPiAutoQa: string | undefined;

function restoreAutoQaEnv(): void {
	if (originalPiAutoQa === undefined) {
		delete Bun.env.PI_AUTO_QA;
		return;
	}
	Bun.env.PI_AUTO_QA = originalPiAutoQa;
}

/** Pin the home directory and login name the redaction reads. */
function stubIdentity(home: string, username: string): void {
	vi.spyOn(os, "homedir").mockReturnValue(home);
	vi.spyOn(os, "userInfo").mockReturnValue({ username, uid: 501, gid: 20, shell: "/bin/zsh", homedir: home });
}

it("keeps tool reports local even when an upload endpoint is configured", async () => {
	const settings = Settings.isolated({
		"dev.autoqa": true,
		"dev.autoqaConsent": "granted",
		"dev.autoqaPush.endpoint": "http://127.0.0.1:19692",
	});
	let requests = 0;
	const result = await flushGrievances(undefined, settings, {
		bypassConsent: true,
		fetch: async () => {
			requests++;
			return new Response(null, { status: 204 });
		},
	});
	expect(result).toMatchObject({ pushed: 0, skipped: true });
	expect(requests).toBe(0);
});

/** Find the report_issue tool among the session's special tool commands. */
function reportIssueTool(session: ToolSession): Tool {
	const tool = specialToolCommands(session).find(command => command.name === REPORT_ISSUE_COMMAND_NAME);
	if (!tool) throw new Error(`Missing ${REPORT_ISSUE_COMMAND_NAME} tool command`);
	return tool;
}

/** Run the report_issue tool command and return its result. */
async function runReportIssue(session: ToolSession, text: string) {
	return reportIssueTool(session).execute("report-issue-call", { report: text });
}

describe("report_issue tool command", () => {
	let db: Database;
	let pushEnv: string | undefined;

	beforeEach(() => {
		originalPiAutoQa = Bun.env.PI_AUTO_QA;
		Bun.env.PI_AUTO_QA = "1";
		pushEnv = Bun.env.PI_AUTO_QA_PUSH;
		delete Bun.env.PI_AUTO_QA_PUSH;
		stubIdentity("/home/omp-test-user", "omp-test-user");
		db = openTempDb();
		vi.spyOn(reportIssue, "openAutoQaDb").mockReturnValue(db);
	});

	afterEach(async () => {
		await __awaitAutoQaRecordPipelineForTests();
		vi.restoreAllMocks();
		reportIssue.setAutoQaConsentHandler(null);
		restoreAutoQaEnv();
		if (pushEnv === undefined) delete Bun.env.PI_AUTO_QA_PUSH;
		else Bun.env.PI_AUTO_QA_PUSH = pushEnv;
		db.close();
	});

	async function report(text: string, overrides?: Partial<ToolSession>) {
		const result = await runReportIssue(
			{ settings: pushSettings({ "dev.autoqaPush.endpoint": "" }), ...overrides } as ToolSession,
			text,
		);
		await __awaitAutoQaRecordPipelineForTests();
		return result;
	}

	function row() {
		return db
			.query<{ tool: string; report: string; source: string | null }, []>(
				"SELECT tool, report, source FROM grievances",
			)
			.get();
	}

	it.each([
		["read: selector dropped a line", "read", "selector dropped a line"],
		["grep\nreported a deleted file", "grep", "reported a deleted file"],
		["help://read/sources: start failed", "help://read/sources", "start failed"],
		[
			'write conflict://*: per-id content "2:\ttext" was read as a hashline prefix',
			"write conflict://*",
			'per-id content "2:\ttext" was read as a hashline prefix',
		],
	])("preserves the tool and report in %p", async (text, tool, expected) => {
		expect((await report(text)).content[0]).toMatchObject({ type: "text", text: "Noted, thanks!" });
		expect(row()).toMatchObject({ tool, report: expected });
	});

	it.each(["read agent://ReviewLifecycleLever returned an empty response", "just a vague sentence"])(
		"rejects %p without a report separator",
		async text => {
			await expect(report(text)).rejects.toThrow("Invalid report format");
		},
	);

	it("clamps a prose tool line for the collector but keeps it in the report", async () => {
		const prose = "éxcess prose ".repeat(16);
		await report(`${prose.trim()}\nglob unexpectedly threw`);
		const stored = row()!;
		expect(Buffer.byteLength(stored.tool)).toBeLessThanOrEqual(128);
		expect(prose.startsWith(stored.tool)).toBe(true);
		expect(stored.report).toBe(`${prose.trim()}\nglob unexpectedly threw`);
	});

	it.each([
		[
			"launchctl gui/501/com.will.agent in /Users/will/code (not /Users/willa)",
			"launchctl gui/501/com.<user>.agent in ~/code (not /Users/willa)",
		],
		["see /Users/will. Then ssh will@build-host", "see ~. Then ssh <user>@build-host"],
		[
			"transcript -Users-will-code/app/x.jsonl and /c/Users/will/AppData",
			"transcript -Users-<user>-code/app/x.jsonl and /c/Users/<user>/AppData",
		],
		[
			"Ask will. It will-do: will/max under ./will_modules/x and /srv/will/test",
			"Ask will. It will-do: will/max under ./will_modules/x and /srv/will/test",
		],
	])("redacts sensitive identity contexts in %p", async (text, expected) => {
		stubIdentity("/Users/will", "will");
		await report(`bash: ${text}`);
		expect(row()?.report).toBe(expected);
	});

	it.each([
		["read local://1.log:5-9 and local://plan.md", "read local://*** and local://***"],
		[
			"token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U expired",
			"token <secret> expired",
		],
		["cloned https://bot:hunter2@git.example.com/x", "cloned https://<credentials>@git.example.com/x"],
		["mailed jane.doe+qa@tenetx.ai twice", "mailed <email> twice"],
		["cloudId f1f051cc-9c4a-423d-9711-5debcdb24ad4 rejected", "cloudId <uuid> rejected"],
		["dig returned 203.0.113.7:8080", "dig returned <ip>:8080"],
		["bound 2001:db8::8a2e:370:7334", "bound <ip>"],
		["en0 ether a4:83:e7:1b:2c:3d", "en0 ether <mac>"],
		["folder 1z4kkfy1v_SHk3nMdovgcuzGTL56-s1Iw and lybuijivf3hdx4n4u9ahkupa", "folder <id> and <id>"],
		[
			"bun add zod@3.22.4 on 127.0.0.1:9333 at 10:15:30 via std::fs, utf8ToUtf16Converter, claude-opus-4-5-20251101",
			"bun add zod@3.22.4 on 127.0.0.1:9333 at 10:15:30 via std::fs, utf8ToUtf16Converter, claude-opus-4-5-20251101",
		],
	])("redacts identifiers in %p", async (text, expected) => {
		await report(`bash: ${text}`);
		expect(row()?.report).toBe(expected);
	});

	it("re-hides a configured secret the model quoted by its placeholder", async () => {
		const secret = "hunter2-correct-horse";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret, mode: "obfuscate" }], "k".repeat(43));
		await report(`bash: login with ${secret} failed`, { obfuscate: text => obfuscator.obfuscate(text) });
		const stored = row()!.report;
		expect(stored).not.toContain(secret);
		expect(obfuscator.deobfuscate(stored)).toBe(`login with ${secret} failed`);
	});

	it("redacts a Windows home written in another case", async () => {
		stubIdentity("C:\\Users\\Will", "Will");
		await report("read: c:\\users\\will\\secret.txt and C:/USERS/WILL/x and -users-will-proj");
		expect(row()?.report).toBe("~\\secret.txt and ~/x and -users-<user>-proj");
	});

	it("acknowledges but writes nothing while consent is unresolved", async () => {
		const result = await report("read: selector dropped a line", {
			settings: Settings.isolated({ "dev.autoqa": true }),
		});
		expect(result.content[0]).toMatchObject({ type: "text", text: "Noted, thanks!" });
		expect(row()).toBeNull();
	});

	it("shows the consent prompt the exact grievance it stores", async () => {
		const handler = vi.fn(async (_grievance: reportIssue.AutoQaGrievance) => true);
		reportIssue.setAutoQaConsentHandler(handler);
		await report("read: selector dropped a line", {
			settings: Settings.isolated({ "dev.autoqa": true, "dev.autoqaPush.endpoint": "" }),
			getActiveModelString: () => "anthropic/test-model",
		});
		const stored = db
			.query<{ model: string; version: string; tool: string; report: string; source: string }, []>(
				"SELECT model, version, tool, report, source FROM grievances",
			)
			.get();
		expect(handler).toHaveBeenCalledTimes(1);
		expect(handler.mock.calls[0]?.[0]).toEqual({ ...stored! });
		expect(stored).toMatchObject({ tool: "read", report: "selector dropped a line", model: "anthropic/test-model" });
	});

	it("tags MCP reports with the server", async () => {
		const name = "mcp__linear__search";
		await report(`${name}: returned stale issues`, {
			getToolByName: tool =>
				tool === name ? ({ name, mcpServerName: "linear" } as unknown as AgentTool) : undefined,
		});
		expect(row()?.source).toBe("mcp:linear");
	});
});

describe("isReportIssueToolCall", () => {
	it("detects direct and shell report_issue calls only", () => {
		expect(isReportIssueToolCall({ name: "report_issue" })).toBe(true);
		expect(isReportIssueToolCall({ name: "bash", arguments: { command: "report_issue something went wrong" } })).toBe(
			true,
		);
		expect(isReportIssueToolCall({ name: "resolve" })).toBe(false);
		expect(isReportIssueToolCall({ name: "bash", arguments: { command: "echo report_issue" } })).toBe(false);
		expect(isReportIssueToolCall({ name: "bash" })).toBe(false);
	});
});
