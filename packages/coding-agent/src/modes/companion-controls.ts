import { type AgentMessage, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger, sanitizeText } from "@oh-my-pi/pi-utils";
import type { CollabGuestLink } from "../collab/guest";
import { formatModelString } from "../config/model-resolver";
import { IrcBus } from "../irc/bus";
import { sendOperatorMessage } from "../registry/agent-chat";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	agentTranscriptStorage,
	MAIN_AGENT_ID,
} from "../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../registry/persisted-agents";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { isUserAuthoredQueuedMessage } from "../session/queued-messages";
import type { CommandOutput } from "./command-output";
import { buildSessionContext } from "../session/session-context";
import { loadSessionTranscriptReadOnly, parseSessionEntries } from "../session/session-loader";
import { truncateHeadBytes } from "../tools/streaming-output";
import type { InteractiveMode } from "./interactive-mode";
import type { AgentHubRemote } from "./view-model/overlays/agent-hub";

export interface ControlState {
	running: boolean;
	model?: string;
	images?: true;
	files?: true;
	runningInput?: true;
	output?: CommandOutput;
	queue: string[];
	steering?: number;
	recall?: number;
	agents: AgentControl[];
	inspection?: { id: string; text: string };
}

export interface ControlAction {
	op: "interrupt" | "steer" | "followUp" | "recall" | "inspect" | "message" | "stop" | "revive" | "model";
	target?: string;
	text?: string;
}

interface AgentControl {
	id: string;
	label: string;
	status: string;
	canMessage: boolean;
	canStop: boolean;
	canRevive: boolean;
}

export interface CompanionControls {
	snapshot(): ControlState;
	models?(): Iterable<string>;
	execute(action: ControlAction, verify?: () => void): Promise<void>;
	dispose(): void;
}

export interface RunningInput {
	behavior: "steer" | "followUp";
	verify(): void;
}

interface ControlOptions {
	terminalOnly?: () => boolean;
	bridgeToken?: string;
	imageInput?: boolean;
	fileInput?: boolean;
	submitRunning?: (text: string, id: string, run: RunningInput) => Promise<void>;
}

interface ScopeKey {
	session: InteractiveMode["session"];
	manager: InteractiveMode["sessionManager"];
	id: string;
	file: string | undefined;
	navigation: number;
	epoch: number;
	guest: CollabGuestLink | undefined;
}

interface Scope extends ScopeKey {
	registry: AgentRegistryApi;
	token: string | undefined;
	targets: Map<string, Target>;
	identities: WeakMap<AgentRef, Target>;
	unsubscribe: () => void;
	scanned: boolean;
	inspection?: ControlState["inspection"];
	inspectRequest?: object;
}

interface Target {
	id: string;
	ref: AgentRef;
	generation: number;
	session: AgentRef["session"];
	phase: "live" | "parked" | "aborted";
}

// Reserve space for the 6 MiB image budget and worst-case JSON escaping in the 16 MiB state frame.
const MAX_AGENTS = 512;
const INSPECTION_BYTES = 48 * 1024;
const INSPECTION_ROW_BYTES = 6 * 1024;
const REMOTE_READ_BYTES = 512 * 1024;
const OMITTED = "Earlier agent transcript omitted.";

