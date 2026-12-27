import * as fs from "node:fs/promises";
import { type FileSnapshot, MAX_SNAPSHOT_BYTES, readSnapshot } from "../commit/selective/journal";
import type { BeginFileChange, FileChangeIntent, ToolSession } from "../tools/registry";

/** Capture the pre-image only after the intent is durable. A failed or interrupted write never calls finish. */
export async function captureFileChange(
	session: ToolSession,
	intent: FileChangeIntent,
	begin: BeginFileChange | undefined,
	signal: AbortSignal | undefined,
) {
	const bound = await begin?.(intent);
	signal?.throwIfAborted();
	if (!bound && !session.recordFileChange) return;
	const before = await readSnapshot(intent.path);
	signal?.throwIfAborted();
	let written: FileSnapshot | undefined;
	const recordForCommit = (from: string | null | undefined, to: string | null | undefined): void => {
		if (bound) bound.recordForCommit(from, to);
		else if (from !== undefined && to !== undefined)
			session.recordFileChange?.({ ...intent, before: from, after: to });
	};
	return {
		before,
		async canRecordFormatting(from: string): Promise<boolean> {
			// A delayed formatter may have started from somebody else's save or changed the file itself.
			if (written?.text !== from || signal?.aborted) return false;
			const current = await readSnapshot(intent.path);
			return (
				current?.text === from &&
				current.inode?.dev === written.inode?.dev &&
				current.inode?.ino === written.inode?.ino &&
				!signal?.aborted
			);
		},
		async observeFormat(from: string, to: string): Promise<void> {
			if ((await readSnapshot(intent.path))?.text === to && !signal?.aborted) recordForCommit(from, to);
		},
		async finish(after: string | null, editor = false): Promise<void> {
			if (signal?.aborted) return;
			// Only the writer supplies the expected bytes. A read cannot establish who supplied other bytes.
			const observed = await readSnapshot(intent.path);
			if (signal?.aborted) return;
			if (observed?.text === after) {
				if (
					!editor &&
					before?.inode &&
					observed.inode &&
					(before.inode.dev !== observed.inode.dev || before.inode.ino !== observed.inode.ino)
				)
					return;
				written = observed;
				if (editor || !bound) recordForCommit(before?.text, after);
				else await bound.confirm(before?.text, after);
			} else if (observed === undefined && after !== null) {
				const size = Buffer.byteLength(after);
				if (size <= MAX_SNAPSHOT_BYTES && !after.includes("\0")) return;
				// An acknowledged write too large (or binary) to retain still needs a whole-file review.
				// Matching metadata is not proof of its bytes, so this never confirms the intent.
				const stat = await fs.stat(intent.path).catch(() => undefined);
				if (
					stat?.isFile() &&
					stat.size === size &&
					!signal?.aborted &&
					(editor || !before?.inode || (before.inode.dev === stat.dev && before.inode.ino === stat.ino))
				) {
					if (bound) recordForCommit(undefined, undefined);
					else recordForCommit(before?.text, after);
				}
			}
		},
	};
}
