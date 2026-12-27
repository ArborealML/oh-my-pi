import * as path from "node:path";
import type { BundledExtension } from "../src/extensibility/extensions/bundled";

const manifest = path.resolve(import.meta.dir, "../src/extensibility/extensions/bundled.ts");

/** Bundle only the selected module graphs. OMP resolves host imports when it loads an installed extension. */
async function pack(name: string, description: string, entry: string, license: string): Promise<BundledExtension> {
	const build = await Bun.build({
		entrypoints: [entry],
		root: path.dirname(entry),
		target: "bun",
		format: "esm",
		packages: "external",
		env: "disable",
		// Omit Bun's source-location comments, which include the build machine's checkout paths.
		minify: { whitespace: true },
		banner: `/* ${name}\n${license} */`,
	});
	if (build.outputs.length !== 1 || build.outputs[0].kind !== "entry-point") {
		throw new Error(`Expected one standalone extension module for ${name}`);
	}
	return { name, description, source: await build.outputs[0].text() };
}

async function buildExtensions(root: string, air: string): Promise<string> {
	const license = await Bun.file(path.join(root, "omp-companion/LICENSE")).text();
	const airLicense = await Bun.file(path.join(root, "inference-router/LICENSE")).text();
	const modules = await Promise.all([
		pack(
			"auto-approve",
			"Model-backed tool approval and denial",
			path.join(root, "omp-auto-approve/index.ts"),
			license,
		),
		pack("ask-proxy", "Automatic answers to questions", path.join(root, "omp-ask-proxy/index.ts"), license),
		pack(
			"companion",
			"Linux hub management commands",
			path.join(root, "omp-companion/extensions/companion.ts"),
			license,
		),
		pack("air", "Local Arboreal Inference Router provider", path.join(air, "ohmypi.mjs"), airLicense),
	]);
	return `export const bundledExtensions = ${JSON.stringify(modules)};`;
}

// Keep the same sources across every target of a single release build.
let generated: Promise<string> | undefined;
export async function embeddedProfileExtensionFiles(): Promise<Record<string, string>> {
	const root = Bun.env.OMP_ARBOREAL_ROOT;
	const air = Bun.env.OMP_AIR_EXTENSION_DIR;
	if (!root && !air) return {};
	if (!root || !air) throw new Error("Set both OMP_ARBOREAL_ROOT and OMP_AIR_EXTENSION_DIR for an Arboreal build.");
	generated ??= buildExtensions(path.resolve(root), path.resolve(air));
	return { [manifest]: await generated };
}
