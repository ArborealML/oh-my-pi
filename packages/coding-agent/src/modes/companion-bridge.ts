import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { truncateHeadBytes } from "../tools/streaming-output";
import { CompanionAlerts, type CompanionAlertPolicy } from "./companion-alerts";
import type { CompanionControls, ControlAction, ControlState } from "./companion-controls";

const FRAME_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_TEXT_BYTES = 512 * 1024;
const MESSAGE_BYTES = 8 * 1024;
const STREAM_BYTES = 32 * 1024;
const MAX_MESSAGES = 200;
const MAX_COMMANDS = 2_048;
export const MAX_COMPANION_DECISION_OPTIONS = 128;
const FLUSH_MS = 80;
const POLL_MS = 250;
const COMMAND_POLL_MS = 1_000;
const ELLIPSIS = "…";
const TERMINAL_DIALOG_NOTICE = "Finish the open dialog in the terminal.";

interface Message {
	role: string;
	text: string;
}

interface Decision {
	id: string;
	wait?: string;
	input?: { value: string; multiline: boolean };
	title: string;
	options: string[];
}

interface SessionView {
	id: string;
	title: string;
	project: string;
	busy: boolean;
	terminalOnly: boolean;
	transitioning: boolean;
	transcriptEpoch: number;
	navigation: number;
	messages: readonly AgentMessage[];
	partial: AgentMessage | null;
}

interface CompanionHost {
	controls?: CompanionControls;
	complete?(text: string, signal: AbortSignal): Promise<string[]>;
	view(): SessionView;
	commands(): Iterable<string>;
	submit(text: string, sessionId: string): Promise<void>;
	mask(text: string): string;
}

type Action = { id: string; request: string } & (
	| { type: "submit"; text: string; revision: string }
	| { type: "answer"; decision: string; choice: number | null; text?: string }
	| { type: "control"; revision: string; action: ControlAction | { op: "notify"; policy: CompanionAlertPolicy } }
	| { type: "complete"; revision: string; text: string }
);

export interface CompanionDialog {
	title: string;
	options: readonly string[];
	answer: (choice: number | null, text?: string) => void;
	surface?: boolean;
	humanWait?: boolean;
	input?: Decision["input"];
}

/** Reject an answer before delivering it, leaving an unchanged question available for retry. */
export class CompanionAnswerRejected extends Error {}

interface Dialog {
	sessionId: string;
	navigation: number;
	remote?: { decision: Decision; answer: CompanionDialog["answer"]; claimed: boolean };
	wait?: string;
}

interface SentView {
	controls?: ControlState;
	policy?: CompanionAlertPolicy;
	revision: string;
	id: string;
	title: string;
	project: string;
	busy: boolean;
	messages: Message[];
	commands: string[];
	decision?: Decision;
	notice?: string;
	stream: string;
}

export interface CompanionOptions {
	port: number;
	token: string;
}

export function companionOptions(token: string | undefined, port: string | undefined): CompanionOptions | undefined {
	if (token === undefined) return undefined;
	if (!/^[A-Za-z0-9]{32,256}$/.test(token)) {
		throw new Error("OMP_BRIDGE_TOKEN must contain 32 to 256 ASCII letters or digits.");
	}
	const number = port === undefined ? 47821 : Number(port);
	if ((port !== undefined && !/^\d+$/.test(port)) || !Number.isInteger(number) || number < 1 || number > 65535) {
		throw new Error("OMP_HUB_PORT must be a port number between 1 and 65535.");
	}
	return { port: number, token };
}

/** One terminal-owned live session. Frames sent on a lost connection are never queued or replayed. */
export class CompanionBridge {
	#socket: WebSocket | undefined;
	#retryTimer: NodeJS.Timeout | undefined;
	#flushTimer: NodeJS.Timeout | undefined;
	#pollTimer: NodeJS.Timeout | undefined;
	#dialTimer: NodeJS.Timeout | undefined;
	#attempt = 0;
	#closed = false;
	#submitting = false;
	#controlling = false;
	#controls?: ControlState;
	#policy?: CompanionAlertPolicy;
	#starting = false;
	#incarnation = crypto.randomUUID();
	#generation = 0;
	#alerts = new CompanionAlerts(message => this.notice(message));
	#dialogs = new Set<Dialog>();
	#notice: { sessionId: string; text: string; key?: string } | undefined;
	#last: SentView | undefined;
	#transcriptDirty = true;
	#commandRefresh = 0;
	#epoch = -1;
	#sourceMessages: readonly AgentMessage[] | undefined;
	#sourceTail: AgentMessage | undefined;
	#sourceLength = 0;
	#partial: AgentMessage | null = null;
	#streamDirty = true;

