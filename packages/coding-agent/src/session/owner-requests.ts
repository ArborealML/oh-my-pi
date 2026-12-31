import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { SessionManager } from "./session-manager";

export type OwnerKind = "work" | "decision" | "review" | "input";
export type OwnerStatus =
	| "assigned"
	| "active"
	| "paused"
	| "clarifying"
	| "completed"
	| "declined"
	| "returned"
	| "withdrawn";

export interface OwnerBrief {
	kind: OwnerKind;
	title: string;
	why: string;
	findings: string;
	instructions: string;
	blocked: string;
	choices?: string[];
	recommendation?: string;
	criteria?: string[];
	resources?: string[];
	revision?: string;
	evidence_required?: boolean;
	priority?: number;
	due?: number;
	task?: string;
	terminal?: { argv: string[]; elevated: boolean };
}

export interface OwnerFile {
	name: string;
	data: string;
}
export interface OwnerReply {
	text?: string;
	choice?: string;
	checked?: number[];
	files?: OwnerFile[];
	scope?: string;
}

export interface OwnerEntry {
	at: number;
	author: string;
	op: string;
	reply: OwnerReply;
	revision: number;
}
export interface OwnerAssignment {
	id: string;
	version: number;
	revision: number;
	project: string;
	session: string;
	requester: string;
	created: number;
	updated: number;
	brief: OwnerBrief;
	status: OwnerStatus;
	later: number;
	waiting: string[];
	delivery: string;
	history: OwnerEntry[];
}

export interface OwnerAction {
	op: "hello" | "list" | "get" | "create" | "update" | "withdraw" | "comment" | "wait" | "unwait" | "ack";
	id?: string;
	version?: number;
	session?: string;
	brief?: OwnerBrief;
	reply?: OwnerReply;
}

export interface OwnerEvent {
	items: OwnerAssignment[];
	detail?: OwnerAssignment | null;
	error?: string | null;
	rules: string[];
}

type TerminalOutcome =
	| { status: "exited"; code: number }
	| { status: "cancelled" | "declined" | "withdrawn" | "unconfirmed" };

export interface OwnerReceipt {
	id: string;
	title: string;
	kind: OwnerKind;
	status: OwnerStatus | "unavailable";
	version: number;
	revision: number;
	author: string;
	op: string;
	reply: Omit<OwnerReply, "files"> & { files?: { name: string; path: string }[] };
	evidenceError?: string;
	terminal?: TerminalOutcome;
	delivery: string;
	run: string;
}

export interface OwnerRequests {
	request(toolCallId: string, action: OwnerAction, signal?: AbortSignal): Promise<OwnerEvent>;
	wait(id: string, call: string, signal?: AbortSignal): OwnerWait;
}

export interface OwnerWait {
	readonly id: string;
	readonly run: string;
	readonly registered: Promise<void>;
	/** Notification only. The foreground race must explicitly claim the result. */
	readonly ready: Promise<void>;
	take(): Promise<OwnerReceipt | undefined>;
	suspend(): boolean;
	cancel(): void;
}

export const OWNER_RESULT = "companion-owner-result";
const MARKER = "companion-owner-wait";
const REQUEST_MS = 15_000;
const OUTCOMES: Record<string, true> = {
	complete: true,
	decline: true,
	return: true,
	withdraw: true,
	clarify: true,
	self: true,
};

interface Marker {
	state: "waiting" | "cancelled" | "finished";
	session: string;
	branch: string;
	run: string;
	assignment: string;
	leaf: string | null;
	revision: number;
	project: string;
	version: number;
	call: string;
	terminal?: true;
	delivery?: string;
}

export type OwnerFrame = ({ type: "owner_result" } | { type: "owner_ready" }) & {
	command?: never;
	id: string;
	request: string;
	run: string;
	event: OwnerEvent;
};

export interface OwnerLink {
	id: string;
	branch: string;
	managed: boolean;
	send(request: string, run: string, action: OwnerAction): boolean;
}

function waitHello(marker?: Marker): OwnerAction {
	return {
		op: "hello",
		id: marker?.assignment,
		// The frame's branch identifies the live bridge. A terminal wait also
		// proves its original branch with the marker recovered from the journal.
		session: marker?.terminal ? marker.branch : marker?.run,
	};
}

interface Pending {
	branch: string;
	run: string;
	action: OwnerAction;
	resolve(event: OwnerEvent): void;
	reject(error: Error): void;
}