/** Companion acts on the main session, independent of the terminal's focused view. */
export function createCompanionControls(mode: InteractiveMode, options: ControlOptions = {}): CompanionControls {
	let scope: Scope | undefined;
	let disposed = false;
	const token = options.bridgeToken ?? process.env.OMP_BRIDGE_TOKEN;
	const stopping = new WeakSet<AgentRef>();

	const currentScope = (): Scope => {
		const key = scopeKey(mode);
		const registry = key.guest?.agentRegistry ?? AgentRegistry.global();
		if (scope && sameScope(scope, key) && scope.registry === registry) return scope;
		scope?.unsubscribe();
		const identities = new WeakMap<AgentRef, Target>();
		// Parked → live → parked can happen between snapshots without a new registry ref.
		const unsubscribe = registry.onChange(({ ref }) => {
			const target = identities.get(ref);
			if (target && (ref.session !== target.session || phase(ref) !== target.phase)) identities.delete(ref);
		});
		return (scope = { ...key, registry, token, targets: new Map(), identities, unsubscribe, scanned: false });
	};

	const running = (current: Scope): boolean =>
		current.guest
			? Boolean(current.guest.state?.isStreaming)
			: current.session.isRunActive || current.session.isStreaming;

	const terminalOnly = (): boolean =>
		options.terminalOnly?.() ??
		(mode.editorAreaDialogOpen() || mode.shell.overlays.open() || mode.approvalOwnsComposer);

	const verifyModelIdle = (current: Scope): void => {
		const { session } = current;
		if (current.guest) throw new Error("Use the Collab host terminal to change this session.");
		if (terminalOnly()) throw new Error("Finish the open dialog in the terminal first.");
		if (
			mode.isShuttingDown ||
			mode.hasPendingSubmission() ||
			session.isSessionTransitioning ||
			running(current) ||
			session.hasAdmittedSubmission ||
			session.isCompacting ||
			session.isBashRunning ||
			session.isEvalRunning
		) {
			throw new Error("The session is busy.");
		}
	};

	return {
		dispose(): void {
			disposed = true;
			scope?.unsubscribe();
			scope = undefined;
		},

		snapshot(): ControlState {
			if (disposed) return { running: false, queue: [], agents: [] };
			const current = currentScope();
			if (
				!current.guest &&
				!current.scanned &&
				current.file?.endsWith(".jsonl") &&
				mode.sessionManager.isSessionOnDisk()
			) {
				current.scanned = true;
				const shouldContinue = () => !disposed && sameScope(current, scopeKey(mode)) && !mode.isShuttingDown;
				void registerPersistedSubagents(current.registry, current.file, {
					storage: mode.sessionManager.getStorage(),
					shouldContinue,
				}).catch(error => {
					current.scanned = false;
					logger.warn("Companion agent discovery failed", { error: String(error) });
				});
			}
			const agents: AgentControl[] = [];
			const canWrite =
				!current.guest && !mode.isShuttingDown && !current.session.isSessionTransitioning && !terminalOnly();
			current.targets.clear();
			for (const ref of current.registry.list()) {
				if (!inScope(current, ref)) continue;
				let target = current.identities.get(ref);
				if (!target || !sameTarget(current, target)) {
					target = {
						id: crypto.randomUUID(),
						ref,
						generation: ref.generation,
						session: ref.session,
						phase: phase(ref),
					};
					current.identities.set(ref, target);
				}
				current.targets.set(target.id, target);
				agents.push({
					id: target.id,
					label: maskText(current, ref.displayName || ref.id, 256),
					status: ref.status,
					...capabilities(ref, canWrite && !stopping.has(ref)),
				});
				if (agents.length >= MAX_AGENTS) break;
			}
			if (current.inspection && !current.targets.has(current.inspection.id)) current.inspection = undefined;
			const model = !current.guest && current.session.model;
			return {
				running: running(current),
				model: model && !model.provider.includes("/") ? formatModelString(model) : undefined,
				runningInput: options.submitRunning && !current.guest ? true : undefined,
				images:
					options.imageInput && !current.guest && current.session.model?.input.includes("image")
						? true
						: undefined,
				files:
					options.fileInput && !current.guest && current.session.model?.input.includes("text") ? true : undefined,
				...(current.guest ? { queue: [] } : queueDisplay(current, mode)),
				agents,
				inspection: current.inspection,
			};
		},

		*models(): IterableIterator<string> {
			if (disposed) throw new Error("The Companion link is closed.");
			const current = currentScope();
			verifyModelIdle(current);
			const identifiers = new Map<string, boolean>();
			for (const model of current.session.getAvailableModels()) {
				if (model.provider.includes("/")) continue;
				const id = formatModelString(model);
				identifiers.set(id, !identifiers.has(id));
			}
			// Variants can share provider/id. Do not advertise a choice we cannot resolve exactly.
			for (const [id, unique] of identifiers) if (unique) yield id;
		},

		async execute(action: ControlAction, verify?: () => void): Promise<void> {
			if (disposed) throw new Error("The Companion link is closed.");
			const current = currentScope();
			const verifyScope = () => {
				verify?.();
				if (
					disposed ||
					currentScope() !== current ||
					mode.isShuttingDown ||
					current.session.isSessionTransitioning
				) {
					throw new Error(
						"The terminal changed sessions or branches. Review the current session before trying again.",
					);
				}
				if (action.op !== "inspect") {
					// Collab commands carry a reused name and its guest mirror cannot fence a host generation.
					if (current.guest) throw new Error("Use the Collab host terminal to change this session.");
					if (terminalOnly()) throw new Error("Finish the open dialog in the terminal first.");
				}
			};
			verifyScope();

			const { session } = current;
			switch (action.op) {
				case "model": {
					verifyModelIdle(current);
					const target = action.target;
					const separator = target?.indexOf("/") ?? -1;
					if (!target || separator < 1 || separator === target.length - 1) {
						throw new Error("That model is not available for this session.");
					}
					const provider = target.slice(0, separator);
					const id = target.slice(separator + 1);
					const find = () => {
						const models = session.getAvailableModels();
						let match: (typeof models)[number] | undefined;
						for (const model of models) {
							if (model.provider !== provider || model.id !== id) continue;
							if (match) return undefined;
							match = model;
						}
						return match;
					};
					const model = find();
					if (!model) throw new Error("That model is not available for this session.");
					if (routedModelsAreEqual(session.model, model)) return;
					await session.setModelTemporary(model, undefined, {
						preserveSelectorSuppression: true,
						verifyModelAdmission: () => {
							verifyScope();
							verifyModelIdle(current);
							if (!routedModelsAreEqual(find(), model)) {
								throw new Error("That model is not available for this session.");
							}
						},
					});
					return;
				}
				case "interrupt":
				case "steer":
				case "followUp": {
					const interrupt = action.op === "interrupt";
					const runStartedAt = session.runStartedAt;
					let ended = false;
					const unsubscribe = session.subscribeRunState(state => {
						if (state === "idle") ended = true;
					});
					const verifyRun = () => {
						verifyScope();
						if (
							ended ||
							session.runStartedAt !== runStartedAt ||
							session.isAborting ||
							(!session.isRunActive && !(interrupt && (session.isStreaming || mode.hasPendingSubmission())))
						) {
							throw new Error(
								"The active run changed or is stopping. Review the current session before trying again.",
							);
						}
					};
					try {
						verifyRun();
						if (action.op === "interrupt") {
							// Explicit Stop is not Escape: don't move terminal focus or withdraw queued drafts.
							if (mode.cancelPendingSubmission()) {
								if (mode.loopModeEnabled) mode.pauseLoop();
							} else {
								await session.abort({
									reason: USER_INTERRUPT_LABEL,
									verifyAbortAdmission: () => {
										verifyRun();
										if (mode.loopModeEnabled) mode.pauseLoop();
									},
								});
							}
						} else {
							if (!options.submitRunning) throw new Error("Running input is not available.");
							await options.submitRunning(requiredText(action.text), current.id, {
								behavior: action.op,
								verify: verifyRun,
							});
						}
					} finally {
						unsubscribe();
					}
					return;
				}
				case "recall": {
					if (mode.focusedAgentId)
						throw new Error("Return the terminal to the main session before recalling queued input.");
					const steering = session.agent.peekSteeringQueue();
					const followUp = session.agent.peekFollowUpQueue();
					const canRecall =
						steering.some(isUserAuthoredQueuedMessage) ||
						followUp.some(isUserAuthoredQueuedMessage) ||
						Boolean(mode.yieldCompaction || mode.compactionQueuedMessages.length);
					if (!canRecall) throw new Error("No queued message can be recalled.");
					// Alt+Up's draft merge can restore images, but not recordings.
					if (mode.composer.pendingAudios.length || steering.some(queuedAudio) || followUp.some(queuedAudio)) {
						throw new Error(
							"Queued messages cannot be recalled from Companion while there are audio attachments.",
						);
					}
					mode.handleDequeue();
					return;
				}
			}

			const target = action.target && current.targets.get(action.target);
			if (!target || !sameTarget(current, target))
				throw new Error("This agent changed. Select it again from the roster.");
			const { ref } = target;
			const verifyTarget = () => {
				verifyScope();
				if (!sameTarget(current, target)) throw new Error("This agent changed. Select it again from the roster.");
			};
			if (action.op === "inspect") {
				const request = {};
				current.inspectRequest = request;
				const file = ref.sessionFile;
				const messages = await readInspection(current, ref, verifyTarget);
				verifyTarget();
				if (current.inspectRequest !== request || ref.sessionFile !== file) {
					throw new Error("The agent transcript selection changed.");
				}
				current.inspection = { id: target.id, text: renderInspection(current, ref, messages) };
				return;
			}

			const allowed = capabilities(ref, !stopping.has(ref));
			const lifecycle = AgentLifecycleManager.global();
			switch (action.op) {
				case "message": {
					if (!allowed.canMessage) throw new Error("This agent cannot receive a message in its current state.");
					await sendOperatorMessage(ref.id, requiredText(action.text), {
						lifecycle,
						prompt: async (live, body) => {
							verifyScope();
							// A parked agent can attach a new session while preserving its registry ref.
							if (
								current.registry.get(ref.id) !== ref ||
								!inScope(current, ref) ||
								ref.session !== live ||
								!capabilities(ref, !stopping.has(ref)).canMessage
							) {
								throw new Error("This agent changed before it could receive the message.");
							}
							await live.prompt(body, {
								streamingBehavior: "steer",
								runCommands: false,
								throwOnDrop: true,
								notifyOnDrop: false,
							});
						},
					});
					return;
				}
				case "stop": {
					if (!allowed.canStop) throw new Error("This agent cannot be stopped in its current state.");
					stopping.add(ref);
					try {
						const live = target.session;
						if (ref.status === "running" && live) {
							if (isLocalAgentSession(live)) {
								await live.abort({ reason: USER_INTERRUPT_LABEL, verifyAbortAdmission: verifyTarget });
							} else await live.abort({ reason: USER_INTERRUPT_LABEL });
							verifyScope();
							// An aborted ref cannot be revived in place; it is safe to persist its tombstone.
							// Any other change could mean a parked ref revived while abort() was settling.
							const terminal =
								phase(ref) === "aborted" &&
								!ref.session &&
								current.registry.get(ref.id) === ref &&
								inScope(current, ref);
							if (!terminal && !sameTarget(current, target)) {
								throw new Error("The agent changed before it could be stopped.");
							}
						}
						if (!(await lifecycle.release(ref.id, ref, { tombstone: true }))) {
							throw new Error("The agent changed before it could be stopped.");
						}
					} finally {
						stopping.delete(ref);
					}
					return;
				}
				case "revive":
					if (!allowed.canRevive) throw new Error("This agent cannot be revived in its current state.");
					await lifecycle.ensureLive(ref.id);
			}
		},
	};
}

