import * as fs from "node:fs";
import { compareVersions, getCodexClientVersionPath } from "@oh-my-pi/pi-utils";
import { CODEX_CLIENT_VERSION } from "./codex";

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

interface VersionRecord {
	version: string;
	checkedAt: number;
}

let resolvedVersion: string | null = null;

function newerOf(candidate: string | undefined): string {
	if (!candidate || !SEMVER_PATTERN.test(candidate)) return CODEX_CLIENT_VERSION;
	return compareVersions(candidate, CODEX_CLIENT_VERSION) > 0 ? candidate : CODEX_CLIENT_VERSION;
}

function readRecord(): VersionRecord | null {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(getCodexClientVersionPath(), "utf-8"));
		if (typeof parsed !== "object" || parsed === null) return null;
		const version = Reflect.get(parsed, "version");
		const checkedAt = Reflect.get(parsed, "checkedAt");
		if (typeof version !== "string" || typeof checkedAt !== "number") return null;
		return { version, checkedAt };
	} catch {
		return null;
	}
}

/**
 * Codex client version to present on the wire and to key the model cache:
 * `PI_AI_CODEX_CLIENT_VERSION` → cached version on disk (when newer
 * than the pin) → {@link CODEX_CLIENT_VERSION}. Stable for the life of the process.
 */
export function getCodexClientVersion(): string {
	const override = process.env.PI_AI_CODEX_CLIENT_VERSION;
	if (override) return override;
	if (resolvedVersion !== null) return resolvedVersion;
	const record = process.env.NODE_ENV === "test" ? null : readRecord();
	resolvedVersion = newerOf(record?.version);
	return resolvedVersion;
}

/** Test-only: let the next read pick up a changed local cache. */
export function __resetCodexClientVersionCacheForTests(): void {
	resolvedVersion = null;
}
