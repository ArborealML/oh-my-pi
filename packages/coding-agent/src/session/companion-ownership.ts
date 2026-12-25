import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { getCompanionSessionsDir, getSessionsDir, resolveEquivalentPath } from "@oh-my-pi/pi-utils/dirs";

// Only stores the host opts in. Never enable or remove this directory while any
// writer is running in the store. Legacy writers do not participate.
export function ownershipRoot(profile = getSessionsDir()): string | undefined {
	const root = join(profile, ".companion-owners");
	const marker = lstatSync(root, { throwIfNoEntry: false });
	if (!marker) return undefined;
	if (!marker.isDirectory()) throw new Error("Invalid Companion ownership directory.");
	return root;
}

const PRIVATE_STORE_SUFFIX = sep + getCompanionSessionsDir("");

/** Identify a private store from a session path, even when a caller uses a symlink alias. */
export function privateCompanionStore(file: string): string | undefined {
	let candidate = resolveEquivalentPath(file, { throughMissing: true });
	while (candidate.length > 1) {
		if (candidate.endsWith(PRIVATE_STORE_SUFFIX) && ownershipRoot(candidate)) return candidate;
		const parent = dirname(candidate);
		if (parent === candidate) break;
		candidate = parent;
	}
}

// A local SQLite write transaction survives loss of the lease daemon and is released
// on process exit. Never unlink its backing file: a new inode would split the lock.
function ownerFile(root: string, id: string): string {
	const name = new Bun.CryptoHasher("sha256").update(id).digest("hex");
	return join(root, `${name}.sqlite`);
}

export function ownerBusy(root: string, id: string): boolean {
	if (!lstatSync(ownerFile(root, id), { throwIfNoEntry: false })) return false;
	using probe = reserveOwner(root, id);
	return probe === null;
}

export function reserveOwner(root: string, id: string): Database | null {
	const db = new Database(ownerFile(root, id));
	try {
		db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
		return db;
	} catch (error) {
		db.close();
		if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") return null;
		throw error;
	}
}
