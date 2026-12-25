import type { ImageContent } from "@oh-my-pi/pi-ai";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { redactMemorySecrets } from "../memory-backend/redact";
import { PLACEHOLDER_RE } from "../secrets/placeholder";
import type { SessionEntry, SessionMessageEntry } from "../session/session-entries";
import { userTurnForRewind } from "../session/user-turn-rewind";
import { truncateHeadBytes } from "../tools/streaming-output";
import type { InteractiveModeContext } from "./types";

const PAGE_SIZE = 40;
const EXCERPT_BYTES = 1024;
const EDIT_BYTES = 8192;
const SCAN_CHARS = 128 * 1024;
const REDACTED = "[redacted]";
const ID = /^[A-Za-z0-9_-]{1,128}$/u;

export type CompanionTurnAction =
	| { op: "editTurn"; target: string; text: string }
	| { op: "rewind" | "forkTurn"; target: string };

type Mask = (text: string) => string;

interface Turn {
	id: string;
	role: "user" | "assistant";
	text: string;
	editable: boolean;
	images: number;
}

export interface CompanionTurns {
	/** Undefined when turns cannot be read or changed; null is the empty branch. */
	leaf(): string | null | undefined;
	entries(): readonly SessionEntry[];
	execute(
		action: CompanionTurnAction,
		target: SessionMessageEntry,
		verifyLink: () => void,
	): Promise<string | undefined>;
}

interface TurnInput {
	dispatching(): boolean;
	refreshIdentity(): void;
	validate(text: string): void;
	submit(text: string, id: string, images: ImageContent[], verify: () => void): Promise<void>;
}

/** Only fixed, content-free errors from this feature are safe to publish. */
export class CompanionTurnError extends Error {}

export function isCompanionTurnId(id: unknown): id is string {
	return typeof id === "string" && ID.test(id);
}

function turnText(entry: SessionMessageEntry): { raw: string | undefined; plain: boolean; images: number } {
	const { message } = entry;
	if (message.role !== "user" && message.role !== "assistant") return { raw: undefined, plain: false, images: 0 };
	const { content } = message;
	let plain = true;
	let images = 0;
	let raw: string | undefined = "";
	const add = (text: string) => {
		if (raw === undefined) return;
		raw = raw.length + text.length <= SCAN_CHARS ? raw + text : undefined;
	};
	const rich = message.role === "user" ? message.richText : undefined;
	if (rich) {
		// Only the authored text of a structured input is safe to list. Never expand a
		// paste, secret, mention, or local attachment reference into the chooser.
		for (const part of rich) {
			if (typeof part === "string") add(part);
			else if (part.type === "md") add(part.data);
			else if (part.type !== "image") plain = false;
		}
	}
	if (typeof content === "string") {
		if (!rich) add(content);
	} else {
		for (const part of content) {
			if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") images++;
			else if (part.type !== "text") plain = false;
			if (!rich && part.type === "text") add(part.text);
		}
	}
	return { raw, plain, images };
}

function turnRole(entry: SessionEntry, mask: Mask): Turn["role"] | undefined {
	if (entry.type !== "message") return undefined;
	const { message } = entry;
	if (
		message.role !== "assistant" &&
		(message.role !== "user" || message.synthetic || message.attribution === "agent" || message.duringLiveCall)
	) {
		return undefined;
	}
	if (isCompanionTurnId(entry.id) && redactMemorySecrets(mask(entry.id)) === entry.id) return message.role;
	return undefined;
}

function describeTurn(entry: SessionMessageEntry, role: Turn["role"], mask: Mask): Turn {
	const { raw, plain, images } = turnText(entry);
	if (raw === undefined) return { id: entry.id, role, editable: false, images, text: "…" };
	// Redact before truncation: a clipped credential could escape the redactor. Journal
	// entries can already contain a secret placeholder, which normal masking preserves.
	const masked = redactMemorySecrets(mask(raw)).replace(PLACEHOLDER_RE, REDACTED);
	const editable =
		role === "user" &&
		plain &&
		(raw.trim().length > 0 || images > 0) &&
		masked === raw &&
		!raw.toLowerCase().includes(REDACTED) &&
		Buffer.byteLength(raw) <= EDIT_BYTES;
	const text =
		editable || Buffer.byteLength(masked) <= EXCERPT_BYTES
			? masked
			: `${truncateHeadBytes(masked, EXCERPT_BYTES - 3).text}…`;
	return { id: entry.id, role, text, editable, images };
}

export function companionTurnPage(
	entries: readonly SessionEntry[],
	before: string | undefined,
	mask: Mask,
): {
	items: Turn[];
	before?: string;
} {
	const items: Turn[] = [];
	let end = entries.length;
	if (before !== undefined) {
		end = entries.findLastIndex(entry => entry.id === before);
		if (end < 0 || !turnRole(entries[end]!, mask))
			throw new CompanionTurnError("The message list changed. Open it again.");
	}
	for (let i = end - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type !== "message") continue;
		const role = turnRole(entry, mask);
		if (!role) continue;
		if (items.length === PAGE_SIZE) return { items, before: items[items.length - 1]!.id };
		items.push(describeTurn(entry, role, mask));
	}
	return { items };
}

