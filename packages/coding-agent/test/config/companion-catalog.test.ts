import { describe, expect, it } from "bun:test";
import {
	buildCompanionSettingsEntries,
	type CompanionSettingsSnapshot,
	validateCompanionSettingsEdit,
} from "@oh-my-pi/pi-coding-agent/config/companion-catalog";

interface SettingFixture {
	effective?: unknown;
	saved?: unknown;
	inherited?: unknown;
	source?: string;
	editReason?: string;
}

function snapshot(values: Readonly<Record<string, SettingFixture>>): CompanionSettingsSnapshot {
	return {
		get: (id, layer) => values[id]?.[layer],
		source: id => values[id]?.source ?? "default",
		editReason: id => values[id]?.editReason,
	};
}

describe("companion settings catalog", () => {
	it("keeps secrets, unclassified strings, paths, and structured values out of all projected layers", () => {
		const privateIds = ["live.apiKey", "live.endpoint", "mnemopi.dbPath", "theme.dark", "extensions", "modelRoles"];
		const config: CompanionSettingsSnapshot = {
			...snapshot({}),
			get: id => {
				if (privateIds.includes(id)) throw new Error(`Catalog inspected a private setting: ${id}`);
				return undefined;
			},
			source: id => (privateIds.includes(id) ? "https://user:secret@example.invalid" : "default"),
		};
		const entries = buildCompanionSettingsEntries(config, false);
		for (const id of privateIds) {
			const entry = entries.find(item => item.id === id);
			expect(entry).toMatchObject({ kind: "readonly", source: "unavailable", reason: expect.any(String) });
			expect(entry).not.toHaveProperty("value");
			expect(entry).not.toHaveProperty("saved");
			expect(entry).not.toHaveProperty("inherited");
			expect(entry).not.toHaveProperty("options");
			expect(validateCompanionSettingsEdit(config, false, id)).toBe("readonly");
			expect(validateCompanionSettingsEdit(config, true, id, "attacker-input")).toBe("readonly");
		}
		expect(entries.find(entry => entry.id === "live.endpoint")).toMatchObject({
			group: "Providers / Services",
			label: "Live Endpoint",
		});
		expect(entries.find(entry => entry.id === "extensions")).toMatchObject({
			group: "Tools / Extensions",
			description: expect.stringContaining("Extension paths"),
		});
	});

	it("distinguishes a saved false and the inherited value from the effective environment override", () => {
		const config = snapshot({
			"edit.fuzzyMatch": { effective: true, saved: false, inherited: true, source: "env" },
		});
		const entry = buildCompanionSettingsEntries(config, true).find(item => item.id === "edit.fuzzyMatch");
		expect(entry).toMatchObject({ kind: "boolean", value: true, saved: false, inherited: true, source: "env" });
		expect(validateCompanionSettingsEdit(config, true, "edit.fuzzyMatch")).toBeUndefined();
		expect(validateCompanionSettingsEdit(config, true, "edit.fuzzyMatch", "false")).toBe("invalid");
	});

	it("projects schema choices and rejects invalid scalars without echoing values or validator diagnostics", () => {
		const canary = "https://user:secret@example.invalid";
		const config = snapshot({
			"live.voice": { effective: canary, saved: "fathom", inherited: "vale", source: canary },
			"tui.maxFps": { effective: 30, saved: 121, inherited: 15, source: "default" },
		});
		const entries = buildCompanionSettingsEntries(config, false);
		const voice = entries.find(entry => entry.id === "live.voice");
		expect(voice).toMatchObject({
			kind: "enum",
			source: "unavailable",
			saved: "fathom",
			inherited: "vale",
			options: expect.arrayContaining(["fathom", "vale"]),
		});
		expect(voice).not.toHaveProperty("value");
		const fps = entries.find(entry => entry.id === "tui.maxFps");
		expect(fps).toMatchObject({ kind: "number", value: 30, inherited: 15 });
		expect(fps).not.toHaveProperty("saved");
		expect(JSON.stringify(entries)).not.toContain(canary);
		expect(validateCompanionSettingsEdit(config, false, "live.voice", canary)).toBe("invalid");
		expect(validateCompanionSettingsEdit(config, false, "live.voice", "vale")).toBeUndefined();
		for (const value of ["120", canary, null, 0, 121, 30.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(validateCompanionSettingsEdit(config, false, "tui.maxFps", value)).toBe("invalid");
		}
		expect(validateCompanionSettingsEdit(config, false, "tui.maxFps", 120)).toBeUndefined();
		expect(validateCompanionSettingsEdit(config, false, "__proto__", true)).toBe("invalid");
	});

	it("uses effective prerequisites for both conditional rows and writes, including reset", () => {
		const usageRows = (enabled: boolean, items: string[]) =>
			snapshot({
				"display.usage.enabled": { effective: enabled, saved: !enabled, source: "env" },
				"display.usage.items": { effective: items },
				"display.stepSummaries": { effective: true, saved: true, inherited: false, source: "project" },
			});
		const id = "display.stepSummaries";
		for (const config of [usageRows(false, ["request.cost"]), usageRows(true, ["turn.cost", "request.unknown"])]) {
			const entry = buildCompanionSettingsEntries(config, true).find(item => item.id === id);
			expect(entry).toMatchObject({
				kind: "readonly",
				saved: true,
				inherited: false,
				source: "project",
				reason: expect.stringContaining("request usage item"),
			});
			expect(validateCompanionSettingsEdit(config, true, id)).toBe("unavailable");
			expect(validateCompanionSettingsEdit(config, true, id, false)).toBe("unavailable");
		}
		const config = usageRows(true, ["request.cost"]);
		expect(buildCompanionSettingsEntries(config, true).find(item => item.id === id)).toMatchObject({
			kind: "boolean",
		});
		expect(validateCompanionSettingsEdit(config, true, id, false)).toBeUndefined();
	});

	it("keeps operator-only and separately resolved preferences out of workspace edits", () => {
		const config = snapshot({
			"lsp.projectConfig": { effective: false, saved: false, inherited: true, source: "global" },
			"auth.encrypt": { effective: true, source: "project" },
			"tools.approvalMode": { effective: "write", source: "global" },
		});
		const global = buildCompanionSettingsEntries(config, false);
		expect(global.find(item => item.id === "lsp.projectConfig")).toMatchObject({ kind: "boolean", value: false });
		expect(validateCompanionSettingsEdit(config, false, "lsp.projectConfig", true)).toBeUndefined();
		const workspace = buildCompanionSettingsEntries(config, true);
		const lsp = workspace.find(item => item.id === "lsp.projectConfig");
		expect(lsp).toMatchObject({ kind: "readonly", source: "unavailable", reason: expect.stringContaining("host") });
		expect(lsp).not.toHaveProperty("value");
		expect(validateCompanionSettingsEdit(config, true, "lsp.projectConfig")).toBe("readonly");
		const encrypt = workspace.find(item => item.id === "auth.encrypt");
		expect(encrypt).toMatchObject({ kind: "readonly", source: "unavailable" });
		expect(encrypt).not.toHaveProperty("value");
		expect(validateCompanionSettingsEdit(config, false, "tools.approvalMode", "yolo")).toBe("readonly");
	});

	const scopes = [
		["host", false],
		["workspace", true],
	] as const;
	const consentSettings = [
		"codexResets.autoRedeem5h",
		"codexResets.autoRedeemWeekly",
		"claudeResets.autoRedeem5h",
		"claudeResets.autoRedeemWeekly",
		"claudeResets.autoRedeemFable",
	];

	describe.each(scopes)("%s scope", (_scope, workspace) => {
		it.each(consentSettings)("requires host consent for setting or resetting %s", id => {
			const config = snapshot({ [id]: { effective: "no", saved: "no", inherited: "yes" } });
			expect({
				set: validateCompanionSettingsEdit(config, workspace, id, "yes"),
				reset: validateCompanionSettingsEdit(config, workspace, id),
			}).toEqual({ set: "readonly", reset: "readonly" });
			expect(buildCompanionSettingsEntries(config, workspace).find(entry => entry.id === id)).toMatchObject({
				kind: "readonly",
				value: "no",
				reason: expect.stringContaining("host"),
			});
		});

		it.each([
			["live.voice", "private-tenant-voice", "fathom"],
			["spotlight.model", "private-ranker/version", "whiskers-latest"],
			["wait.idleTimeout", "90s", "1m"],
		])("protects the hidden saved choice for %s, even when a visible choice wins", (id, saved, choice) => {
			const config = snapshot({ [id]: { effective: choice, saved, inherited: choice, source: "overlay" } });
			const entry = buildCompanionSettingsEntries(config, workspace).find(item => item.id === id);
			expect(entry).not.toHaveProperty("saved");
			expect(JSON.stringify(entry)).not.toContain(saved);
			expect({
				kind: entry?.kind,
				set: validateCompanionSettingsEdit(config, workspace, id, choice),
				reset: validateCompanionSettingsEdit(config, workspace, id),
			}).toEqual({ kind: "readonly", set: "readonly", reset: "readonly" });
			expect(entry).toMatchObject({
				value: choice,
				inherited: choice,
				reason: expect.stringContaining("host"),
			});
			const absent = snapshot({ [id]: { effective: saved, inherited: saved } });
			expect(validateCompanionSettingsEdit(absent, workspace, id, choice)).toBeUndefined();
		});
	});

	it("provides metadata when the snapshot cannot be read and blocks unsafe field rewrites", () => {
		const blocked = "This profile uses a legacy format. Open OMP on the host first.";
		const read = () => {
			throw new Error("Catalog accessed an unavailable snapshot");
		};
		const entries = buildCompanionSettingsEntries({ get: read, source: read, editReason: read }, false, blocked);
		expect(entries.find(entry => entry.id === "tui.maxFps")).toMatchObject({
			kind: "readonly",
			label: "Max Frames Per Second",
			source: "unavailable",
			reason: blocked,
		});
		const config = snapshot({ "tui.maxFps": { effective: 30, editReason: blocked } });
		expect(buildCompanionSettingsEntries(config, false).find(entry => entry.id === "tui.maxFps")).toMatchObject({
			kind: "readonly",
			value: 30,
			reason: blocked,
		});
		expect(validateCompanionSettingsEdit(config, false, "tui.maxFps", 50)).toBe("readonly");
		expect(validateCompanionSettingsEdit(config, false, "tui.maxFps")).toBe("readonly");
	});
});