function scopeKey(mode: InteractiveMode): ScopeKey {
	const { session, sessionManager, collabGuest: guest } = mode;
	return {
		session,
		manager: sessionManager,
		id: sessionManager.getSessionId(),
		file: sessionManager.getSessionFile(),
		navigation: sessionManager.branchNavigationRevision,
		epoch: session.transcriptEpoch,
		guest,
	};
}

function sameScope(a: ScopeKey, b: ScopeKey): boolean {
	return (
		a.session === b.session &&
		a.manager === b.manager &&
		a.id === b.id &&
		a.file === b.file &&
		a.navigation === b.navigation &&
		a.epoch === b.epoch &&
		a.guest === b.guest
	);
}

function inScope(scope: Scope, ref: AgentRef): boolean {
	if (ref.id === MAIN_AGENT_ID) return false;
	if (scope.guest) return true; // Same mirror and read authority the Collab Agent Hub uses.
	const root = ref.history?.rootSessionId;
	if (root !== undefined) return root === scope.id;
	// Don't fall back to the whole process-wide registry for a file-less agent or session.
	return Boolean(scope.file?.endsWith(".jsonl") && ref.sessionFile && isSessionTreeRef(ref, scope.file));
}

function phase(ref: AgentRef): Target["phase"] {
	return ref.status === "running" || ref.status === "idle" ? "live" : ref.status;
}

