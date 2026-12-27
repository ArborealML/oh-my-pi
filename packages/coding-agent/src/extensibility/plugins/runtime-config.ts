import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { writeFileAtomically } from "../../utils/atomic-file";
import type { PluginRuntimeConfig } from "./types";

/** Normalizes persisted plugin runtime config across legacy lockfile shapes. */
export function normalizePluginRuntimeConfig(config: Partial<PluginRuntimeConfig>): PluginRuntimeConfig {
	return {
		plugins: config.plugins ?? {},
		settings: config.settings ?? {},
	};
}

export interface PluginRuntimeSnapshot {
	readonly path: string;
	readonly revision: string | undefined;
	readonly config: PluginRuntimeConfig;
}

function runtimeRevision(file: string): string | undefined {
	const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function assertRuntimeRevision(file: string, revision: string | undefined): void {
	if (runtimeRevision(file) !== revision) {
		throw new Error("Plugin settings changed on disk. Reload them and try again.");
	}
}

export async function readPluginRuntimeConfig(
	file: string,
	expected?: PluginRuntimeSnapshot,
): Promise<PluginRuntimeSnapshot> {
	const revision = runtimeRevision(file);
	if (expected && (expected.path !== file || expected.revision !== revision)) {
		throw new Error("Plugin settings changed on disk. Reload them and try again.");
	}
	const raw: Partial<PluginRuntimeConfig> = revision === undefined ? {} : await Bun.file(file).json();
	assertRuntimeRevision(file, revision);
	return { path: file, revision, config: { ...raw, ...normalizePluginRuntimeConfig(raw) } };
}

/**
 * Serialize runtime edits with the Companion using the runtime file's lock.
 * Give the mutator a fresh, detached document. Returning false skips publication.
 * A panel that already displayed a snapshot must not write over a newer edit.
 */
export async function updatePluginRuntimeConfig<T>(
	file: string,
	mutate: (config: PluginRuntimeConfig) => T | Promise<T>,
	expected?: PluginRuntimeSnapshot,
): Promise<{ snapshot: PluginRuntimeSnapshot; result: T }> {
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	return withFileLock(file, async () => {
		const snapshot = await readPluginRuntimeConfig(file, expected);
		const result = await mutate(snapshot.config);
		if (result === false) return { snapshot, result };
		// Keep credentials out of the old inode. Check again after staging so an external
		// replacement that did not take our advisory lock is caught before the rename.
		await writeFileAtomically(file, JSON.stringify(snapshot.config, null, 2), 0o600, () => {
			assertRuntimeRevision(file, snapshot.revision);
		});
		return { snapshot: { ...snapshot, revision: runtimeRevision(file) }, result };
	});
}
