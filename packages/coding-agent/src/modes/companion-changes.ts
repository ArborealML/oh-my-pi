import * as path from "node:path";
import { ChangeJournal, type ChangeRecord, type EvidenceRow } from "../commit/selective/journal";
import { redactMemorySecrets } from "../memory-backend/redact";
import { PLACEHOLDER_RE } from "../secrets/placeholder";
import type { SessionManager } from "../session/session-manager";

const MAX_EDITS = 512;
const MAX_LIST_BYTES = 96 * 1024;
const MAX_PATH_BYTES = 768;
const MAX_NAVIGATION_ENTRIES = 4096;
const MAX_NAVIGATION_BLOCKS = 16_384;
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const CALL_ID = /^[A-Za-z0-9_:.|/-]{1,256}$/u;
const UNSAFE_PATH_CHAR = /[:\\\p{Cc}\p{Cf}]/u;
const PRIVATE_SEGMENT =
	/^(?:\.git|\.jj|\.omp|\.ssh|\.gnupg|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519))$/iu;
const SECRET_ASSIGNMENT =
	/\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*["']?\s*[:=]\s*(?:["'][^"'\r\n]{4,}|[\w/+.-]{8,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu;
const CONTROL = /[\p{Cc}--[\t\r\n]]/v;

type Mask = (text: string) => string;

interface CompanionEdit {
	path: string;
	record: string;
	actor: string;
	tool: string;
	at: number;
	turn?: string;
	call?: string;
	confirmed: boolean;
}

interface CompanionEditPatch {
	path: string;
	before: string | null;
	after: string | null;
	note: string | null;
}

export interface CompanionChanges {
	edits: CompanionEdit[];
	truncated: boolean;
	patch?: CompanionEditPatch;
}

function safe(text: string, mask: Mask): boolean {
	return (
		redactMemorySecrets(mask(text)).replace(PLACEHOLDER_RE, "[redacted]") === text && !SECRET_ASSIGNMENT.test(text)
	);
}

function safePath(relative: string): boolean {
	return (
		relative.length > 0 &&
		Buffer.byteLength(relative) <= MAX_PATH_BYTES &&
		!UNSAFE_PATH_CHAR.test(relative) &&
		relative
			.split("/")
			.every(segment => segment !== "" && segment !== "." && segment !== ".." && !PRIVATE_SEGMENT.test(segment))
	);
}

function relativePath(root: string, file: string): string | undefined {
	if (!path.isAbsolute(file) || path.normalize(file) !== file) return;
	const relative = path.relative(root, file).split(path.sep).join("/");
	if (!path.isAbsolute(relative) && safePath(relative)) return relative;
}

interface NavigationCandidate {
	edit: CompanionEdit;
	turn?: string;
	name: string;
	at: number;
}

function attachNavigation(
	candidates: ReadonlyMap<string, NavigationCandidate[]>,
	manager: SessionManager | undefined,
	mask: Mask,
): void {
	// The bridge jumps by call id. If we cannot check the whole branch for duplicates,
	// do not publish a partial match that could jump to another assistant turn.
	if (!candidates.size || !manager) return;
	const found = new Map<string, { turn: string; name: string; at: number } | null>();
	let remaining = MAX_NAVIGATION_BLOCKS;
	// A cold getBranchView() builds the entire branch before we can bound it.
	// Refuse incomplete or cyclic ancestry rather than linking an ambiguous call.
	let cursor = manager.getLeafId();
	for (let visited = 0; cursor !== null; visited++) {
		if (visited >= MAX_NAVIGATION_ENTRIES) return;
		const entry = manager.getEntry(cursor);
		if (!entry) return;
		cursor = entry.parentId;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const { content, timestamp } = entry.message;
		remaining -= content.length;
		if (remaining < 0) return;
		for (const block of content) {
			if (block.type !== "toolCall" || !candidates.has(block.id)) continue;
			found.set(block.id, found.has(block.id) ? null : { turn: entry.id, name: block.name, at: timestamp });
		}
	}
	for (const [call, matches] of candidates) {
		const match = found.get(call);
		if (!match || !ID.test(match.turn) || !safe(match.turn, mask)) continue;
		for (const { edit, turn, name, at } of matches) {
			if (match.name !== name || match.at !== at || (turn !== undefined && turn !== match.turn)) continue;
			edit.turn = match.turn;
			edit.call = call;
		}
	}
}

/** Browse only recorded evidence. This never reads a workspace file, launches a tool, or infers a patch. */
export async function companionChanges(
	dir: string,
	root: string,
	manager: SessionManager | undefined,
	mask: Mask,
	file?: string,
	record?: string,
): Promise<CompanionChanges> {
	const result: CompanionChanges = { edits: [], truncated: false };
	if (!path.isAbsolute(dir) || !path.isAbsolute(root)) return result;
	if (file !== undefined && (!safePath(file) || !safe(file, mask))) return result;
	if (record !== undefined && (file === undefined || !ID.test(record))) return result;
	const journal = new ChangeJournal(dir);
	const { rows, truncated } = await journal.evidence();
	result.truncated = truncated;
	const resolved = new Set<string>();
	const navigation = new Map<string, NavigationCandidate[]>();
	let selected: EvidenceRow | undefined;
	let size = 0;
	for (let index = rows.length - 1; index >= 0; index--) {
		const row = rows[index]!;
		const observed = row.record;
		const relative = relativePath(root, observed.path);
		if (!relative || (file !== undefined && file !== relative)) continue;
		const key = `${relative}\0${row.id}`;
		if (resolved.has(key)) continue;
		resolved.add(key);
		if (observed.type === "edit-noop" || observed.execution?.shareable === false || !safe(relative, mask)) continue;
		if (!selected && file !== undefined && (record === undefined || record === row.id)) selected = row;
		const actor = ID.test(observed.agent) && safe(observed.agent, mask) ? observed.agent : "Unknown";
		const tool = ID.test(observed.tool) && safe(observed.tool, mask) ? observed.tool : "unknown";
		size += Buffer.byteLength(relative) + actor.length + tool.length + row.id.length + 96;
		if (result.edits.length === MAX_EDITS || size > MAX_LIST_BYTES) {
			result.truncated = true;
			if (file === undefined || selected) break;
			continue;
		}
		const edit: CompanionEdit = {
			path: relative,
			record: row.id,
			actor,
			tool,
			at: observed.at,
			confirmed: observed.type === "change" && observed.verified === true && observed.intent !== undefined,
		};
		result.edits.push(edit);
		const execution = observed.execution;
		if (
			execution &&
			typeof execution.call === "string" &&
			CALL_ID.test(execution.call) &&
			safe(execution.call, mask) &&
			typeof execution.messageAt === "number" &&
			Number.isSafeInteger(execution.messageAt)
		) {
			const item = { edit, turn: execution.turn, name: execution.callName ?? edit.tool, at: execution.messageAt };
			const matches = navigation.get(execution.call);
			if (matches) matches.push(item);
			else navigation.set(execution.call, [item]);
		}
	}
	attachNavigation(navigation, manager, mask);
	if (file === undefined || !selected) return result;
	const patch: CompanionEditPatch = { path: file, before: null, after: null, note: null };
	result.patch = patch;
	if (selected.record.type !== "change") {
		patch.note = "The tool started this change, but its effect was not confirmed.";
		return result;
	}
	if (selected.record.verified !== true || selected.record.intent === undefined) {
		patch.note = "A file change was reported, but it was not confirmed as this tool's work.";
		return result;
	}
	const chain: ChangeRecord[] = [];
	for (let index = rows.indexOf(selected); index >= 0; index--) {
		const entry = rows[index]!.record;
		if (entry.path !== selected.record.path || entry.type !== "change") continue;
		chain.push(entry);
		if (entry.base !== undefined || entry.edit === undefined) break;
	}
	const recorded = await journal.evidencePatch(chain.reverse());
	if (!recorded) {
		patch.note = "The recorded text is unavailable or too large to preview.";
		return result;
	}
	for (const text of [recorded.before, recorded.after]) {
		if (text === null) continue;
		if (!safe(text, mask) || CONTROL.test(text)) {
			patch.note = "The recorded text is not safe to share.";
			return result;
		}
	}
	patch.before = recorded.before;
	patch.after = recorded.after;
	return result;
}