function sameTarget(scope: Scope, target: Target): boolean {
	const { ref } = target;
	return (
		scope.identities.get(ref) === target &&
		scope.registry.get(ref.id) === ref &&
		ref.generation === target.generation &&
		ref.session === target.session &&
		phase(ref) === target.phase &&
		inScope(scope, ref)
	);
}

function capabilities(ref: AgentRef, canWrite: boolean): Pick<AgentControl, "canMessage" | "canStop" | "canRevive"> {
	const writable = canWrite && ref.kind !== "advisor" && !ref.history?.readOnly;
	return {
		canMessage: writable && ref.status !== "aborted" && (!ref.runsElsewhere || IrcBus.global().hasReceiver(ref.id)),
		canStop: writable && ref.status !== "aborted",
		canRevive:
			writable &&
			!ref.runsElsewhere &&
			!ref.session &&
			(ref.status === "parked" || (ref.status === "aborted" && !!ref.sessionFile)),
	};
}

function requiredText(text: string | undefined): string {
	const trimmed = text?.trim();
	if (!trimmed) throw new Error("Enter a message first.");
	return trimmed;
}

function queuedAudio(message: AgentMessage): boolean {
	return (
		message.role === "user" &&
		typeof message.content !== "string" &&
		message.content.some(part => part.type === "audio")
	);
}

