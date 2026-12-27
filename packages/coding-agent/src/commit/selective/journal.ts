/**
 * Append-only record of which agent changed which file, shared by a root session and its subagents.
 *
 * The journal lives beside the session artifacts (`<artifacts>/changes.jsonl`, large payloads under
 * `<artifacts>/blobs/`). Subagents adopt the root's artifact manager, so one journal covers the
 * whole agent tree. Edit tools append a {@link ChangeRecord} per write. Nothing else is recorded: what
 * other programs, formatters, and processes change shows up only as the difference between recorded writes.
 *
 * The embedded shell reports what its own builtins and redirections wrote ({@link shellChangeSnapshots}),
 * so `sed -i`, `mv`, `rm` and `cat > file` are recorded like an edit tool's write, and so is what
 * the Python, Node and Bun it launches wrote; the eval kernels report each cell's writes (`eval/touch-log.ts`).
 *
 * A file is stored whole once, as it was before its first recorded write. Every later record holds
 * line changes against the content the previous record left ({@link ChangeRecord.gap},
 * {@link ChangeRecord.edit}); {@link ChangeJournal.snapshots} replays that chain.
 *
 * `draft.ts` reads the journal to preselect an agent's own lines when committing.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import type { ShellFileChange } from "@oh-my-pi/pi-natives";
import { isEnoent, logger, parseJsonlLenient } from "@oh-my-pi/pi-utils";
import { CHANGE_BLOBS_DIR, CHANGE_JOURNAL_FILE } from "../../session/artifacts-dir-entries";
import { changedRegionsWithin, fromLines, toLines } from "./attribution";

/** Larger snapshots are not stored; their record leaves the path without replayable history. */
const MAX_SNAPSHOT_CHARS = 8 * 1024 * 1024;
/** Reads are bounded in bytes before decoding, including after a write. */
export const MAX_SNAPSHOT_BYTES = MAX_SNAPSHOT_CHARS;
/** Deltas whose JSON is longer go to the blob store instead of the journal line. */
const INLINE_DELTA_CHARS = 4096;
/** Added or removed lines up to which a write is diffed exactly; a larger rewrite is one replaced block. */
const MAX_DELTA_EDITS = 1024;
/** Characters of latest file contents kept in memory to diff the next write against. */
const TIP_CACHE_CHARS = 32 * 1024 * 1024;
/** Decodes snapshots byte for byte: a leading UTF-8 BOM stays part of the text, as it is on disk. */
const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });
const STRICT_UTF8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const EVIDENCE_TAIL_BYTES = 2 * 1024 * 1024;
const EVIDENCE_PATCH_BYTES = 128 * 1024;
const EVIDENCE_REPLAY_BYTES = 4 * 1024 * 1024;
const EVIDENCE_REPLAY_RECORDS = 512;
const BLOB_KEY = /^[0-9a-z]{1,8}-[0-9a-z]{1,13}$/u;

/** Identity of the agent a record belongs to. */
export interface JournalAgent {
	/** Registry id (`Main`, `AuthLoader`). */
	agent: string;
	/** Parent agent id; absent for the root agent. */
	parent?: string;
}

/** Execution facts captured at dispatch; not sent to Companion. */
export interface ChangeExecution {
	session: string;
	host: string;
	cwd: string;
	worktree?: string;
	revision?: string;
	kind: "main" | "sub" | "advisor";
	requester?: "user" | "agent" | "automation";
	automated?: boolean;
	/** False when a target resolves outside the execution workspace. */
	shareable?: boolean;
	turn?: string;
	call?: string;
	callName?: string;
	/** Timestamp of the assistant message whose batch is executing. */
	messageAt?: number;
}

export interface ChangeIntent extends JournalAgent {
	tool: "edit" | "write";
	path: string;
	op: "write" | "delete";
	automated?: boolean;
	execution: ChangeExecution;
}

type IntentRecord = ChangeIntent & { type: "edit-intent" | "edit-noop"; id: string; at: number };

/** Finishes a known mutation. Leaving the callback uncalled records an unknown outcome. */
export type ConfirmChange = (before: string | null | undefined, after: string | null) => Promise<void>;

export interface EvidenceRow {
	record: ChangeRecord | IntentRecord;
	id: string;
}

/**
 * Line changes turning one content into another: `[start, removed, inserted]` per changed region,
 * in order, `start` counting lines of the earlier content. Lines are `text.split("\n")`; an absent
 * file has none.
 */
