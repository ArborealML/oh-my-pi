import type { CompanionSettingEntry, CompanionSettingValue, CompanionSettingsSnapshot } from "./companion-catalog";
import type { CompanionSettingsFiles } from "./companion-settings-files";

export interface ExtensionScope {
	profile: string;
	cwd: string;
	uid: bigint;
	gid: bigint;
	workspace: boolean;
	context: string;
	/** Reject if the approved scope, environment or any observed file changed before publication. */
	verify(): void;
}

export interface ExtensionInventory {
	scope: ExtensionScope;
	files: CompanionSettingsFiles;
	settings: CompanionSettingsSnapshot;
}

export interface ExtensionRow {
	entry: CompanionSettingEntry;
	/** Bind confirmation to an offered payload without sending the payload to the client. */
	revisionKey?: string;
	/** Recheck discovery membership only for switches, not installs that stage in the same folder. */
	modulesUnchanged?(): boolean;
	/** Resolved from the registered module, never from a client-provided list. */
	disabledList?: string[];
	/** A host-owned operation, resolved afresh under the profile lock. Never serialize this callback. */
	apply?(
		value: CompanionSettingValue | undefined,
	): Promise<"invalid" | "readonly" | "stale" | "unavailable" | undefined>;
}
