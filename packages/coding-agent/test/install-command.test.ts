import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { resolveCliArgv } from "@oh-my-pi/pi-coding-agent/cli-commands";
import { installBundledExtensions } from "@oh-my-pi/pi-coding-agent/cli/bundled-extensions";
import { looksLikeLocalPath } from "@oh-my-pi/pi-coding-agent/commands/install";
import { TempDir } from "@oh-my-pi/pi-utils";

test("routes install to management rather than treating it as a model prompt (#1496)", () => {
	expect(resolveCliArgv(["install", "./my-extension"])).toEqual({ argv: ["install", "./my-extension"] });
	expect(resolveCliArgv(["extensions"])).toEqual({ error: expect.stringContaining("is not a management command") });
	expect(resolveCliArgv(["extensions", "are", "not", "loading"])).toEqual({
		argv: ["launch", "extensions", "are", "not", "loading"],
	});
	expect(resolveCliArgv(["launch", "extensions"])).toEqual({ argv: ["launch", "extensions"] });
});

test.each([
	["./my-extension", true],
	["../sibling", true],
	[".", true],
	["/usr/local/share/ext", true],
	["~/extensions/foo", true],
	["C:\\extensions\\foo", true],
	["D:/extensions/foo", true],
	["@oh-my-pi/exa", false],
	["my-pkg@1.2.3", false],
	["name@marketplace", false],
])("classifies %s for local linking or installation", (spec, local) => {
	using dir = TempDir.createSync("omp-install-");
	expect(looksLikeLocalPath(spec, dir.path())).toBe(local);
});

test("only treats a bare name as local if its directory exists", async () => {
	using dir = TempDir.createSync("omp-install-");
	await fs.mkdir(dir.join("vendored-ext"));
	expect(looksLikeLocalPath("vendored-ext", dir.path())).toBe(true);
	expect(looksLikeLocalPath("missing-pkg", dir.path())).toBe(false);
});

const catalog = [
	{ name: "companion", description: "Hub", source: "export default function companion() {}" },
	{ name: "air", description: "Router", source: "export default function air() {}" },
];

test("listing and previews are inert; installing one module does not activate others or touch settings", async () => {
	using dir = TempDir.createSync("omp-offline-");
	await fs.writeFile(dir.join("config.yml"), "disabledExtensions: [extension-module:air]");
	const list = await installBundledExtensions(catalog, dir.path(), [], false);
	expect(list.map(item => item.name)).toEqual(["companion", "air"]);
	expect(JSON.stringify(list)).not.toContain("export default");
	await installBundledExtensions(catalog, dir.path(), ["air"], true);
	expect(await fs.readdir(dir.path())).toEqual(["config.yml"]);
	await installBundledExtensions(catalog, dir.path(), ["air", "air"], false);
	expect(await fs.readdir(dir.join("extensions"))).toEqual(["air.js"]);
	expect(await Bun.file(dir.join("extensions/air.js")).text()).toBe(catalog[1].source);
	expect(await Bun.file(dir.join("config.yml")).text()).toBe("disabledExtensions: [extension-module:air]");
});

test.each(["air.ts", "air.js", "pi-air", "omp-air"])(
	"preserves an existing %s before installing a batch",
	async entry => {
		using dir = TempDir.createSync("omp-offline-");
		await fs.mkdir(dir.join("extensions"));
		const file = dir.join("extensions", entry);
		if (entry.includes(".")) await fs.writeFile(file, "existing");
		else await fs.mkdir(file);
		await expect(installBundledExtensions(catalog, dir.path(), ["companion", "air"], false)).rejects.toThrow(
			"already exists",
		);
		expect(await fs.readdir(dir.join("extensions"))).toEqual([entry]);
		if (entry.includes(".")) expect(await Bun.file(file).text()).toBe("existing");
	},
);

test("a non-catalog target cannot install a preceding module or escape the profile", async () => {
	using dir = TempDir.createSync("omp-offline-");
	await expect(installBundledExtensions(catalog, dir.path(), ["air", "../outside"], false)).rejects.toThrow(
		"Unknown bundled",
	);
	expect(await fs.readdir(dir.path())).toEqual([]);
});