interface Active {
	id: string;
	run: string;
	call: string;
	branch?: string;
	navigation: number;
	registered: boolean;
	mode: "foreground" | "suspended" | "claimed" | "closed";
	marker?: Marker;
	result?: OwnerFrame;
	receipt?: OwnerReceipt;
	ready: PromiseWithResolvers<void>;
	abort: AbortController;
	committed: PromiseWithResolvers<boolean>;
}

interface OwnerRuntimeHost {
	manager: SessionManager;
	settleJournal(): Promise<void>;
	canResume(): boolean;
	resume(result: OwnerReceipt, verify: () => void): Promise<void>;
	evidence(detail: OwnerAssignment, entry: OwnerEntry): Promise<{ name: string; path: string }[]>;
	onError(message: string): void;
}

const runtimes = new WeakMap<SessionManager, OwnerRequestRuntime>();

export function ownerRequestsForSession(manager: SessionManager): OwnerRequests | undefined {
	const runtime = runtimes.get(manager);
	return runtime?.available ? runtime : undefined;
}

export function ownerRuntimeForSession(manager: SessionManager): OwnerRequestRuntime | undefined {
	return runtimes.get(manager);
}

/** Only the host's settlement operations can report that a terminal command ran. */
export function terminalOutcome(detail: OwnerAssignment): TerminalOutcome | undefined {
	if (!detail.brief.terminal) return;
	const { status, history, revision } = detail;
	const entry = history.findLast(item => item.revision === revision && item.op !== "progress");
	if (status === "completed" && entry?.op === "terminal_exit") {
		const text = entry.reply.text;
		if (typeof text === "string" && text.length <= 11) {
			const code = Number(text);
			if (Number.isInteger(code) && code >= -2147483648 && code <= 2147483647 && String(code) === text) {
				return { status: "exited", code };
			}
		}
	}
	if (status === "withdrawn" && entry?.op === "terminal_cancelled") return { status: "cancelled" };
	if (status === "declined" && entry?.op === "decline") return { status: "declined" };
	if (status === "withdrawn" && entry?.op === "withdraw") return { status: "withdrawn" };
	if (status === "completed" || status === "withdrawn" || status === "declined" || status === "returned") {
		return { status: "unconfirmed" };
	}
}

export function terminalOutcomeText(outcome: TerminalOutcome): string {
	switch (outcome.status) {
		case "exited":
			return `The command exited with status ${outcome.code}.`;
		case "cancelled":
			return "The terminal run was cancelled. No exit status was reported.";
		case "declined":
			return "The owner declined to run the command.";
		case "withdrawn":
			return "The terminal request was withdrawn.";
		case "unconfirmed":
			return "No terminal outcome could be confirmed. Check the same task in My Tasks. Do not relaunch the command.";
	}
}

export function ownerReceiptText(receipt: OwnerReceipt): string {
	const { id, title, version, revision, status, author, op, reply, evidenceError, terminal } = receipt;
	if (terminal) return `My Tasks: ${title} (${id}). ${terminalOutcomeText(terminal)}`;
	const clarify =
		op === "clarify"
			? "\nThe owner asked for clarification. Reply on this assignment before waiting again; it is not complete."
			: "";
	return `Owner assignment ${id} (${title}), version ${version}, revision ${revision}: ${op} by ${author}; status ${status}.\n${JSON.stringify(reply)}${clarify}${evidenceError ? `\n${evidenceError}` : ""}`;
}

function unavailable(): Error {
	return new Error("Owner assignments are unavailable on this Companion connection.");
}

function findReceipt(message: AgentMessage): OwnerReceipt | undefined {
	if (message.role === "custom" && message.customType === OWNER_RESULT) return message.details as OwnerReceipt;
	if (message.role === "toolResult" && message.toolName === "wait") {
		return (message.details as { owner?: OwnerReceipt } | undefined)?.owner;
	}
}

export class OwnerRequestRuntime implements OwnerRequests {
	#link?: OwnerLink;
	#active?: Active;
	#pending = new Map<string, Pending>();
	#finishing = new Set<string>();
	#cancellations = new Map<string, Marker>();
	#acknowledgements = new Map<string, Marker>();
	#runningDelivery?: string;
	#refusedDelivery?: string;
	#attached = false;

	constructor(private readonly host: OwnerRuntimeHost) {
		runtimes.set(host.manager, this);
	}

	get available(): boolean {
		return this.#link !== undefined;
	}

	get waiting(): boolean {
		return !!this.#active && this.#active.registered && this.#valid(this.#active);
	}