export type LineDelta = Array<[start: number, removed: number, inserted: string[]]>;

/** A {@link LineDelta} kept in its record, or the key of the blob holding a larger one. */
type StoredDelta = LineDelta | string;

/**
 * One write of a file by an agent's edit tool. A path's records form a chain: each starts from the
 * content the previous one left, unless it carries a `base`.
 */
export interface ChangeRecord extends JournalAgent {
	type: "change";
	/** Epoch ms when the write landed. */
	at: number;
	/** Tool that wrote (`edit`, `write`, `ast_edit`, `task`, `bash`, `eval`). */
	tool: string;
	/** Absolute path. */
	path: string;
	/**
	 * Blob key of the whole content before the write (`null`: the file did not exist). Set when
	 * the writer no longer holds the content the previous record left: on a path's first record,
	 * and again after a restart, an unstored record, or a long time without a write.
	 */
	base?: string | null;
	/** Changes nobody recorded, between the previous record's result and the content this write replaced. */
	gap?: StoredDelta;
	/** Changes this write made. Absent when a snapshot was too large or binary; replay cannot pass such a record. */
	edit?: StoredDelta;
	/** Hash of the content after the write, checked on replay. */
	sum?: string;
	beforeSum?: string;
	/** Pairs this observation with an earlier intent. */
	intent?: string;
	/** Only a supported writer can confirm its own bytes. Observations are not proof. */
	verified?: true;
	execution?: ChangeExecution;
}

/** Content snapshot passed to {@link ChangeJournal.recordChange}; `null` = file absent. */
export interface ChangeInput extends JournalAgent {
	tool: string;
	path: string;
	before: string | null;
	after: string | null;
	execution?: ChangeExecution;
}

/** One recorded write with the content around it, as replayed by {@link ChangeJournal.snapshots}. */
export interface RecordedWrite {
	agent: string;
	/** Content the write replaced; `null` when the file did not exist. */
	before: string | null;
	/** Content the write left; `null` when it deleted the file. */
	after: string | null;
}

/** File state read before a write, for {@link ChangeInput.before}. */
export interface FileSnapshot {
	/** Content; `null` when the file does not exist. */
	text: string | null;
	inode?: { dev: number; ino: number };
}

/** Read a bounded text snapshot. An absent file is distinct from unreadable or unsupported content. */
export async function readSnapshot(file: string): Promise<FileSnapshot | undefined> {
	try {
		const fileBytes = await readRegular(file, MAX_SNAPSHOT_BYTES, false);
		if (!fileBytes || fileBytes.bytes.includes(0)) return undefined;
		return { text: STRICT_UTF8.decode(fileBytes.bytes), inode: fileBytes.inode };
	} catch (error) {
		return isEnoent(error) ? { text: null } : undefined;
	}
}

async function readRegular(
	file: string,
	limit: number,
	evidence: boolean,
	tail = false,
): Promise<{ bytes: Buffer; start: number; inode: { dev: number; ino: number } } | undefined> {
	const parent = evidence ? await fs.lstat(path.dirname(file)) : undefined;
	if (parent && !parent.isDirectory()) return;
	const observed = evidence ? await fs.lstat(file) : await fs.stat(file);
	if (!observed.isFile() || (evidence && observed.nlink !== 1) || (!tail && observed.size > limit)) return;
	await using handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	const opened = await handle.stat();
	if (!opened.isFile() || opened.dev !== observed.dev || opened.ino !== observed.ino) return;
	if ((!tail && opened.size > limit) || (evidence && opened.nlink !== 1)) return;
	if (parent) {
		const [currentParent, current] = await Promise.all([fs.lstat(path.dirname(file)), fs.lstat(file)]);
		if (
			!currentParent.isDirectory() ||
			currentParent.dev !== parent.dev ||
			currentParent.ino !== parent.ino ||
			!current.isFile() ||
			current.dev !== opened.dev ||
			current.ino !== opened.ino
		)
			return;
	}
	const start = tail ? Math.max(0, opened.size - limit) : 0;
	const bytes = Buffer.allocUnsafe(opened.size - start);
	let count = 0;
	while (count < bytes.length) {
		const { bytesRead } = await handle.read(bytes, count, bytes.length - count, start + count);
		if (!bytesRead) return;
		count += bytesRead;
	}
	const end = await handle.stat();
	if (
		end.size < opened.size ||
		(!tail && (end.size !== opened.size || end.mtimeMs !== opened.mtimeMs || end.ctimeMs !== opened.ctimeMs))
	)
		return;
	return { bytes, start, inode: { dev: opened.dev, ino: opened.ino } };
}