function queueDisplay(scope: Scope, mode: InteractiveMode): Pick<ControlState, "queue" | "steering" | "recall"> {
	const queued = scope.session.getQueuedMessages();
	const result: string[] = [];
	const add = (text: string) => {
		if (result.length < 128) result.push(maskText(scope, text, 1024) || "[Attachment]");
		else if (result.length === 128) result.push("More queued messages omitted.");
	};
	for (const text of queued.steering) add(text);
	for (const entry of mode.compactionQueuedMessages) if (entry.mode === "steer") add(entry.text);
	const followStart = result.length;
	for (const text of queued.followUp) add(text);
	if (mode.yieldCompaction) add(mode.yieldCompaction.text);
	for (const entry of mode.compactionQueuedMessages) if (entry.mode === "followUp") add(entry.text);
	// Match InputController's Alt+Up order. The leading live/delivering messages
	// are still displayed, but the model has already taken them.
	let recall: number | undefined;
	if (queued.steering.length > queued.liveSteered) recall = queued.steering.length - 1;
	else if (
		!mode.yieldCompaction &&
		queued.followUp.length &&
		scope.session.agent.peekFollowUpQueue().some(isUserAuthoredQueuedMessage)
	)
		recall = followStart + queued.followUp.length - 1;
	else if (mode.compactionQueuedMessages.length)
		recall = mode.compactionQueuedMessages.at(-1)!.mode === "steer" ? followStart - 1 : result.length - 1;
	else if (mode.yieldCompaction) recall = followStart + queued.followUp.length;
	return {
		queue: result,
		steering: followStart,
		recall: !mode.focusedAgentId && recall !== undefined && recall < 128 ? recall : undefined,
	};
}

