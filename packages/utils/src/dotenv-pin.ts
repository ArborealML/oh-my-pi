import * as os from "node:os";
import { getProjectDir, normalizePathForComparison } from "./dirs";

/** Project current when this module loads: where `process.env` got its dotenv values (Bun's autoload and `env`'s read). */
export const launchProjectDir = getProjectDir();
export const homeDir = os.homedir();

// A one-shot settings process binds its checked reader before loading env.ts.
// Ordinary CLI startup and child-shell filtering retain the default reader.
export let startupDotenvReader: ((file: string) => string | undefined) | undefined;

export function bindStartupDotenvReader(read: (file: string) => string | undefined): void {
	startupDotenvReader = read;
}

// A home launch makes the project `.env` the same file as `~/.env`. Pinning home here would treat every
// `~/.env` name as a project value and strip it from child shells, which every other launch lets through,
// so a home launch keeps the lazy pin: the project current at the first lookup.
let dotenvProjectDir: string | undefined =
	homeDir && normalizePathForComparison(launchProjectDir) === normalizePathForComparison(homeDir)
		? undefined
		: launchProjectDir;

/**
 * The project whose dotenv files child shells must not inherit: the launch
 * directory, whatever the project is switched to later. For a launch from the
 * home directory it is instead the project current at the first lookup.
 */
export function getDotenvProjectDir(): string {
	dotenvProjectDir ??= getProjectDir();
	return dotenvProjectDir;
}
