import * as fs from "node:fs";
import { peekFileSync } from "@oh-my-pi/pi-utils/peek-file";
import { readLines } from "@oh-my-pi/pi-utils/stream";
import {
	type FileEntry,
	SESSION_TITLE_SLOT_BYTES,
	type SessionEntry,
	type SessionHeader,
	sessionEntryLeafId,
} from "./session-entries";
import type { SessionManager } from "./session-manager";
import { parseTitleSlotLine } from "./session-title-slot";

const LF = Uint8Array.of(0x0a);
const decoder = new TextDecoder();

export type JournalIdentity = Pick<SessionHeader, "id" | "cwd" | "timestamp">;

export function journalHeaderMatches(record: FileEntry | null, live: JournalIdentity): boolean {
	return (
		record?.type === "session" &&
		record.version !== undefined &&
		Number.isInteger(record.version) &&
		record.version >= 2 && // Older journals acquire new IDs and parents on reopen.
		record.id === live.id &&
		record.cwd === live.cwd &&
		record.timestamp === live.timestamp
	);
}

export function journalEntryMatches(record: FileEntry | null, expected: SessionEntry | undefined): boolean {
	return (
		!!expected?.id &&
		!!record &&
		record.type !== "session" &&
		record.type === expected.type &&
		record.id === expected.id &&
		record.parentId === expected.parentId &&
		record.activeLeafId === expected.activeLeafId
	);
}

function sameJournal(original: fs.BigIntStats, current: fs.BigIntStats): boolean {
	return (
		current.isFile() &&
		current.nlink === 1n &&
		current.dev === original.dev &&
		current.ino === original.ino &&
		current.size >= original.size
	);
}

/** Attest the live journal prefix selected when the bridge handles an active clone request. */
export async function companionCheckpoint(manager: SessionManager): Promise<string | undefined> {
	const file = manager.getSessionFile();
	const id = manager.getSessionId();
	const cwd = manager.getCwd();
	const timestamp = manager.getHeader()?.timestamp;
	const entries = manager.getEntriesView();
	const bodyRevision = manager.bodyRevision;
	const navigation = manager.branchNavigationRevision;
	const count = entries.length;
	const last = entries.at(-1);
	const leaf = manager.getLeafId();
	if (
		!file ||
		!timestamp ||
		!manager.canVerifyLocalJournal() ||
		(last ? sessionEntryLeafId(last) : null) !== leaf ||
		(manager.getLeafEntry()?.id ?? null) !== leaf
	) {
		return;
	}

	// An append does not change the chosen records. The title slot, however, is
	// overwritten in place: pin its bytes before any asynchronous work.
	const original = fs.lstatSync(file, { bigint: true });
	if (!original.isFile() || original.nlink !== 1n) return;
	const titleSlot = peekFileSync(file, SESSION_TITLE_SLOT_BYTES, bytes => {
		const newline = bytes.indexOf(LF[0]);
		if (newline === -1) return;
		const line = bytes.subarray(0, newline);
		if (parseTitleSlotLine(decoder.decode(line))) return line.slice();
	});

	await manager.flush();
	if ((await fs.promises.realpath(file)) !== file) return;
	const handle = await fs.promises.open(file, "r");
	try {
		const opened = await handle.stat({ bigint: true });
		const limit = Number(opened.size);
		if (!sameJournal(original, opened) || !Number.isSafeInteger(limit)) return;

		const identity = { id, cwd, timestamp };
		const hash = new Bun.CryptoHasher("sha256");
		let size = 0;
		let index = -1;
		const stream = Bun.file(handle.fd).slice(0, limit).stream();
		for await (const line of readLines(stream, undefined, { requireTerminator: true })) {
			if (titleSlot && size === 0) {
				if (!Bun.deepEquals(line, titleSlot)) return;
			} else {
				// Check every replay record, including off-branch entries. The
				// expected prefix lives in the same array even after it grows.
				const record = JSON.parse(decoder.decode(line)) as FileEntry | null;
				if (index === -1 ? !journalHeaderMatches(record, identity) : !journalEntryMatches(record, entries[index])) {
					return;
				}
				index++;
			}
			hash.update(line).update(LF);
			size += line.byteLength + 1;
			if (index === count) break;
		}
		if (index !== count) return;
		const current = await fs.promises.lstat(file, { bigint: true });
		if (
			sameJournal(original, current) &&
			current.size >= BigInt(size) &&
			manager.getSessionId() === id &&
			manager.getSessionFile() === file &&
			manager.getCwd() === cwd &&
			manager.getHeader()?.timestamp === timestamp &&
			manager.getAdditionalDirectories().length === 0 &&
			manager.branchNavigationRevision === navigation &&
			manager.bodyRevision === bodyRevision &&
			manager.getEntriesView() === entries &&
			entries.length >= count &&
			entries[count - 1] === last
		) {
			return `snapshot:${original.dev}:${original.ino}:${size}:${hash.digest("hex")}`;
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	} finally {
		await handle.close();
	}
}