export function requireCompanionTurn(
	entries: readonly SessionEntry[],
	action: CompanionTurnAction,
	mask: Mask,
): SessionMessageEntry {
	const target = entries.findLast(entry => entry.id === action.target);
	const role = target && turnRole(target, mask);
	if (target?.type !== "message" || !role) throw new CompanionTurnError("That message is not on the current branch.");
	if (action.op === "editTurn") {
		if (!describeTurn(target, role, mask).editable)
			throw new CompanionTurnError("That message cannot be edited here.");
		if (Buffer.byteLength(action.text) > EDIT_BYTES || sanitizeText(action.text) !== action.text) {
			throw new CompanionTurnError("The edited prompt contains unsupported text or is too long.");
		}
	}
	return target;
}

export function createCompanionTurns(mode: InteractiveModeContext, input: TurnInput): CompanionTurns {
	const eligible = () => {
		const session = mode.session;
		return (
			!mode.isShuttingDown &&
			!mode.shutdownRequested &&
			!mode.collabGuest &&
			mode.viewSession === session &&
			!mode.isBtwFocused &&
			mode.tangentFocus === undefined &&
			!mode.vibeModeEnabled &&
			!mode.editorAreaDialogOpen() &&
			!mode.shell.overlays.open() &&
			!mode.approvalOwnsComposer &&
			!mode.hasPendingSubmission() &&
			!mode.yieldCompaction &&
			mode.compactionQueuedMessages.length === 0 &&
			!session.isSessionTransitioning &&
			!session.isRunActive &&
			!session.isBusyForSnapshot &&
			!session.hasAdmittedSubmission &&
			!session.hasPendingWake &&
			session.queuedMessageCount === 0 &&
			!session.agent.hasQueuedMessages()
		);
	};
	return {
		leaf: () => (eligible() && !input.dispatching() ? mode.sessionManager.getLeafId() : undefined),
		entries: () => mode.sessionManager.getBranchView(),
		async execute(action, target, verifyLink) {
			const session = mode.session;
			const manager = session.sessionManager;
			const id = manager.getSessionId();
			const file = manager.getSessionFile();
			const sourceHeader = manager.getHeader();
			const navigation = manager.branchNavigationRevision;
			const epoch = session.transcriptEpoch;
			const verify = (submitting = false) => {
				verifyLink();
				if (
					mode.session !== session ||
					!eligible() ||
					(!submitting && input.dispatching()) ||
					session.transcriptEpoch !== epoch
				) {
					throw new CompanionTurnError("The terminal changed sessions or is no longer idle.");
				}
			};
			verify();
			const draft = action.op === "editTurn" ? userTurnForRewind(manager, target) : undefined;
			if (action.op === "editTurn" && draft) {
				if (!action.text.trim() && !draft.images.length)
					throw new CompanionTurnError("Enter an edited prompt first.");
				if (draft.images.length && !session.model?.input.includes("image")) {
					throw new CompanionTurnError("The current model does not accept the original images.");
				}
				input.validate(action.text);
			}
			if (action.op === "forkTurn") {
				if (!file || !manager.isSessionOnDisk())
					throw new CompanionTurnError("This session has not been saved yet.");
				verify();
				if (!(await session.fork(target.id, { requireIdle: true })))
					throw new CompanionTurnError("The fork was cancelled.");
				verify();
				const header = manager.getHeader();
				if (
					manager.getSessionId() === id ||
					manager.branchNavigationRevision !== navigation ||
					header?.parentSession !== file ||
					header.forkTrigger !== "fork" ||
					!manager.getEntry(target.id)
				) {
					throw new CompanionTurnError("The terminal switched to a different session.");
				}
			} else {
				verify();
				const result = await session.navigateTree(target.id, { requireIdle: true });
				verify();
				if (result.cancelled) throw new CompanionTurnError("The rewind was cancelled.");
				const moved = manager.branchNavigationRevision - navigation;
				if (
					manager.getSessionId() !== id ||
					manager.getHeader() !== sourceHeader ||
					moved < 0 ||
					moved > 1 ||
					(draft && (moved !== 1 || result.editorText !== draft.text))
				) {
					throw new CompanionTurnError("The terminal switched to a different branch.");
				}
				// Rewind may append model metadata at the landing point, but nothing from
				// another conversation may be between the edited prompt and its old parent.
				if (draft) {
					let leaf = manager.getLeafId();
					while (leaf !== draft.parentId) {
						const entry = leaf === null ? undefined : manager.getEntry(leaf);
						if (entry?.type !== "model_preset")
							throw new CompanionTurnError("The terminal switched to a different branch.");
						leaf = entry.parentId;
					}
				}
			}
			const destination = manager.getSessionId();
			const destinationHeader = manager.getHeader();
			const destinationNavigation = manager.branchNavigationRevision;
			const destinationLeaf = manager.getLeafId();
			const verifyDestination = (submitting = false) => {
				verify(submitting);
				if (
					manager.getSessionId() !== destination ||
					manager.getHeader() !== destinationHeader ||
					manager.branchNavigationRevision !== destinationNavigation ||
					manager.getLeafId() !== destinationLeaf
				) {
					throw new CompanionTurnError("The terminal changed before the message action could finish.");
				}
			};
			if (action.op === "forkTurn") {
				mode.resetObserverRegistry();
				input.refreshIdentity();
			}
			mode.eventController.resetTranscriptAnchors();
			mode.clearTransientSessionUi({ sessionReplaced: action.op === "forkTurn" });
			verifyDestination();
			await mode.renderInitialMessages({ clearTerminalHistory: true });
			verifyDestination();
			await mode.reloadTodos();
			verifyDestination();
			mode.statusLine.refresh();
			if (action.op === "editTurn" && draft) {
				await input.submit(action.text, destination, draft.images, () => verifyDestination(true));
			}
			return action.op === "forkTurn" ? destination : undefined;
		},
	};
}
