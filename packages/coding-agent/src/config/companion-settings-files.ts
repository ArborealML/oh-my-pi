import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";

export const MAX_COMPANION_SETTINGS_BYTES = 2 * 1024 * 1024;
const MAX_DATABASE_BYTES = 8 * 1024 * 1024;

function identity(stat: fs.BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.uid}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** The managed endpoint only reads owned, canonical files, never links, pipes or devices. */
export class CompanionSettingsFiles {
	#observed = new Map<string, string | undefined>();
	#directories = new Map<string, string | undefined>();

	constructor(
		readonly uid: bigint,
		readonly gid: bigint,
	) {}

	#stat(file: string): fs.BigIntStats | undefined {
		return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	}

	directory(dir: string): void {
		const stat = this.#stat(dir);
		if (
			stat &&
			(!stat.isDirectory() ||
				stat.uid !== this.uid ||
				(stat.mode & 0o002n) !== 0n ||
				((stat.mode & 0o020n) !== 0n && stat.gid !== this.gid) ||
				fs.realpathSync(dir) !== dir)
		) {
			throw new Error("Untrusted settings directory");
		}
		// File/lock creation legitimately changes directory metadata. Track replacement, not mtime.
		this.#directories.set(dir, stat && `${stat.dev}:${stat.ino}:${stat.uid}:${stat.gid}:${stat.mode}`);
	}

	assertLockTarget(file: string): void {
		const stat = this.#stat(`${file}.lock`);
		if (stat && (!stat.isFile() || stat.nlink !== 1n || stat.uid !== this.uid || (stat.mode & 0o022n) !== 0n)) {
			throw new Error("Untrusted settings lock file");
		}
	}

	exists(file: string): boolean {
		const stat = this.#stat(file);
		this.#observed.set(file, stat && identity(stat));
		return stat !== undefined;
	}

	#read(file: string, limit: number): Buffer | undefined {
		const stat = this.#stat(file);
		this.#observed.set(file, stat && identity(stat));
		if (!stat) return undefined;
		if (
			!stat.isFile() ||
			stat.uid !== this.uid ||
			stat.nlink !== 1n ||
			stat.size > limit ||
			fs.realpathSync(path.dirname(file)) !== path.dirname(file)
		) {
			throw new Error("Untrusted settings file");
		}
		// A path exchanged between lstat and open must not follow a link or block on a pipe.
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const expected = identity(stat);
			if (identity(fs.fstatSync(fd, { bigint: true })) !== expected) throw new Error("Settings file changed");
			const bytes = Buffer.allocUnsafe(Number(stat.size));
			let offset = 0;
			while (offset < bytes.length) {
				const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
				if (count === 0) throw new Error("Settings file changed");
				offset += count;
			}
			if (identity(fs.fstatSync(fd, { bigint: true })) !== expected) throw new Error("Settings file changed");
			return bytes;
		} finally {
			fs.closeSync(fd);
		}
	}

	text(file: string): string | undefined {
		const bytes = this.#read(file, MAX_COMPANION_SETTINGS_BYTES);
		return bytes && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	}

	hasLegacyDatabaseSettings(file: string): boolean {
		// Never open the live database: a nominally read-only WAL connection may
		// still modify shared-memory state. Only inspect a checkpointed copy.
		if (this.exists(`${file}-wal`) || this.exists(`${file}-journal`)) return true;
		const bytes = this.#read(file, MAX_DATABASE_BYTES);
		if (!bytes || bytes.length === 0) return false;
		if (bytes.length < 100 || bytes.toString("ascii", 0, 16) !== "SQLite format 3\x00") return true;
		// SQLite's deserialize API cannot open a WAL-format database. With no
		// pending journal, treat the *copy* as a rollback-mode main database.
		if (bytes[18] === 2 && bytes[19] === 2) bytes[18] = bytes[19] = 1;
		using db = Database.deserialize(bytes, true);
		const table = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'settings'").get();
		return table !== null && db.query("SELECT 1 FROM settings LIMIT 1").get() !== null;
	}

	revisionInputs(): Iterable<readonly [string, string | undefined]> {
		return this.#observed;
	}

	unchanged(): boolean {
		try {
			for (const [dir, expected] of this.#directories) {
				const stat = this.#stat(dir);
				if ((stat && `${stat.dev}:${stat.ino}:${stat.uid}:${stat.gid}:${stat.mode}`) !== expected) return false;
			}
			for (const [file, expected] of this.#observed) {
				const stat = this.#stat(file);
				if ((stat && identity(stat)) !== expected) return false;
			}
			return true;
		} catch (error) {
			if (isEnoent(error)) return false;
			throw error;
		}
	}
}
