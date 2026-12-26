import { plainTranscriptText, transcriptLine } from "@oh-my-pi/pi-tui/term/transcript-cells";
import { padTo, replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { OverlayInput, OverlayProjection } from "../ui/shell/shell";
import type { InteractiveModeContext } from "./types";

export const DIALOG_MAX_COLUMNS = 320;
export const DIALOG_MAX_ROWS = 160;
const DIALOG_MAX_BYTES = 128 * 1024;
const MAX_PAINTED_ROW = 16 * 1024;

/** Bind an opted-in screen to the session and branch that created it. */
export function companionOverlayScope(ctx: Pick<InteractiveModeContext, "session" | "sessionManager">): () => boolean {
	const { session, sessionManager } = ctx;
	const id = session.sessionId;
	const epoch = session.transcriptEpoch;
	const navigation = sessionManager?.branchNavigationRevision;
	return () =>
		session === ctx.session &&
		sessionManager === ctx.sessionManager &&
		id === session.sessionId &&
		epoch === session.transcriptEpoch &&
		navigation === sessionManager?.branchNavigationRevision;
}

export interface ProjectedDialog {
	id: string;
	cols: number;
	lines: string[];
	fallback?: "interactive" | "recovery";
}

export interface DialogAction {
	op: "dialog";
	target: string;
	key: string;
	x: number;
	y: number;
}

const KEYS = {
	up: "\x1b[A",
	down: "\x1b[B",
	left: "\x1b[D",
	right: "\x1b[C",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	home: "\x1b[H",
	end: "\x1b[F",
	enter: "\r",
	tab: "\t",
	escape: "\x1b",
	space: " ",
	r: "r",
	d: "d",
	"?": "?",
} as const;

export function overlayEvent(action: DialogAction, frame: ProjectedDialog): OverlayInput | undefined {
	const { x, y, key } = action;
	if (
		!Number.isSafeInteger(x) ||
		!Number.isSafeInteger(y) ||
		x < 0 ||
		y < 0 ||
		x >= frame.cols ||
		y >= frame.lines.length
	)
		return undefined;
	if (frame.fallback === "recovery") return undefined;
	if (frame.fallback === "interactive") {
		if (key === "backspace") return { type: "key", key: { id: key, kind: "press", raw: "\x7f" } };
		if (key.startsWith("text:")) {
			const text = key.slice(5);
			if (!text || Buffer.byteLength(text) > 256 || /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(text))
				return undefined;
			if (text.length !== 1) return { type: "paste", paste: { text } };
			return { type: "key", key: { id: text, kind: "press", raw: text, text } };
		}
	}
	if (key === "click" || key === "wheelUp" || key === "wheelDown") {
		const button = key === "click" ? "left" : key === "wheelUp" ? "wheel-up" : "wheel-down";
		return { type: "mouse", mouse: { col: x, row: y, button, action: "press", mods: [] } };
	}
	if (!Object.hasOwn(KEYS, key)) return undefined;
	const raw = KEYS[key as keyof typeof KEYS];
	return { type: "key", key: { id: key, kind: "press", raw, text: raw.length === 1 && raw >= " " ? raw : undefined } };
}

function clean(text: string): string {
	return replaceTabs(sanitizeText(text)).replace(/[\n\u2028\u2029\p{Bidi_Control}]/gu, "");
}

function cells(row: string): string {
	if (!row.includes("\x1b]66;")) return clean(plainTranscriptText(row));
	// Keep the cells a sized glyph occupies even though the wire has no text-sizing attribute.
	const { text, cells } = transcriptLine(row);
	let line = "";
	for (const cell of cells) line += padTo(clean(text.slice(cell.start, cell.end)), cell.width);
	return line;
}

export interface DialogRows {
	lines: string[];
	redacted: Set<number>;
}

/** Strip styling and mask before bounding text. A redacted row keeps its cell coordinates. */
export function overlayRows(frame: OverlayProjection, mask: (text: string) => string): DialogRows | undefined {
	const { columns, rows } = frame;
	if (
		!Number.isSafeInteger(columns) ||
		!Number.isSafeInteger(rows) ||
		columns < 1 ||
		columns > DIALOG_MAX_COLUMNS ||
		rows < 1 ||
		rows > DIALOG_MAX_ROWS
	)
		return undefined;
	const lines: string[] = [];
	const redacted = new Set<number>();
	let bytes = DIALOG_MAX_BYTES;
	for (let at = 0; at < rows; at++) {
		const raw = frame.lines[at] ?? "";
		if (raw.length > MAX_PAINTED_ROW) return undefined;
		let text = cells(raw);
		if (mask(text) !== text) {
			redacted.add(at);
			text = "";
		}
		const line = padTo(text, columns);
		bytes -= Buffer.byteLength(line);
		if (bytes < 0) return undefined;
		lines.push(line);
	}
	// Some secrets cross rows after wrapping. Withhold the frame instead of shipping fragments.
	const trimmed = lines.map(line => line.trim());
	const wrapped = trimmed.join("\n");
	const unwrapped = trimmed.join("");
	if (mask(wrapped) !== wrapped || mask(unwrapped) !== unwrapped) return undefined;
	return { lines, redacted };
}
