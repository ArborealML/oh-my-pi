import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import type { BundledExtension } from "../extensibility/extensions/bundled";

/** Publish a complete file without replacing an existing file or following a destination symlink. */
async function publish(file: string, source: string): Promise<void> {
	const temp = `${file}.${crypto.randomUUID()}.tmp`;
	const handle = await fs.open(temp, "wx", 0o600);
	try {
		try {
			await handle.writeFile(source);
		} finally {
			await handle.close();
		}
		await fs.link(temp, file);
	} finally {
		await fs.unlink(temp);
	}
}

/** No targets means list only. Validate the entire selection before activating any module. */
export async function installBundledExtensions(
	catalog: readonly BundledExtension[],
	agentDir: string,
	targets: readonly string[],
	dryRun: boolean,
) {
	if (!catalog.length) throw new Error("This build does not include bundled extensions.");
	const selected = targets.length
		? [...new Set(targets)].map(target => {
				const item = catalog.find(entry => entry.name === target);
				if (!item) throw new Error("Unknown bundled extension. Run omp install --bundled to list names.");
				return item;
			})
		: catalog;
	const dir = path.join(agentDir, "extensions");
	const entries = await fs.readdir(dir).catch((error: unknown) => {
		if (!isEnoent(error)) throw error;
		return [];
	});
	const plans = selected.map(({ name, description }) => {
		const existing = entries.find(entry => {
			const stem = entry.toLowerCase().replace(/\.(js|ts)$/, "");
			return stem === name || stem === `omp-${name}` || (name === "air" && stem === "pi-air");
		});
		const file = path.join(dir, existing ?? `${name}.js`);
		if (existing && targets.length) throw new Error(`An extension already exists at ${file}. No files changed.`);
		const action = existing ? "existing" : !targets.length ? "available" : dryRun ? "would install" : "installed";
		return { name, description, file, action };
	});
	if (targets.length && !dryRun) {
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		for (const [i, item] of selected.entries()) await publish(plans[i].file, item.source);
	}
	return plans;
}