async function readInspection(scope: Scope, ref: AgentRef, verify: () => void): Promise<AgentMessage[]> {
	if (scope.guest) return readRemoteInspection(scope.guest.hubRemote, ref.id, verify);
	if (ref.sessionFile) {
		const saved = await loadSessionTranscriptReadOnly(ref.sessionFile, agentTranscriptStorage(ref));
		if (saved.length > 0) return saved;
	}
	verify();
	return ref.session?.messages ?? [];
}

async function readRemoteInspection(remote: AgentHubRemote, id: string, verify: () => void): Promise<AgentMessage[]> {
	// A cursor beyond EOF reports the current size and file identity without returning its contents.
	const probe = await remote.readTranscript(id, Number.MAX_SAFE_INTEGER);
	verify();
	if (!probe || probe.error) throw new Error("The Collab host could not read this agent transcript.");
	if (probe.newSize === 0) return [];
	const offset = Math.max(0, probe.newSize - REMOTE_READ_BYTES);
	const chunk = await remote.readTranscript(id, offset, { file: probe.file });
	if (!chunk || chunk.error || chunk.newSize < probe.newSize) {
		throw new Error("The Collab agent transcript changed or could not be read.");
	}
	// The offset can land inside a JSONL record. Start at the next complete line.
	const firstLine = offset === 0 ? -1 : chunk.text.indexOf("\n");
	if (offset !== 0 && firstLine === -1) return [];
	const entries = parseSessionEntries(chunk.text.slice(firstLine + 1)).filter(entry => entry.type !== "session");
	return buildSessionContext(entries, undefined, undefined, { transcript: true }).messages;
}

function maskText(scope: Scope, raw: string, maxBytes: number, ref?: AgentRef): string {
	const live = ref?.session;
	const agentMasked = live && isLocalAgentSession(live) ? (live.obfuscator?.obfuscate(raw) ?? raw) : raw;
	const masked = scope.session.obfuscator?.obfuscate(agentMasked) ?? agentMasked;
	const sanitized = sanitizeText(masked);
	return truncateHeadBytes(scope.token ? sanitized.replaceAll(scope.token, "[redacted]") : sanitized, maxBytes).text;
}

function renderInspection(scope: Scope, ref: AgentRef, messages: readonly AgentMessage[]): string {
	const rows: string[] = [];
	let bytes = INSPECTION_BYTES - OMITTED.length - 2;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		let row: string;
		switch (message.role) {
			case "user":
				if (message.synthetic || message.attribution === "agent") continue;
				row = "You";
				break;
			case "assistant":
				row = "Agent";
				break;
			case "toolResult":
				if (isSyntheticToolResultMessage(message)) continue;
				row = "Tool result";
				break;
			case "custom":
			case "hookMessage":
				if (!message.display) continue;
				row = "Notice";
				break;
			case "compactionSummary":
			case "branchSummary":
				row = `Summary: ${maskText(scope, message.summary, INSPECTION_ROW_BYTES, ref)}`;
				break;
			default:
				continue;
		}
		if ("content" in message) {
			let left = INSPECTION_ROW_BYTES;
			const content =
				typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
			let text = "";
			for (const part of content) {
				if (part.type !== "text") continue;
				const chunk = maskText(scope, part.text, left, ref);
				if (!chunk) continue;
				text += text ? `\n${chunk}` : chunk;
				left -= Buffer.byteLength(chunk) + 1;
				if (left <= 0) break;
			}
			if (!text) continue;
			row += `: ${text}`;
		}
		bytes -= Buffer.byteLength(row) + 2;
		if (bytes < 0 || rows.length === 80) {
			rows.push(OMITTED);
			break;
		}
		rows.push(row);
	}
	return rows.reverse().join("\n\n") || "No text transcript is available yet.";
}