/**
 * The snapshots of a change an embedded-shell run reported, decoded as {@link readSnapshot} decodes
 * a file. The shell spells paths as the command did (`dir/./file`); the journal keys them normalized.
 */
export function shellChangeSnapshots(change: ShellFileChange): Pick<ChangeInput, "path" | "before" | "after"> {
	return {
		path: path.normalize(change.path),
		before: change.before ? UTF8.decode(change.before) : null,
		after: change.after ? UTF8.decode(change.after) : null,
	};
}

/** A file's content as lines and as text (`null`: absent). */
interface Content {
	lines: readonly string[];
	text: string | null;
}

function contentSum(text: string | null): string {
	return text === null ? "-" : Bun.hash(text).toString(36);
}

/**
 * Line changes turning `from` into `to`. A rewrite of more than {@link MAX_DELTA_EDITS} lines
 * becomes one block replacing everything between the lines both ends share.
 */
function lineDelta(from: readonly string[], to: readonly string[]): LineDelta {
	const shorter = Math.min(from.length, to.length);
	let head = 0;
	while (head < shorter && from[head] === to[head]) head++;
	let tail = 0;
	while (tail < shorter - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++;
	const a = from.slice(head, from.length - tail);
	const b = to.slice(head, to.length - tail);
	const regions = changedRegionsWithin(a, b, MAX_DELTA_EDITS) ?? [{ i1: 0, i2: a.length, j1: 0, j2: b.length }];
	return regions.map((region): LineDelta[number] => [
		head + region.i1,
		region.i2 - region.i1,
		b.slice(region.j1, region.j2),
	]);
}

/** `lines` with `delta` applied; `undefined` when the delta does not fit them. */
function applyDelta(lines: readonly string[], delta: LineDelta): readonly string[] | undefined {
	if (delta.length === 0) return lines;
	const parts: Array<readonly string[]> = [];
	let at = 0;
	for (const [start, removed, inserted] of delta) {
		if (start < at || start + removed > lines.length) return undefined;
		parts.push(lines.slice(at, start), inserted);
		at = start + removed;
	}
	parts.push(lines.slice(at));
	return parts.flat();
}

const journals = new Map<string, ChangeJournal>();

/** Journal for one artifacts directory, shared by every session writing to it. */
export class ChangeJournal {
	readonly dir: string;
	#queue: Promise<void> = Promise.resolve();
	#dirReady = false;
	#storedBlobs = new Set<string>();
	/**
	 * Content the latest record of each path left (`null`: absent), least recently written first.
	 * The next write of a path is stored as changes against it; a path without one stores a `base`.
	 */
	#tips = new Map<string, string | null>();
	#tipChars = 0;

	constructor(dir: string) {
		this.dir = dir;
	}

	/** The process-wide journal for `artifactsDir`. */
	static at(artifactsDir: string): ChangeJournal {
		let journal = journals.get(artifactsDir);
		if (!journal) {
			journal = new ChangeJournal(artifactsDir);
			journals.set(artifactsDir, journal);
		}
		return journal;
	}

	/**
	 * Record a file write. Appends in call order; failures are logged, never thrown, so a full
	 * disk cannot fail the edit that triggered the record.
	 */
	recordChange(input: ChangeInput): void {
		if (input.before === input.after) return;
		this.#record(input, Date.now());
	}

	/** Retain a selective-commit review marker without retaining any text or claiming exact bytes. */
	recordUnstored(input: Omit<ChangeInput, "before" | "after">): void {
		this.#record({ ...input, before: undefined, after: undefined }, Date.now());
	}

	/** Wait for intent to reach the journal before allowing the caller to mutate the file. */
	async beginChange(input: ChangeIntent): Promise<ConfirmChange> {
		const intent: IntentRecord = { ...input, type: "edit-intent", id: crypto.randomUUID(), at: Date.now() };
		try {
			await this.#enqueue(() => this.#append(intent, true), true);
		} catch {
			throw new Error("Could not persist the file change intent; no write was started.");
		}
		return async (before, after) => {
			if (before === after) {
				await this.#enqueue(() => this.#append({ ...intent, type: "edit-noop" }, true));
			} else {
				await this.#record({ ...input, before, after }, Date.now(), intent.id);
			}
		};
	}

	#record(
		input: Omit<ChangeInput, "before" | "after"> & {
			before: string | null | undefined;
			after: string | null | undefined;
		},
		at: number,
		intent?: string,
	) {
		return this.#enqueue(async () => {
			const record: ChangeRecord = {
				type: "change",
				at,
				agent: input.agent,
				parent: input.parent,
				tool: input.tool,
				path: input.path,
				execution: input.execution,
				intent,
				verified: intent === undefined ? undefined : true,
			};
			// The tip returns only once this record is in the file: after a failed or unstored
			// record the next one carries a base instead of changes against content nobody can replay.
			const tip = this.#takeTip(input.path);
			// Oversized and binary snapshots are not stored; drafts commit such files whole anyway.
			const preimage = input.before;
			const after = input.after;
			if (
				preimage !== undefined &&
				after !== undefined &&
				[preimage, after].every(
					text => text === null || (text.length <= MAX_SNAPSHOT_CHARS && !text.includes("\0")),
				)
			) {
				const before = toLines(preimage);
				if (tip === undefined) {
					record.base = preimage === null ? null : await this.#storeBlob(preimage);
				} else if (tip !== preimage) {
					record.gap = await this.#storeDelta(lineDelta(toLines(tip), before));
				}
				record.edit = await this.#storeDelta(lineDelta(before, toLines(after)));
				record.sum = contentSum(after);
				record.beforeSum = contentSum(preimage);
			}
			await this.#append(record, intent !== undefined);
			if (after !== undefined && record.edit !== undefined) this.#setTip(input.path, after);
		});
	}

	/** Resolve once every queued record is on disk. */
	flush(): Promise<void> {
		return this.#queue;
	}

	/** Every record, oldest first. Waits for queued appends. */
	async read(): Promise<ChangeRecord[]> {
		await this.flush();
		let text: string;
		try {
			text = await Bun.file(path.join(this.dir, CHANGE_JOURNAL_FILE)).text();
		} catch (error) {
			if (isEnoent(error)) return [];
			throw error;
		}
		// Skip torn lines and the commit records written by older versions.
		return parseJsonlLenient<ChangeRecord | null>(text).filter(
			(record): record is ChangeRecord => record?.type === "change",
		);
	}

	/**
	 * Replay `records` (one path's changes, oldest first) into the content around each write.
	 *
	 * A record that cannot be replayed (an unstored snapshot, a missing blob, a result that does
	 * not match its recorded hash) drops the history up to it: the writes that follow the next
	 * `base` are returned on their own. `undefined` when no write can be replayed.
	 */
	async snapshots(records: readonly ChangeRecord[]): Promise<RecordedWrite[] | undefined> {
		let writes: RecordedWrite[] = [];
		let tip: Content | undefined;
		for (const record of records) {
			const before = await this.#contentBefore(record, tip);
			const edit = record.edit === undefined ? undefined : await this.#loadDelta(record.edit);
			const lines = before && edit && applyDelta(before.lines, edit);
			tip = lines && { lines, text: fromLines(lines) };
			if (!before || !tip || contentSum(tip.text) !== record.sum) {
				writes = [];
				tip = undefined;
				continue;
			}
			writes.push({ agent: record.agent, before: before.text, after: tip.text });
		}
		return writes.length > 0 ? writes : undefined;
	}

	/** Read a bounded recent window without opening any file named by a journal row. */
	async evidence(): Promise<{ rows: EvidenceRow[]; truncated: boolean }> {
		let source: { bytes: Buffer; start: number } | undefined;
		try {
			if (!(await fs.lstat(this.dir)).isDirectory()) return { rows: [], truncated: false };
			source = await readRegular(path.join(this.dir, CHANGE_JOURNAL_FILE), EVIDENCE_TAIL_BYTES, true, true);
		} catch (error) {
			return { rows: [], truncated: !isEnoent(error) };
		}
		if (!source) return { rows: [], truncated: true };
		const { bytes, start } = source;
		const rows: EvidenceRow[] = [];
		let offset = start === 0 ? 0 : bytes.indexOf(10) + 1;
		if (start > 0 && offset === 0) return { rows, truncated: true };
		for (let end = bytes.indexOf(10, offset); end >= 0; end = bytes.indexOf(10, offset)) {
			const line = bytes.subarray(offset, end);
			const absoluteOffset = start + offset;
			offset = end + 1;
			if (!line.length) continue;
			let record: EvidenceRow["record"];
			try {
				record = JSON.parse(STRICT_UTF8.decode(line));
			} catch {
				continue;
			}
			if (record?.type !== "change" && record?.type !== "edit-intent" && record?.type !== "edit-noop") continue;
			if (
				typeof record.path !== "string" ||
				typeof record.agent !== "string" ||
				typeof record.tool !== "string" ||
				!Number.isSafeInteger(record.at) ||
				record.at < 0
			)
				continue;
			const id = record.type === "change" ? record.intent : record.id;
			if (id !== undefined && (typeof id !== "string" || !/^[a-f0-9-]{36}$/u.test(id))) continue;
			rows.push({ record, id: id ?? `${absoluteOffset.toString(36)}-${Bun.hash(line).toString(36)}` });
		}
		return { rows, truncated: start !== 0 || offset < bytes.length };
	}

	/** Replay through the selected observation only, with a separate Companion read budget. */
	async evidencePatch(records: readonly ChangeRecord[]): Promise<RecordedWrite | undefined> {
		if (records.length > EVIDENCE_REPLAY_RECORDS || records.length === 0) return;
		let budget = EVIDENCE_REPLAY_BYTES;
		let tip: Content | undefined;
		const blobDir = path.join(this.dir, CHANGE_BLOBS_DIR);
		const load = async (key: string): Promise<string | undefined> => {
			if (typeof key !== "string" || !BLOB_KEY.test(key)) return;
			const size = Number.parseInt(key, 36);
			if (size > EVIDENCE_PATCH_BYTES || size > budget) return;
			try {
				if (!(await fs.lstat(blobDir)).isDirectory()) return;
				const packed = await readRegular(path.join(blobDir, key), Math.min(EVIDENCE_PATCH_BYTES, budget), true);
				if (!packed) return;
				budget -= size + packed.bytes.length;
				if (budget < 0) return;
				const bytes = gunzipSync(packed.bytes, { maxOutputLength: Math.max(1, size) });
				if (key !== `${bytes.length.toString(36)}-${Bun.hash(bytes).toString(36)}`) return;
				return STRICT_UTF8.decode(bytes);
			} catch {
				return;
			}
		};
		const apply = async (from: Content | undefined, value: StoredDelta | undefined): Promise<Content | undefined> => {
			if (!from || value === undefined) return;
			let delta: unknown = value;
			if (typeof value === "string") {
				const json = await load(value);
				if (json === undefined) return;
				try {
					delta = JSON.parse(json);
				} catch {
					return;
				}
			}
			if (!Array.isArray(delta)) return;
			for (const part of delta) {
				if (
					!Array.isArray(part) ||
					part.length !== 3 ||
					!Number.isSafeInteger(part[0]) ||
					part[0] < 0 ||
					!Number.isSafeInteger(part[1]) ||
					part[1] < 0 ||
					!Array.isArray(part[2]) ||
					!part[2].every(line => typeof line === "string" && !line.includes("\n"))
				)
					return;
			}
			const lines = applyDelta(from.lines, delta);
			if (!lines) return;
			const text = fromLines(lines);
			const size = Buffer.byteLength(text ?? "");
			budget -= size;
			if (size > EVIDENCE_PATCH_BYTES || budget < 0) return;
			return { lines, text };
		};
		for (const [index, record] of records.entries()) {
			let before: Content | undefined = tip;
			if (record.base !== undefined) {
				const text = record.base === null ? null : await load(record.base);
				before = text === undefined ? undefined : { lines: toLines(text), text };
			} else if (record.gap !== undefined) {
				before = await apply(tip, record.gap);
			}
			tip = undefined;
			if (!before || (record.beforeSum !== undefined && contentSum(before.text) !== record.beforeSum)) continue;
			const after = await apply(before, record.edit);
			if (!after || contentSum(after.text) !== record.sum) continue;
			if (index === records.length - 1) {
				// Old chained records did not check their pre-image. Reaching the expected
				// after-image cannot prove which content a concurrent writer replaced.
				if (record.base === undefined && record.beforeSum === undefined) return;
				if (Buffer.byteLength(before.text ?? "") + Buffer.byteLength(after.text ?? "") > EVIDENCE_PATCH_BYTES)
					return;
				return { agent: record.agent, before: before.text, after: after.text };
			}
			tip = after;
		}
	}

	/** Content `record`'s write replaced: its `base`, else what the previous record left (`tip`) plus its `gap`. */
	async #contentBefore(record: ChangeRecord, tip: Content | undefined): Promise<Content | undefined> {
		if (record.base !== undefined) {
			const text = record.base === null ? null : await this.#loadBlob(record.base);
			return text === undefined ? undefined : { lines: toLines(text), text };
		}
		if (!tip || record.gap === undefined) return tip;
		const gap = await this.#loadDelta(record.gap);
		const lines = gap && applyDelta(tip.lines, gap);
		return lines && { lines, text: fromLines(lines) };
	}

	#enqueue(task: () => Promise<void>, requireSuccess = false): Promise<void> {
		const pending = this.#queue.then(task);
		this.#queue = pending.catch(error => {
			logger.warn("Change journal append failed", { dir: this.dir, error: String(error) });
		});
		return requireSuccess ? pending : this.#queue;
	}

	async #append(record: ChangeRecord | IntentRecord, sync: boolean): Promise<void> {
		await this.#ensureDir();
		const file = path.join(this.dir, CHANGE_JOURNAL_FILE);
		const line = `${JSON.stringify(record)}\n`;
		if (!sync) {
			await fs.appendFile(file, line, { mode: 0o600 });
			return;
		}
		await using handle = await fs.open(file, "a", 0o600);
		// A previous process can leave a torn trailing line. It must not swallow a new intent.
		await handle.writeFile(`\n${line}`);
		await handle.sync();
	}

	async #ensureDir(): Promise<void> {
		if (this.#dirReady) return;
		await fs.mkdir(path.join(this.dir, CHANGE_BLOBS_DIR), { recursive: true, mode: 0o700 });
		this.#dirReady = true;
	}

	/** Remove and return `file`'s tip; `undefined` when there is none. */
	#takeTip(file: string): string | null | undefined {
		const tip = this.#tips.get(file);
		if (tip === undefined) return undefined;
		this.#tips.delete(file);
		this.#tipChars -= tip?.length ?? 0;
		return tip;
	}

	/** Make `text` the tip of `file`, evicting the least recently written tips past {@link TIP_CACHE_CHARS}. */
	#setTip(file: string, text: string | null): void {
		this.#tips.set(file, text);
		this.#tipChars += text?.length ?? 0;
		for (const [oldest, tip] of this.#tips) {
			if (this.#tipChars <= TIP_CACHE_CHARS) break;
			this.#tips.delete(oldest);
			this.#tipChars -= tip?.length ?? 0;
		}
	}

	/** `delta` as its record holds it: itself, or the key of its blob past {@link INLINE_DELTA_CHARS}. */
	async #storeDelta(delta: LineDelta): Promise<StoredDelta> {
		const json = JSON.stringify(delta);
		return json.length > INLINE_DELTA_CHARS ? this.#storeBlob(json) : delta;
	}

	async #loadDelta(stored: StoredDelta): Promise<LineDelta | undefined> {
		if (typeof stored !== "string") return stored;
		const json = await this.#loadBlob(stored);
		if (json === undefined) return undefined;
		const delta: LineDelta = JSON.parse(json);
		return delta;
	}

	/** Store `content` gzipped under a key derived from it, and return the key. */
	async #storeBlob(content: string): Promise<string> {
		const bytes = Buffer.from(content, "utf8");
		const key = `${bytes.byteLength.toString(36)}-${Bun.hash(bytes).toString(36)}`;
		if (this.#storedBlobs.has(key)) return key;
		await this.#ensureDir();
		await Bun.write(path.join(this.dir, CHANGE_BLOBS_DIR, key), Bun.gzipSync(bytes), { mode: 0o600 });
		this.#storedBlobs.add(key);
		return key;
	}

	/** Content of a blob; `undefined` when it is missing. */
	async #loadBlob(key: string): Promise<string | undefined> {
		try {
			const bytes = await fs.readFile(path.join(this.dir, CHANGE_BLOBS_DIR, key));
			return UTF8.decode(Bun.gunzipSync(bytes));
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
	}
}