	get suspended(): boolean {
		return this.#active?.mode === "suspended" && this.#valid(this.#active);
	}

	get hasPendingWork(): boolean {
		return (
			(!!this.#active && this.#valid(this.#active)) ||
			this.#pending.size > 0 ||
			this.#finishing.size > 0 ||
			this.#runningDelivery !== undefined ||
			this.#cancellations.size > 0 ||
			this.#acknowledgements.size > 0
		);
	}

	get blocked(): boolean {
		return !this.host.canResume();
	}

	waitingOn(assignment: string, call: string): boolean {
		return this.waiting && this.#active?.id === assignment && this.#active.call === call;
	}

	connect(link: OwnerLink): void {
		const { manager } = this.host;
		if (link.id !== manager.getSessionId()) return;
		if (this.#link?.id === link.id && this.#link.branch === link.branch && this.#link.managed === link.managed)
			return;
		this.#link = link;
		this.#refusedDelivery = undefined;
		const current = this.#active;
		if (current && !this.#valid(current)) this.#cancel(current);
		let reconciliation: Marker | undefined;
		if (!this.#attached && link.managed) {
			const marker = this.#recover();
			if (marker?.state === "waiting") {
				this.#active = {
					id: marker.assignment,
					run: marker.run,
					call: marker.call,
					branch: link.branch,
					navigation: manager.branchNavigationRevision,
					mode: "suspended",
					registered: true,
					marker,
					ready: Promise.withResolvers(),
					abort: new AbortController(),
					committed: Promise.withResolvers(),
				};
			} else if (marker?.state === "cancelled") this.#cancellations.set(marker.run, marker);
			else if (marker?.delivery && marker.state === "finished") {
				reconciliation = marker;
				this.#acknowledgements.set(marker.run, marker);
			}
		}
		this.#attached = true;
		const outstanding = [...this.#pending];
		const active = this.#active;
		const marker = active?.marker ?? reconciliation;
		void this.#request(crypto.randomUUID(), marker?.run ?? "", waitHello(marker))
			.then(event => {
				if (active && marker && event.error && active.registered && this.#valid(active) && !active.result) {
					this.host.onError(event.error);
					this.#cancel(active);
				}
			})
			.catch(() => {});
		for (const cancellation of this.#cancellations.values()) this.#unwait(cancellation);
		for (const acknowledgement of this.#acknowledgements.values()) this.#sendAck(acknowledgement);
		for (const [request, pending] of outstanding) {
			if (pending.branch === link.branch) link.send(request, pending.run, pending.action);
			else pending.reject(unavailable());
		}
		this.maybeResume();
	}

	disconnect(): void {
		this.#link = undefined;
	}

	close(): void {
		this.disconnect();
		for (const pending of this.#pending.values()) pending.reject(unavailable());
		if (runtimes.get(this.host.manager) === this) runtimes.delete(this.host.manager);
	}

	request(toolCallId: string, action: OwnerAction, signal?: AbortSignal): Promise<OwnerEvent> {
		return this.#request(toolCallId, "", action, signal);
	}

	async #request(request: string, run: string, action: OwnerAction, signal?: AbortSignal): Promise<OwnerEvent> {
		signal?.throwIfAborted();
		const link = this.#link;
		if (!link || this.#pending.has(request)) throw unavailable();
		const { promise, resolve, reject } = Promise.withResolvers<OwnerEvent>();
		const onAbort = () => reject(signal?.reason);
		this.#pending.set(request, { branch: link.branch, run, action, resolve, reject });
		const timer = setTimeout(
			() => reject(new Error("Companion did not confirm the owner assignment operation.")),
			REQUEST_MS,
		).unref();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (!link.send(request, run, action)) throw unavailable();
			return await promise;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			this.#pending.delete(request);
		}
	}

	wait(id: string, call: string, signal?: AbortSignal): OwnerWait {
		const previous = this.#active;
		if (previous && previous.mode !== "claimed") this.#cancel(previous);
		const active: Active = {
			id,
			call,
			run: crypto.randomUUID(),
			branch: this.#link?.branch,
			navigation: this.host.manager.branchNavigationRevision,
			mode: "foreground",
			registered: false,
			ready: Promise.withResolvers(),
			abort: new AbortController(),
			committed: Promise.withResolvers(),
		};
		const lifetime = signal ? AbortSignal.any([signal, active.abort.signal]) : active.abort.signal;
		const registered = (async () => {
			if (previous?.mode === "claimed" && !(await untilAborted(lifetime, previous.committed.promise))) {
				throw new Error("The previous owner result could not be saved.");
			}
			lifetime.throwIfAborted();
			if (active.navigation !== this.host.manager.branchNavigationRevision) throw unavailable();
			this.#active = active;
			await this.#register(active, lifetime);
		})();
		return {
			id,
			run: active.run,
			registered,
			ready: active.ready.promise,
			take: () => this.#claim(active),
			suspend: () => {
				if (!active.registered || active.mode !== "foreground" || active.result || !this.#valid(active))
					return false;
				active.mode = "suspended";
				return true;
			},
			cancel: () => {
				if (active.mode === "foreground") this.#cancel(active);
			},
		};
	}

	async #register(active: Active, signal: AbortSignal): Promise<void> {
		const { manager } = this.host;
		const link = this.#link;
		if (!link || !manager.getSessionFile()) throw unavailable();
		const event = await this.#request(`${active.run}:get`, active.run, { op: "get", id: active.id }, signal);
		const detail = event.detail;
		if (!detail || event.error) throw new Error(event.error ?? "The owner assignment is unavailable.");
		await this.host.settleJournal();
		signal.throwIfAborted();
		if (!this.#valid(active) || this.#link?.branch !== link.branch) throw unavailable();
		const marker: Marker = {
			state: "waiting",
			session: link.id,
			branch: link.branch,
			run: active.run,
			assignment: detail.id,
			leaf: manager.getLeafId(),
			revision: detail.revision,
			version: detail.version,
			project: manager.getCwd(),
			call: active.call,
			...(detail.brief.terminal ? { terminal: true } : {}),
		};
		active.marker = marker;
		await this.#write(marker);
		signal.throwIfAborted();
		if (!this.#valid(active)) throw unavailable();
		try {
			const response = await this.#request(
				`${active.run}:wait`,
				active.run,
				{ op: "wait", id: detail.id, version: detail.version },
				signal,
			);
			if (response.error) throw new Error(response.error);
		} catch (error) {
			if (!marker.terminal || signal.aborted) throw error;
			throw new Error(
				`Could not confirm the wait for terminal task ${detail.id}. Check that task in My Tasks. Do not relaunch the command.`,
			);
		}
		active.registered = true;
	}

	receive(frame: OwnerFrame): void {
		if (this.#link?.id !== frame.id) return;
		if (frame.type === "owner_result") {
			const pending = this.#pending.get(frame.request);
			if (pending?.run === frame.run && pending.branch === this.#link.branch) pending.resolve(frame.event);
			return;
		}
		const active = this.#active;
		if (!active || active.run !== frame.run || !this.#valid(active) || active.mode === "closed") return;
		if (!frame.event.error && frame.event.detail?.id !== active.id) return;
		if (active.result) return;
		active.result = frame;
		active.ready.resolve();
		this.maybeResume();
	}

	async #claim(active: Active): Promise<OwnerReceipt | undefined> {
		const frame = active.result;
		if (!frame || !this.#valid(active) || (active.mode !== "foreground" && active.mode !== "suspended")) return;
		const mode = active.mode;
		active.mode = "claimed";
		if (active.receipt) return active.receipt;
		try {
			const { event } = frame;
			const detail = event.detail;
			if (active.marker?.terminal || detail?.brief.terminal) {
				const terminal = !event.error && detail ? terminalOutcome(detail) : undefined;
				active.receipt = {
					id: active.id,
					title: detail?.brief.title ?? "Terminal request",
					kind: "work",
					status: detail && terminal && terminal.status !== "unconfirmed" ? detail.status : "unavailable",
					version: detail?.version ?? active.marker?.version ?? 0,
					revision: detail?.revision ?? active.marker?.revision ?? 0,
					author: "Companion",
					op: terminal?.status ?? "unavailable",
					reply: {},
					terminal: terminal ?? { status: "unconfirmed" },
					delivery: frame.request,
					run: frame.run,
				};
				return active.receipt;
			}
			if (event.error)
				return {
					id: active.id,
					title: detail?.brief.title ?? active.id,
					kind: detail?.brief.kind ?? "work",
					status: "unavailable",
					version: detail?.version ?? active.marker?.version ?? 0,
					revision: detail?.revision ?? active.marker?.revision ?? 0,
					author: "Companion",
					op: "unavailable",
					reply: { text: event.error },
					delivery: frame.request,
					run: frame.run,
				};
			const entry = detail?.history.findLast(
				item => Object.hasOwn(OUTCOMES, item.op) && item.revision >= (active.marker?.revision ?? 0),
			);
			if (!detail || !entry) throw new Error("Companion sent an owner result without an outcome.");
			const { text, choice, checked, scope } = entry.reply;
			let files: { name: string; path: string }[] | undefined;
			let evidenceError: string | undefined;
			if (entry.reply.files?.length) {
				try {
					files = await this.host.evidence(detail, entry);
				} catch {
					evidenceError = "The attached files could not be saved here. They are still in My Tasks.";
				}
			}
			if (!this.#valid(active)) return;
			active.receipt = {
				id: detail.id,
				title: detail.brief.title,
				kind: detail.brief.kind,
				status: detail.status,
				version: detail.version,
				revision: entry.revision,
				author: entry.author,
				op: entry.op,
				reply: { text, choice, checked, scope, files },
				evidenceError,
				delivery: frame.request,
				run: frame.run,
			};
			return active.receipt;
		} catch (error) {
			if (this.#valid(active)) active.mode = mode;
			throw error;
		}
	}

	maybeResume(): void {
		const active = this.#active;
		if (
			!this.#link ||
			!active ||
			!this.#valid(active) ||
			!active.result ||
			this.#runningDelivery ||
			this.#refusedDelivery === active.result.request ||
			!this.host.canResume()
		)
			return;
		const delivery = active.result.request;
		const link = this.#link;
		if (this.#finishing.has(delivery)) return;
		const persisted = this.#savedReceipt(active);
		if (persisted) {
			void this.#ack(persisted);
			return;
		}
		if (active.mode !== "suspended") return;
		this.#runningDelivery = delivery;
		const verify = () => {
			if (this.#link !== link || !this.#valid(active) || active.mode !== "claimed") throw unavailable();
		};
		// The answer may have arrived while another turn was busy. Check the
		// hub still authorizes this wait before saving evidence or admitting work.
		void this.#request(`${active.run}:admit`, active.run, waitHello(active.marker), active.abort.signal)
			.then(async proof => {
				if (proof.error) throw new Error(proof.error);
				if (this.#link !== link || !this.#valid(active) || active.mode !== "suspended" || !this.host.canResume())
					return;
				const result = await this.#claim(active);
				if (!result) return;
				verify();
				if (!this.host.canResume()) {
					active.mode = "suspended";
					return;
				}
				await this.host.resume(result, verify);
				const persisted = this.#savedReceipt(active);
				if (persisted) await this.#ack(persisted);
				else if (this.#valid(active))
					throw new Error("The owner result could not be saved to the waiting session.");
			})
			.catch(error => {
				if (!this.#valid(active)) return;
				active.mode = "suspended";
				if (this.#link === link) {
					this.#refusedDelivery = delivery;
					this.host.onError(error instanceof Error ? error.message : "The owner result is saved in My Tasks.");
				}
			})
			.finally(() => {
				this.#runningDelivery = undefined;
				if (this.#active !== active || this.#link !== link) this.maybeResume();
			});
	}

	/** A tool or typed custom message can acknowledge only after it is in the journal. */
	committed(message: AgentMessage): void {
		const receipt = findReceipt(message);
		const active = this.#active;
		if (receipt && active && this.#savedReceipt(active)) void this.#ack(receipt);
	}

	async #ack(receipt: OwnerReceipt): Promise<void> {
		const active = this.#active;
		if (
			!active?.marker ||
			active.result?.request !== receipt.delivery ||
			active.run !== receipt.run ||
			!this.#valid(active) ||
			this.#finishing.has(receipt.delivery)
		)
			return;
		const marker: Marker = { ...active.marker, state: "finished", delivery: receipt.delivery };
		this.#finishing.add(receipt.delivery);
		try {
			// The local receipt is the one-shot boundary. Subsequent waits need not
			// block on the hub's acknowledgement, and recovery can reconcile a lost ack.
			await this.#write(marker);
			if (!this.#valid(active)) return;
			active.mode = "closed";
			this.#active = undefined;
			active.committed.resolve(true);
			this.#acknowledgements.set(marker.run, marker);
			this.#sendAck(marker);
		} catch {
			active.committed.resolve(false);
			this.#refusedDelivery = receipt.delivery;
			this.host.onError("The owner result could not be saved to the journal. It is still in My Tasks.");
		} finally {
			this.#finishing.delete(receipt.delivery);
		}
	}

	#sendAck(marker: Marker): void {
		const request = `${marker.run}:ack`;
		if (this.#link?.id !== marker.session || this.#pending.has(request)) return;
		void this.#request(request, marker.run, { op: "ack", id: marker.assignment, session: marker.delivery })
			.then(event => {
				if (!event.error) this.#acknowledgements.delete(marker.run);
			})
			.catch(() => logger.debug("Owner result acknowledgement not confirmed"));
	}

	stop(): Promise<void> | undefined {
		return this.#active && this.#cancel(this.#active);
	}

	#valid(active: Active): boolean {
		const { manager } = this.host;
		return (
			this.#active === active &&
			active.mode !== "closed" &&
			(!this.#link || active.branch === this.#link.branch) &&
			active.navigation === manager.branchNavigationRevision &&
			(!active.marker ||
				(active.marker.session === manager.getSessionId() && active.marker.project === manager.getCwd()))
		);
	}

	#cancel(active: Active): Promise<void> | undefined {
		active.mode = "closed";
		active.abort.abort();
		active.committed.resolve(false);
		if (this.#active === active) this.#active = undefined;
		const marker = active.marker;
		if (!marker) return;
		this.#cancellations.set(marker.run, marker);
		const current =
			marker.session === this.host.manager.getSessionId() && marker.project === this.host.manager.getCwd();
		const persisted = current ? this.#write({ ...marker, state: "cancelled" }) : Promise.resolve();
		this.#unwait(marker);
		void persisted.catch(() => this.host.onError("Could not save the owner wait stop to the session journal."));
		return persisted;
	}

	#unwait(marker: Marker): void {
		if (this.#link?.id !== marker.session) return;
		void this.#request(`${marker.run}:unwait`, marker.run, { op: "unwait", id: marker.assignment })
			.then(event => {
				if (!event.error) this.#cancellations.delete(marker.run);
			})
			.catch(() => {});
	}

	async #write(marker: Marker): Promise<void> {
		const { manager } = this.host;
		manager.appendCustomEntry(MARKER, { ...marker, leaf: manager.getLeafId() });
		await manager.ensureOnDisk();
		await manager.flush();
	}

	#recover(): Marker | undefined {
		const { manager } = this.host;
		const entry = manager.getEntriesView().findLast(row => row.type === "custom" && row.customType === MARKER);
		if (entry?.type !== "custom" || !entry.data) return;
		const branch = manager.getBranchView();
		const position = branch.indexOf(entry);
		if (position < 0) return;
		const marker = entry.data as Marker;
		if (
			marker.session !== manager.getSessionId() ||
			marker.project !== manager.getCwd() ||
			marker.leaf !== entry.parentId ||
			!marker.run ||
			!marker.assignment ||
			!marker.branch ||
			!marker.call
		)
			return;
		if (marker.state === "cancelled" || marker.state === "finished") return marker;
		if (marker.state !== "waiting") return;
		for (let index = position + 1; index < branch.length; index++) {
			const row = branch[index];
			if (row.type === "reset_boundary" || row.type === "branch_summary") return;
			if (row.type === "custom_message") {
				if (row.customType === OWNER_RESULT && (row.details as OwnerReceipt | undefined)?.run === marker.run)
					return marker;
				return;
			}
			if (row.type !== "message") continue;
			const message = row.message;
			if (message.role !== "toolResult" || message.toolName !== "wait" || message.toolCallId !== marker.call) return;
			const details = message.details as
				| { waitingOwner?: { id?: string; run?: string; suspended?: boolean }; owner?: OwnerReceipt }
				| undefined;
			if (details?.owner?.run === marker.run && details.owner.id === marker.assignment) return marker;
			if (
				details?.waitingOwner?.run !== marker.run ||
				details.waitingOwner.id !== marker.assignment ||
				!details.waitingOwner.suspended
			)
				return;
		}
		return marker;
	}

	#savedReceipt(active: Active): OwnerReceipt | undefined {
		const { manager } = this.host;
		const entries = manager.getBranchView();
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (
				entry.type === "custom" &&
				entry.customType === MARKER &&
				(entry.data as Marker | undefined)?.run === active.run
			)
				break;
			const receipt =
				entry.type === "message"
					? findReceipt(entry.message)
					: entry.type === "custom_message" && entry.customType === OWNER_RESULT
						? (entry.details as OwnerReceipt)
						: undefined;
			if (receipt?.run === active.run && receipt.delivery === active.result?.request) return receipt;
		}
	}
}