	constructor(
		private readonly options: CompanionOptions,
		private readonly host: CompanionHost,
	) {}

	start(starting = false): void {
		this.#starting = starting;
		this.#connect();
	}

	ready(): void {
		this.#starting = false;
		this.#generation++;
		this.commandsChanged();
	}

	#revision(view: SessionView): string {
		return `${this.#incarnation}:${this.#generation}:${view.navigation}:${view.transcriptEpoch}`;
	}

	close(): void {
		this.#closed = true;
		this.host.controls?.dispose();
		clearTimeout(this.#retryTimer);
		clearTimeout(this.#dialTimer);
		clearTimeout(this.#flushTimer);
		clearInterval(this.#pollTimer);
		const socket = this.#socket;
		this.#socket = undefined;
		socket?.close(1000);
	}

	beginRun(): void {
		this.#generation++;
		this.#alerts.begin(this.host.view().id);
	}

	onSessionEvent(event: AgentSessionEvent): void {
		if (event.type === "agent_start" || event.type === "agent_end") {
			this.#generation++;
			this.#alerts.onEvent(this.host.view().id, event);
		}
		switch (event.type) {
			case "message_update":
				if (event.assistantMessageEvent.type !== "text_delta") return;
				this.#streamDirty = true;
				break;
			case "message_start":
				this.#streamDirty = true;
				break;
			case "message_end":
			case "agent_end":
			case "agent_pause":
			case "manual_compaction_end":
			case "auto_compaction_end":
				this.#transcriptDirty = true;
				this.#streamDirty = true;
				break;
			case "agent_start":
			case "manual_compaction_start":
			case "auto_compaction_start":
				break;
			default:
				return;
		}
		this.changed();
	}

	changed(): void {
		if (this.#socket?.readyState !== WebSocket.OPEN || this.#flushTimer) return;
		this.#flushTimer = setTimeout(() => {
			this.#flushTimer = undefined;
			this.#flush();
		}, FLUSH_MS).unref();
	}

	commandsChanged(): void {
		this.#commandRefresh = 0;
		this.changed();
	}

	notice(text: string | undefined, key?: string): void {
		if (text === undefined && this.#notice?.key !== key) return;
		this.#notice = text === undefined ? undefined : { sessionId: this.host.view().id, text: this.#text(text), key };
		this.changed();
	}

	/** The release is called by the same settlement that hides the terminal dialog. */
	presentDialog(remote?: CompanionDialog): (() => void) & { update(remote?: CompanionDialog): void } {
		const view = this.host.view();
		const dialog: Dialog = { sessionId: view.id, navigation: view.navigation };
		this.#dialogs.add(dialog);
		const clearWait = () => {
			if (dialog.wait) this.#alerts.resolve(dialog.wait);
			dialog.wait = undefined;
		};
		const release = () => {
			if (!this.#dialogs.delete(dialog)) return;
			clearWait();
			this.#generation++;
			this.changed();
		};
		const update = (presentation?: CompanionDialog) => {
			if (!this.#dialogs.has(dialog)) return;
			dialog.remote = undefined;
			const human = presentation && (!presentation.surface || presentation.humanWait === true);
			if (
				presentation &&
				presentation.options.length &&
				presentation.options.length <= MAX_COMPANION_DECISION_OPTIONS
			) {
				const title = this.#decisionText(presentation.title, STREAM_BYTES);
				const options = presentation.options.map(option => this.#decisionText(option, 2048));
				const input = presentation.input;
				const safe =
					!input || (Buffer.byteLength(input.value) <= 65536 && this.#masked(input.value) === input.value);
				if (title && safe && options.every(option => option !== undefined)) {
					const id = crypto.randomUUID();
					if (human && !dialog.wait) {
						dialog.wait = id;
						this.#alerts.present(dialog.sessionId, id);
					}
					dialog.remote = {
						decision: { id, title, options, input, wait: human && dialog.wait !== id ? dialog.wait : undefined },
						answer: presentation.answer,
						claimed: false,
					};
				}
			}
			if (!human || !dialog.remote) clearWait();
			this.#generation++;
			this.changed();
		};
		update(remote);
		return Object.assign(release, { update });
	}

	#connect(): void {
		if (this.#closed || this.#socket) return;
		let socket: WebSocket;
		try {
			socket = new WebSocket(`ws://127.0.0.1:${this.options.port}/v2/bridge`, {
				headers: { Authorization: `Bearer ${this.options.token}` },
			});
		} catch {
			this.#scheduleReconnect();
			return;
		}
		this.#socket = socket;
		this.#dialTimer = setTimeout(() => socket.close(), 5_000).unref();
		socket.onopen = () => {
			if (this.#socket !== socket) return;
			clearTimeout(this.#dialTimer);
			this.#attempt = 0;
			this.#last = undefined;
			this.#flush();
			// The terminal also has unbridged pickers and commands that register while idle.
			// Observe their metadata without publishing or rebuilding unchanged transcripts.
			this.#pollTimer = setInterval(() => this.changed(), POLL_MS).unref();
		};
		socket.onmessage = event => {
			if (this.#socket !== socket) return;
			const action = parseAction(event.data);
			if (action) void this.#receive(socket, action);
		};
		socket.onclose = () => {
			if (this.#socket !== socket) return;
			clearTimeout(this.#dialTimer);
			clearTimeout(this.#flushTimer);
			clearInterval(this.#pollTimer);
			this.#flushTimer = undefined;
			this.#socket = undefined;
			this.#scheduleReconnect();
		};
	}

	#scheduleReconnect(): void {
		if (this.#closed) return;
		const ms = Math.min(15_000, 250 * 2 ** Math.min(this.#attempt++, 6));
		this.#retryTimer = setTimeout(() => this.#connect(), ms * (0.8 + Math.random() * 0.2)).unref();
	}

	#send(socket: WebSocket | undefined, frame: object): void {
		if (!socket || this.#socket !== socket || socket.readyState !== WebSocket.OPEN) return;
		// A stalled local connection must not grow an unbounded queue of snapshots.
		if (socket.bufferedAmount > FRAME_BYTES) {
			socket.close(1008, "Companion link is not reading frames");
			return;
		}
		try {
			socket.send(JSON.stringify(frame));
		} catch {
			socket.close();
		}
	}

	#activeDialog(id: string): Dialog | undefined {
		if (this.#dialogs.size !== 1) return undefined;
		for (const dialog of this.#dialogs)
			if (dialog.sessionId === id && dialog.navigation === this.host.view().navigation) return dialog;
		return undefined;
	}

	#observeControls(view: SessionView): void {
		const next = this.host.controls?.snapshot();
		const policy = this.#alerts.enabled ? this.#alerts.policy(view.id) : undefined;
		if (!Bun.deepEquals(next, this.#controls) || !Bun.deepEquals(policy, this.#policy)) {
			// Streaming inspection text is display-only. A changing agent transcript
			// must not invalidate every click, but a different generation must.
			if (
				next?.running !== this.#controls?.running ||
				next?.recall !== this.#controls?.recall ||
				!Bun.deepEquals(next?.queue, this.#controls?.queue) ||
				!Bun.deepEquals(next?.agents, this.#controls?.agents) ||
				!Bun.deepEquals(policy, this.#policy)
			)
				this.#generation++;
			this.#controls = next;
			this.#policy = policy;
		}
	}

	async #control(
		socket: WebSocket,
		command: Extract<Action, { type: "control" | "complete" }>,
		view: SessionView,
	): Promise<boolean> {
		const controls = this.host.controls;
		if (!controls || this.#starting) throw new Error("Session controls are not ready.");
		this.#observeControls(view);
		const verify = () => {
			const current = this.host.view();
			if (
				socket !== this.#socket ||
				socket.readyState !== WebSocket.OPEN ||
				current.transitioning ||
				current.id !== view.id ||
				current.navigation !== view.navigation ||
				current.transcriptEpoch !== view.transcriptEpoch
			)
				throw new Error("The session changed. Review it before trying again.");
		};
		if (command.revision !== this.#revision(view))
			throw new Error("The session changed. Review it before trying again.");
		if (command.type === "complete") {
			if (
				!this.host.complete ||
				view.busy ||
				view.terminalOnly ||
				this.#dialogs.size ||
				!/^\/\S+\s[^\r\n]*$/u.test(command.text)
			)
				throw new Error("Choose a command before completing its arguments.");
			const signal = AbortSignal.timeout(4000);
			const timeout = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => timeout.reject(new Error("Command completion timed out.")), {
				once: true,
			});
			const values = await Promise.race([this.host.complete(command.text, signal), timeout.promise]);
			verify();
			const items = values.filter(v => this.#decisionText(v, 4096) === v).slice(0, 64);
			this.#send(socket, { type: "completions", id: view.id, request: command.request, items });
			return true;
		}
		if (this.#controlling) throw new Error("Another control action is pending.");
		// An agent message can await the entire turn. Stop must remain available.
		const exclusive = command.action.op !== "message" && command.action.op !== "inspect";
		this.#controlling = exclusive;
		this.#generation++;
		this.changed();
		try {
			if (command.action.op === "notify") this.#alerts.configure(view.id, command.action.policy);
			else await controls.execute(command.action, verify);
		} finally {
			if (exclusive) this.#controlling = false;
		}
		return false;
	}

	async #receive(socket: WebSocket, action: Action): Promise<void> {
		let error: string | undefined;
		const view = this.host.view();
		if (action.id !== view.id) error = "The terminal switched to another session.";
		else if (view.transitioning) error = "The terminal is switching sessions.";
		else if (action.type === "control" || action.type === "complete") {
			try {
				if (await this.#control(socket, action, view)) return;
			} catch (cause) {
				error = this.#text(cause instanceof Error ? cause.message : String(cause));
			}
			this.#flush();
		} else if (action.type === "answer") {
			const dialog = this.#activeDialog(view.id);
			const remote = dialog?.remote;
			if (!dialog || !remote || remote.claimed || remote.decision.id !== action.decision) {
				error = "This decision is no longer open.";
			} else {
				const { input, options } = remote.decision;
				if (action.choice !== null && (action.choice < 0 || action.choice >= options.length)) {
					error = "This choice is not available.";
				} else if (
					(!!input && action.choice === options.length - 1) !== (action.text !== undefined) ||
					(action.text !== undefined &&
						(Buffer.byteLength(action.text) > 65536 || (!input?.multiline && /[\r\n]/u.test(action.text))))
				) {
					error = "This answer does not match the question.";
				} else {
					// Claim before the callback can hand off to another queued dialog.
					remote.claimed = true;
					let rejected = false;
					try {
						remote.answer(action.choice, action.text);
					} catch (cause) {
						rejected = cause instanceof CompanionAnswerRejected;
						error = this.#text(cause instanceof Error ? cause.message : String(cause));
					} finally {
						// Do not replace any newer question the callback published.
						if (dialog.remote === remote) {
							if (rejected) remote.claimed = false;
							else dialog.remote = undefined;
						}
						this.changed();
					}
				}
			}
		} else if (this.#dialogs.size || view.terminalOnly) {
			error = TERMINAL_DIALOG_NOTICE;
		} else if (this.#starting || this.#submitting || this.#controlling || view.busy) {
			error = "The session is busy.";
		} else if (action.revision !== this.#revision(view)) {
			error = "The session changed. Review it before sending again.";
			this.changed();
		} else if (!action.text.trim()) {
			error = "Enter a prompt or a slash command.";
		} else {
			this.#submitting = true;
			this.#generation++;
			this.#notice = undefined;
			this.changed();
			try {
				await this.host.submit(action.text, action.id);
			} catch (cause) {
				error = this.#text(cause instanceof Error ? cause.message : String(cause));
			} finally {
				this.#submitting = false;
				this.#flush();
			}
		}
		this.#send(socket, { type: "result", request: action.request, id: action.id, error });
	}

	#flush(): void {
		const socket = this.#socket;
		if (socket?.readyState !== WebSocket.OPEN) return;
		const view = this.host.view();
		// Transcript and ID may change in either order during a transition.
		if (view.transitioning) return;
		const previous = this.#last;
		this.#observeControls(view);
		const switched = previous?.id !== view.id;
		if (this.#notice?.sessionId !== view.id) this.#notice = undefined;
		const now = performance.now();
		let commands = previous?.commands ?? [];
		if (switched || this.#commandRefresh <= now) {
			this.#commandRefresh = now + COMMAND_POLL_MS;
			const names = new Set<string>();
			for (const name of this.host.commands()) {
				if (name && !/[\s/]/.test(name) && this.#decisionText(name, 128) === name) names.add(name);
				if (names.size >= MAX_COMMANDS) break;
			}
			const next = Array.from(names).sort();
			if (next.length !== commands.length || next.some((name, index) => name !== commands[index])) commands = next;
		}
		let messages = previous?.messages ?? [];
		if (
			switched ||
			this.#epoch !== view.transcriptEpoch ||
			this.#transcriptDirty ||
			this.#sourceMessages !== view.messages ||
			this.#sourceLength !== view.messages.length ||
			this.#sourceTail !== view.messages.at(-1)
		) {
			this.#epoch = view.transcriptEpoch;
			this.#sourceMessages = view.messages;
			this.#sourceLength = view.messages.length;
			this.#sourceTail = view.messages.at(-1);
			this.#transcriptDirty = false;
			messages = this.#snapshotMessages(view.messages);
		}
		let stream = previous?.stream ?? "";
		if (switched || this.#streamDirty || this.#partial !== view.partial) {
			this.#streamDirty = false;
			this.#partial = view.partial;
			stream = view.partial?.role === "assistant" ? this.#content(view.partial.content, STREAM_BYTES) : "";
		}
		const remote = this.#activeDialog(view.id)?.remote;
		const decision = remote?.claimed ? undefined : remote?.decision;
		const explicitTerminalDialog = this.#dialogs.size > 0 && !decision;
		const terminalOnly = explicitTerminalDialog || (view.terminalOnly && !decision);
		const notice = terminalOnly
			? TERMINAL_DIALOG_NOTICE
			: this.#notice?.sessionId === view.id
				? this.#notice.text
				: undefined;
		const next = {
			revision: this.#revision(view),
			controls: this.#controls,
			policy: this.#policy,
			id: view.id,
			title: this.#text(view.title),
			project: this.#text(view.project),
			busy: this.#starting || view.busy || this.#submitting || terminalOnly || !!decision,
			messages,
			commands,
			decision,
			notice,
			stream,
		};
		this.#last = next;
		if (
			previous?.id !== next.id ||
			previous.revision !== next.revision ||
			previous.controls !== next.controls ||
			previous.policy !== next.policy ||
			previous.title !== next.title ||
			previous.project !== next.project ||
			previous.busy !== next.busy ||
			previous.messages !== messages ||
			previous.commands !== commands ||
			previous.decision !== decision ||
			previous.notice !== notice
		) {
			const { id, title, project, busy } = next;
			this.#send(socket, {
				type: "state",
				state: {
					revision: next.revision,
					controls: next.controls,
					policy: next.policy,
					session: { id, title, project, busy, live: true },
					messages,
					commands,
					decision,
					notice,
					stream,
				},
			});
		} else if (previous.stream !== stream) {
			this.#send(socket, { type: "stream", id: view.id, stream });
		}
	}

	#snapshotMessages(source: readonly AgentMessage[]): Message[] {
		const result: Message[] = [];
		const first = Math.max(0, source.length - MAX_MESSAGES);
		let remaining = SNAPSHOT_TEXT_BYTES;
		let index = source.length - 1;
		messages: for (; index >= first; index--) {
			const message = source[index]!;
			for (const row of this.#project(message)) {
				if (!row.text) continue;
				remaining -= Buffer.byteLength(row.text);
				if (remaining < 0 || result.length >= MAX_MESSAGES) break messages;
				result.push(row);
			}
		}
		if (index >= 0) result.push({ role: "custom", text: "Earlier live transcript omitted." });
		result.reverse();
		return result;
	}

	*#project(message: AgentMessage): IterableIterator<Message> {
		switch (message.role) {
			case "assistant": {
				const names: string[] = [];
				for (const part of message.content) {
					if (part.type !== "toolCall") continue;
					names.push(this.#text(part.name, 128));
					if (names.length >= 32) {
						names.push(ELLIPSIS);
						break;
					}
				}
				if (names.length) yield { role: "toolCall", text: names.join(", ") };
				yield { role: message.role, text: this.#content(message.content) };
				break;
			}
			case "user":
				if (!message.synthetic && message.attribution !== "agent")
					yield { role: message.role, text: this.#content(message.content) };
				break;
			case "toolResult":
				yield { role: message.role, text: this.#content(message.content) || this.#text(message.toolName, 128) };
				break;
			case "custom":
			case "hookMessage":
				if (message.display) yield { role: "custom", text: this.#content(message.content) };
				break;
			case "bashExecution":
			case "pythonExecution":
				yield { role: "toolResult", text: this.#text(message.output) };
				break;
		}
	}

	#content(content: string | readonly { type: string; text?: string }[], bytes = MESSAGE_BYTES): string {
		if (typeof content === "string") return this.#text(content, bytes);
		let result = "";
		for (const part of content) {
			if (part.type !== "text" || !part.text) continue;
			const separator = result ? "\n" : "";
			const text = this.#text(part.text, bytes - separator.length);
			if (!text) continue;
			result += separator + text;
			bytes -= Buffer.byteLength(text) + separator.length;
			if (bytes <= 0) break;
		}
		return result;
	}

	#masked(text: string): string {
		return this.host.mask(sanitizeText(text).replaceAll(this.options.token, "[redacted]"));
	}

	#decisionText(text: string, bytes: number): string | undefined {
		if (text.length > bytes || Buffer.byteLength(text) > bytes) return undefined;
		const clean = sanitizeText(text);
		return clean.trim() && this.#masked(clean) === clean ? clean : undefined;
	}

	#text(raw: string, bytes = MESSAGE_BYTES): string {
		if (bytes <= 0) return "";
		// Do not scan giant saved blobs for every live snapshot. Omitting the whole field also
		// avoids cutting a credential in half before the masking pass could recognize it.
		if (raw.length > 128 * 1024) return ELLIPSIS;
		const text = this.#masked(raw);
		if (Buffer.byteLength(text) <= bytes) return text;
		if (bytes < 3) return "";
		return `${truncateHeadBytes(text, bytes - 3).text}${ELLIPSIS}`;
	}
}

function parseAction(data: unknown): Action | undefined {
	if (typeof data !== "string" || data.length > FRAME_BYTES || Buffer.byteLength(data) > FRAME_BYTES) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		return undefined;
	}
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.request !== "string") return undefined;
	const { type, id, request, decision, choice, text, revision } = value;
	if (type === "control" && typeof revision === "string" && isRecord(value.action)) {
		const { op, target, text: body, policy } = value.action;
		switch (op) {
			case "interrupt":
			case "recall":
				return { type, id, request, revision, action: { op } };
			case "inspect":
			case "stop":
			case "revive":
				if (typeof target === "string") return { type, id, request, revision, action: { op, target } };
				break;
			case "message":
				if (typeof target === "string" && typeof body === "string")
					return { type, id, request, revision, action: { op, target, text: body } };
				break;
			case "steer":
			case "followUp":
				if (typeof body === "string") return { type, id, request, revision, action: { op, text: body } };
				break;
			case "notify":
				if (
					isRecord(policy) &&
					typeof policy.wait === "boolean" &&
					typeof policy.done === "boolean" &&
					typeof policy.error === "boolean" &&
					typeof policy.seconds === "number"
				)
					return {
						type,
						id,
						request,
						revision,
						action: {
							op,
							policy: { wait: policy.wait, done: policy.done, error: policy.error, seconds: policy.seconds },
						},
					};
		}
	}
	if ((type === "submit" || type === "complete") && typeof text === "string" && typeof revision === "string")
		return { type, id, request, text, revision };
	if (
		type === "answer" &&
		typeof decision === "string" &&
		(choice === null || (typeof choice === "number" && Number.isSafeInteger(choice)))
	) {
		return { type, id, request, decision, choice, text: typeof text === "string" ? text : undefined };
	}
	return undefined;
}
