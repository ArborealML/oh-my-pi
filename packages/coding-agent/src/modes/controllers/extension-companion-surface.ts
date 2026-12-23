import { createRoot, effect, type Signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { observePaint } from "@oh-my-pi/pi-tui/term/paint";
import { widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
import type { Shell } from "../../ui/shell/shell";
import { CompanionAnswerRejected } from "../companion-bridge";
import type { PublishCompanionDialog } from "./extension-companion-dialogs";

const KEY_LABELS = ["Up", "Down", "Left", "Right", "Enter", "Space"];
const KEYS = ["\x1b[A", "\x1b[B", "\x1b[D", "\x1b[C", "\r", " "];
const PASTE = KEY_LABELS.length;
const MAX_FRAME_TEXT = 32 * 1024;

interface PaintedView {
	readonly title: string;
	readonly width: number;
	readonly height: number | undefined;
	readonly version: number;
	readonly localInput: number;
}

/** Capture terminal paints of this view only. A native rows view can report its own existing canvas paint. */
export class CompanionExtensionSurface {
	#node?: UiNode;
	#paint?: PaintedView;
	#focused?: UiNode;
	#size?: { columns: number; rows: number };
	#localInput = 0;
	#sent?: { frame: PaintedView; focus: UiNode; claimed: boolean };
	#queued = false;
	#closed = false;
	#cleanup?: () => void;

	constructor(
		private readonly shell: Shell,
		private readonly revision: Signal<number>,
		private readonly publish: PublishCompanionDialog,
		private readonly humanWait: boolean,
	) {}

	mount(node: UiNode, canvas: boolean): void {
		if (this.#closed) return;
		this.#node = node;
		const observe =
			canvas || this.shell.native()
				? undefined
				: observePaint(node, (rows, width, height) => this.paint(rows, width, height));
		const watchInput = this.shell.interceptInput(event => {
			if (
				event.type === "focus" ||
				(this.#focused && (event.type === "key" || event.type === "paste" || event.type === "mouse"))
			) {
				this.#localInput++;
				if (canvas) this.revision.set(this.revision.peek() + 1);
				this.#schedule();
				this.shell.host?.requestFrame();
			}
			return false;
		});
		const watchTarget = createRoot(dispose => {
			effect(() => {
				const focus = this.shell.focused();
				const next = focus && pathTo([node], focus).length > 0 ? focus : undefined;
				const size = this.shell.size();
				const ready = this.shell.host?.inputAvailable;
				this.revision();
				untrack(() => {
					const changed = this.#size && (this.#focused !== next || this.#size !== size);
					this.#focused = next;
					this.#size = size;
					if (changed || ready === false) this.#localInput++;
					if (canvas && changed) this.revision.set(this.revision.peek() + 1);
					this.#schedule();
					this.shell.host?.requestFrame();
				});
			});
			return dispose;
		});
		this.#cleanup = () => {
			watchTarget();
			watchInput();
			observe?.();
		};
	}

	paint(rows: readonly string[], width: number, height?: number): void {
		if (this.#closed) return;
		// Don't clip an actionable surface: if its full painted text cannot fit, leave it local.
		let size = 0;
		for (const row of rows) {
			size += row.length + 1;
			if (size > MAX_FRAME_TEXT) break;
		}
		const title = size <= MAX_FRAME_TEXT ? Bun.stripANSI(rows.join("\n")) : "";
		const version = this.revision.peek();
		if (
			this.#paint?.title === title &&
			this.#paint.width === width &&
			this.#paint.height === height &&
			this.#paint.version === version &&
			this.#paint.localInput === this.#localInput
		)
			return;
		this.#paint = { title, width, height, version, localInput: this.#localInput };
		this.#schedule();
	}

	#schedule(): void {
		if (this.#queued || this.#closed) return;
		this.#queued = true;
		queueMicrotask(() => {
			this.#queued = false;
			if (!this.#closed) this.#sync();
		});
	}

	#sync(): void {
		const frame = this.#paint;
		const focus = this.#focused;
		const node = this.#node;
		if (!node || !frame?.title.trim() || !focus || !this.shell.host?.inputAvailable) {
			if (this.#sent) {
				this.#sent = undefined;
				this.publish(undefined);
			}
			return;
		}
		// The old decision stays visible while a new paint is pending, but its callback is already stale.
		if (frame.localInput !== this.#localInput || frame.version !== this.revision.peek()) return;
		if (this.#sent?.frame === frame && this.#sent.focus === focus && !this.#sent.claimed) return;
		const path = pathTo([node], focus);
		const widget = widgetFor(focus);
		const keys = path.some(part => part.handlers.onKey) || Boolean(widget?.key);
		const paste = path.some(part => part.handlers.onPaste) || Boolean(widget?.paste);
		if (!keys && !paste) {
			if (this.#sent) this.publish(undefined);
			this.#sent = undefined;
			return;
		}
		const sent = { frame, focus, claimed: false };
		this.#sent = sent;
		const size = this.#size;
		const options = [...(keys ? KEY_LABELS : []), ...(paste ? ["Paste"] : [])];
		this.publish({
			title: frame.title,
			options,
			surface: true,
			humanWait: this.humanWait,
			input: paste ? { value: "", multiline: true } : undefined,
			answer: (choice, text) => {
				const host = this.shell.host;
				if (host?.inputAvailable) host.presentNow();
				if (
					this.#closed ||
					this.#sent !== sent ||
					sent.claimed ||
					host?.inputAvailable !== true ||
					this.#paint !== frame ||
					this.shell.size() !== size ||
					this.shell.focused() !== focus ||
					frame.localInput !== this.#localInput ||
					frame.version !== this.revision.peek()
				) {
					throw new CompanionAnswerRejected("The extension view changed. Use the current view.");
				}
				const pasting = paste && choice === (keys ? PASTE : 0);
				const pastedText = pasting ? text?.replace(/\r\n?/g, "\n") : undefined;
				if (pasting && (pastedText === undefined || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(pastedText))) {
					throw new CompanionAnswerRejected("Paste must contain plain text.");
				}
				if (!pasting && (!keys || text !== undefined || (choice !== null && KEYS[choice] === undefined))) {
					throw new CompanionAnswerRejected("That control does not match the extension view.");
				}
				const event =
					pastedText !== undefined
						? { type: "paste" as const, paste: { text: pastedText } }
						: decodeInput(choice === null ? "\x1b" : KEYS[choice]!)[0];
				if (!event) throw new CompanionAnswerRejected("That control does not match the extension view.");
				sent.claimed = true;
				try {
					if (!this.shell.inputWithin(node, focus, event)) {
						throw new Error("The focused extension control did not handle that input.");
					}
				} finally {
					// An interceptor can consume input without changing the observed paint.
					this.#schedule();
				}
			},
		});
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#cleanup?.();
		if (this.#sent) {
			this.#sent = undefined;
			this.publish(undefined);
		}
	}
}
