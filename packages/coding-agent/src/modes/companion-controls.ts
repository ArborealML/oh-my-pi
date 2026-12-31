import {
	type AgentMessage,
	getQueuedMessageOrder,
	isSyntheticToolResultMessage,
	markQueuedMessageOrder,
	type QueuedMessageQueue,
} from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { isEnoent, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import { parseImageMetadata } from "@oh-my-pi/pi-utils/mime";
import { richTextToPlainCopy } from "../atoms";
import type { CollabGuestLink } from "../collab/guest";
import {
	disabledProviderIds,
	filterAvailableModelsByEnabledPatterns,
	formatModelString,
	formatModelStringWithRouting,
} from "../config/model-resolver";
import { cfgEnabledModels } from "../config/model-settings";
import { startupFailureNames } from "../extensibility/extensions/load-errors";
import type { GoalMutationAdmission } from "../goals/runtime";
import { IrcBus } from "../irc/bus";
import { sendOperatorMessage } from "../registry/agent-chat";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	agentTranscriptStorage,
	extensionAgentPartial,
	MAIN_AGENT_ID,
} from "../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../registry/persisted-agents";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { SessionSecrets } from "../secrets/session-secrets";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import type { AgentSession } from "../session/agent-session";
import { isAgentViewSession, isLocalAgentSession } from "../session/agent-session-handle";
import { isUserAuthoredMessage, USER_INTERRUPT_LABEL } from "../session/messages";
import { ownerRuntimeForSession } from "../session/owner-requests";
import {
	companionQueuedAttachmentLabels,
	companionQueuedDraft,
	isUserAuthoredQueuedMessage,
	replaceCompanionQueuedDraft,
} from "../session/queued-messages";
import { getToolSchemaMetadataRevision } from "../session/context-usage";
import { buildBranchContext, buildSessionContext, getRestorableSessionModels } from "../session/session-context";
import { EPHEMERAL_MODEL_CHANGE_ROLE, resolveSessionLeafId, type SessionEntry } from "../session/session-entries";
import { resolveThinkingArgument } from "../slash-commands/helpers/effort";
import {
	loadSessionJournalReadOnly,
	loadSessionTranscriptReadOnly,
	parseSessionEntries,
} from "../session/session-loader";
import { FileSessionStorage, type SessionStorage, type SessionStorageStat } from "../session/session-storage";
import type { Goal, GoalStatus } from "../tools/details/goal";
import { truncateHeadBytes } from "../tools/streaming-output";
import { getLatestTodoPhasesFromEntries, isTodoPhase } from "../tools/todo";
import type { CommandOutput } from "./command-output";
import type { AgentChatDetails, AgentChatTranscript, RemoteAgentChatTranscript } from "./companion-bridge";
import { COMPANION_ATTACHMENT_BYTES, COMPANION_MAX_ATTACHMENTS, type CompanionFile } from "./companion-files";
import type { TodoAgentLookup } from "./companion-todos";
import type { InteractiveMode } from "./interactive-mode";
import type { CompactionQueuedMessage } from "./types";
import { continuesConversation } from "./utils/conversation-position";
import type { AgentHubRemote } from "./view-model/overlays/agent-hub";

export interface ControlState {
	reviews?: true;
	running: boolean;
	ownerWaiting?: boolean;
	loadFailures?: string[];
	activity?: string;
	model?: string;
	effort?: { current?: string; levels: string[] };
	images?: true;
	files?: true;
	uploadChunks?: true;
	runningInput?: true;
	runningAttachments?: true;
	runningCompletion?: true;
	runningModel?: true;
	immediate?: true;
	goal?: GoalControlState;
	output?: CommandOutput;
	queue: string[];
	queueTargets?: (null | { id: string; text?: string; attachments?: string[] })[];
	/** Send order, independent of delivery order. A null blocks recall across that position. */
	queueOrder?: (string | null)[];
	steering?: number;
	recall?: number;
	agents: AgentControl[];
	inspection?: { id: string; text: string };
}

export interface GoalControlState {
	target: string;
	current?: Pick<Goal, "id" | "objective" | "tokensUsed" | "timeUsedSeconds" | "tokenBudget"> & {
		status: Exclude<GoalStatus, "dropped">;
	};
}

export type GoalControlAction = { op: "goal"; target: string; verb: "set" | "budget" | "pause" | "resume" | "drop" };

export interface GoalControlAdmission extends GoalMutationAdmission {
	signal?: AbortSignal;
	prefill?: string;
}

export type ControlAction =
	| GoalControlAction
	| GeneralControlAction
	| {
			op: "steerAttached" | "followUpAttached";
			text: string;
			images?: ImageContent[];
			files?: readonly CompanionFile[];
	  }
	| { op: "editQueuedAttached"; target: string; text: string; remove: readonly number[] }
	| { op: "recallQueued" | "previewQueued"; targets: readonly string[] };

interface GeneralControlAction {
	op:
		| "interrupt"
		| "immediate"
		| "steer"
		| "followUp"
		| "recall"
		| "cancelQueued"
		| "editQueued"
		| "inspect"
		| "message"
		| "stop"
		| "revive"
		| "effort"
		| "model";
	target?: string;
	text?: string;
}

interface AgentControl {
	id: string;
	chat?: string;
	label: string;
	status: string;
	canMessage: boolean;
	canStop: boolean;
	canRevive: boolean;
}

export interface ControlModel {
	id: string;
	window: number;
	efforts?: readonly Effort[];
	current?: true;
	resident?: true;
	unavailable?: string;
}

export interface CompanionControls {
	snapshot(): ControlState;
	/** Local identity only: invalidate the wire revision when a run or its active user prompt changes. */
	inputRun?(): object | undefined;
	models?(catalog?: true): Iterable<ControlModel>;
	agentChat?(target: string, verify: () => void): Promise<AgentChatTranscript | RemoteAgentChatTranscript>;
	/** Host-only identity and journal access. Neither raw value is a wire field. */
	todoBranch?(): readonly SessionEntry[] | undefined;
	todoAgentIdentity?: TodoAgentLookup;
	execute(action: ControlAction, verify?: () => void, signal?: AbortSignal): Promise<void | QueuePreview>;
	dispose(): void;
}

interface QueuePreview {
	images: ImageContent[];
	files: CompanionFile[];
}

interface QueueUpload {
	images?: readonly ImageContent[];
	files?: readonly CompanionFile[];
}

export interface RunningInput {
	behavior: "steer" | "followUp";
	verify(): void;
	onQueued?(message: AgentMessage): void;
}

export interface ImmediateInput {
	verify(): void;
	send(dispatch: (verify: () => void) => Promise<void>): Promise<void>;
}

interface ControlOptions {
	terminalOnly?: () => boolean;
	bridgeToken?: string;
	imageInput?: boolean;
	fileInput?: boolean;
	goal?: {
		current(): Goal | null | undefined;
		execute(verb: GoalControlAction["verb"], admission: GoalControlAdmission): Promise<void>;
	};
	submitRunning?: (
		text: string,
		id: string,
		run: RunningInput,
		images?: ImageContent[],
		files?: readonly CompanionFile[],
	) => Promise<void>;
	submitImmediate?: (text: string, id: string, input: ImmediateInput) => Promise<void>;
	isCompactionDispatching?: (item: CompactionQueuedMessage | AgentMessage) => boolean;
	compactionDispatching?: () => Iterable<CompactionQueuedMessage>;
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
	chats: Map<string, ChatIdentity>;
	transcripts: Map<Target, AgentTranscript>;
	todoSpawnProofs: WeakMap<AgentRef, TodoSpawnProof>;
	todoSpawnReads: number;
	queueIdentities: WeakMap<AgentMessage | CompactionQueuedMessage, QueueTarget>;
	queueTargets: Map<string, { target: QueueTarget; editable: boolean; attachments?: number }>;
	/** Original Companion uploads, keyed by queue object, never projected into state. */
	queueUploads: Map<AgentMessage, QueueUpload>;
	goalTarget?: { token: string; id?: string; status?: GoalStatus; budget?: number };
	goalText?: { raw: string; maskKey?: object; text: string };
	inputRun?: object;
	unsubscribe: () => void;
	scanned: boolean;
	inspection?: ControlState["inspection"];
	inspectRequest?: object;
}

interface ChatIdentity {
	id: string;
	ref: AgentRef;
	mask?: SecretObfuscator;
	cwd?: string;
}

interface StoredAgentChat {
	messages: readonly AgentMessage[];
	details?: AgentChatDetails;
	mask?: SecretObfuscator;
}

interface TodoSpawnProof {
	source: object | string;
	tail?: SessionEntry;
	stamp?: number;
	size?: number;
	callId?: string | null;
	nextRead?: number;
	pending?: boolean;
}

interface AgentTranscript {
	cache?: { key: readonly unknown[]; snapshot: StoredAgentChat };
	pending?: Promise<StoredAgentChat>;
	live?: LiveAgentChatMessages;
}

interface Target {
	id: string;
	chat?: ChatIdentity;
	ref: AgentRef;
	generation: number;
	session: AgentRef["session"];
	phase: "live" | "parked" | "aborted";
}

type QueueTarget = { id: string } & (
	| { queue: QueuedMessageQueue; item: WeakRef<AgentMessage> }
	| { queue: "compaction"; item: WeakRef<CompactionQueuedMessage> }
);

export const QUEUE_EDIT_BYTES = 65_536;
export const QUEUE_TARGET_LIMIT = 128;
// Bound the aggregate as well so escaping editable text cannot overflow a state frame.
const QUEUE_EDIT_BUDGET = 512 * 1024;

// Reserve space for the 6 MiB image budget and worst-case JSON escaping in the 16 MiB state frame.
const MAX_AGENTS = 512;
const ACTIVITY_WINDOW_MS = 15_000;
const INSPECTION_BYTES = 48 * 1024;
const INSPECTION_ROW_BYTES = 6 * 1024;
const REMOTE_READ_BYTES = 512 * 1024;
const OMITTED = "Earlier agent transcript omitted.";
const TRANSCRIPT_CACHE_SIZE = 4;
const TODO_SPAWN_PROOF_BYTES = 512 * 1024;
const TODO_SPAWN_READ_LIMIT = 4;
const TODO_SPAWN_RECHECK_MS = 1_000;
const AIR_RESIDENT_MODELS_EVENT = "air:resident-models:v1";
const transcriptStorage = new FileSessionStorage();
const emptyTranscript: readonly AgentMessage[] = [];
const emptyStoredChat: StoredAgentChat = { messages: emptyTranscript };

/** Companion acts on the main session, independent of the terminal's focused view. */
export function createCompanionControls(mode: InteractiveMode, options: ControlOptions = {}): CompanionControls {
	let scope: Scope | undefined;
	let disposed = false;
	const token = options.bridgeToken ?? process.env.OMP_BRIDGE_TOKEN;
	const stopping = new WeakSet<AgentRef>();
	const runningAttachments = options.submitRunning && (options.imageInput || options.fileInput);
	const trackInputRun = options.submitImmediate || runningAttachments;

	const currentScope = (): Scope => {
		const key = scopeKey(mode);
		const registry = key.guest?.agentRegistry ?? AgentRegistry.global();
		if (scope && sameScope(scope, key) && scope.registry === registry) return scope;
		const chats =
			scope?.registry === registry &&
			scope.session === key.session &&
			scope.manager === key.manager &&
			scope.id === key.id &&
			scope.guest === key.guest
				? scope.chats
				: new Map<string, ChatIdentity>();
		if (scope) closeScope(scope);
		const identities = new WeakMap<AgentRef, Target>();
		const transcripts = new Map<Target, AgentTranscript>();
		// Parked → live → parked can happen between snapshots without a new registry ref.
		const unsubscribeRegistry = registry.onChange(({ type, ref }) => {
			const chat = chats.get(ref.id);
			if (chat?.ref === ref) {
				if (type === "removed") chats.delete(ref.id);
				else rememberChildPolicy(chat);
			}
			const target = identities.get(ref);
			if (target && (type === "removed" || ref.session !== target.session || phase(ref) !== target.phase)) {
				identities.delete(ref);
				transcripts.delete(target);
			}
		});
		const unsubscribeEvents =
			(options.goal || trackInputRun) &&
			!key.guest &&
			key.session.subscribe(event => {
				if (scope !== next) return;
				if (event.type === "goal_updated" && !sameGoalTarget(next, event.goal)) next.goalTarget = undefined;
				// A queued prompt can start inside the same run while input is being prepared.
				if (trackInputRun && event.type === "message_start" && isUserAuthoredMessage(event.message)) {
					next.inputRun = {};
				}
			});
		const next: Scope = {
			...key,
			registry,
			token,
			targets: new Map(),
			identities,
			chats,
			transcripts,
			todoSpawnProofs: new WeakMap(),
			todoSpawnReads: 0,
			queueIdentities: new WeakMap(),
			queueTargets: new Map(),
			queueUploads: new Map(),
			unsubscribe: () => {
				unsubscribeRegistry();
				if (unsubscribeEvents) unsubscribeEvents();
				unsubscribeRun?.();
			},
			scanned: false,
		};
		const unsubscribeRun =
			trackInputRun && !key.guest
				? key.session.subscribeRunState(state => {
						if (state === "running") next.inputRun = {};
					})
				: undefined;
		if (unsubscribeRun && key.session.isRunActive) next.inputRun = {};
		return (scope = next);
	};

	const running = (current: Scope): boolean =>
		current.guest
			? Boolean(current.guest.state?.isStreaming)
			: current.session.isRunActive || current.session.isStreaming;

	const terminalOnly = (): boolean =>
		options.terminalOnly?.() ??
		(mode.editorAreaDialogOpen() || mode.shell.overlays.open() || mode.approvalOwnsComposer);

	const verifyModelSelection = (current: Scope): void => {
		const { session } = current;
		if (current.guest) throw new Error("Use the Collab host terminal to change this session.");
		if (terminalOnly()) throw new Error("Finish the open dialog in the terminal first.");
		if (
			mode.isShuttingDown ||
			mode.hasPendingSubmission({ unstartedOnly: true }) ||
			session.isSessionTransitioning ||
			session.isAborting ||
			(!session.isRunActive && (session.isStreaming || session.hasAdmittedSubmission)) ||
			session.isCompacting ||
			session.isBashRunning ||
			session.isEvalRunning
		) {
			throw new Error("The session is busy.");
		}
	};

	const airModels = (current: Scope) => {
		let resident: ReadonlySet<string> | undefined;
		let unavailable: ReadonlyMap<string, string> | undefined;
		mode.eventBus?.emit(AIR_RESIDENT_MODELS_EVENT, {
			sessionId: current.id,
			accept(active: ReadonlySet<string>, disabled?: ReadonlyMap<string, string>) {
				resident = active;
				unavailable = disabled;
			},
		});
		return { resident, unavailable };
	};

	return {
		dispose(): void {
			disposed = true;
			if (scope) closeScope(scope);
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
			for (const ref of rosterByActivity(current)) {
				let target = current.identities.get(ref);
				if (!target || !sameTarget(current, target)) {
					target = {
						id: crypto.randomUUID(),
						// The Collab guest mirror can inspect a transcript, but it cannot
						// project it through the host agent's own redactor.
						chat: current.guest ? undefined : chatIdentity(current, ref),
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
					chat: target.chat?.id,
					label: maskText(current, ref.displayName || ref.id, 256, ref),
					status: ref.status,
					...capabilities(ref, canWrite && !stopping.has(ref)),
				});
				if (agents.length >= MAX_AGENTS) break;
			}
			if (current.inspection && !current.targets.has(current.inspection.id)) current.inspection = undefined;
			const model = !current.guest && current.session.model;
			const goal = !current.guest ? options.goal?.current() : undefined;
			return {
				running: running(current),
				ownerWaiting: current.guest
					? undefined
					: ownerRuntimeForSession(mode.sessionManager)?.suspended || undefined,
				model: model && !model.provider.includes("/") ? formatModelString(model) : undefined,
				loadFailures: current.guest
					? undefined
					: startupFailureNames(current.session)?.map(name => maskText(current, name, 128)),
				effort:
					model && model.reasoning
						? {
								current: current.session.configuredThinkingLevel(),
								levels: current.session.getAvailableEffortSelectors(),
							}
						: undefined,
				runningInput: options.submitRunning && !current.guest ? true : undefined,
				runningAttachments: runningAttachments && !current.guest ? true : undefined,
				runningCompletion: options.submitRunning && !current.guest ? true : undefined,
				// Like the terminal picker, configure the next dispatch, not the open provider stream.
				runningModel: model && current.session.isRunActive ? true : undefined,
				immediate: options.submitImmediate && !current.guest ? true : undefined,
				goal: goal !== undefined ? goalDisplay(current, goal) : undefined,
				images:
					options.imageInput && !current.guest && current.session.model?.input.includes("image")
						? true
						: undefined,
				files:
					options.fileInput && !current.guest && current.session.model?.input.includes("text") ? true : undefined,
				...(current.guest
					? { queue: [] }
					: queueDisplay(current, mode, canWrite && !current.session.isAborting, options)),
				agents,
				inspection: current.inspection,
			};
		},

		inputRun() {
			return scope?.inputRun;
		},

		todoBranch() {
			if (!disposed) return currentScope().manager.getBranchView();
		},

		todoAgentIdentity(id, resultTime, taskCallId) {
			if (!disposed) return todoAgentIdentity(currentScope(), MAIN_AGENT_ID, id, resultTime, taskCallId);
		},

		async agentChat(id, verify) {
			if (disposed) throw new Error("The Companion link is closed.");
			const current = currentScope();
			const target = current.targets.get(id);
			if (!target?.chat) throw new Error("This agent changed. Select it again from the roster.");
			const chat = target.chat;
			const verifyTarget = () => {
				if (
					disposed ||
					mode.isShuttingDown ||
					current.session.isSessionTransitioning ||
					currentScope() !== current ||
					!sameTarget(current, target)
				) {
					throw new Error("This agent changed. Select it again from the roster.");
				}
			};
			verify();
			verifyTarget();
			const { ref, session: live } = target;
			const file = ref.sessionFile;
			rememberChildPolicy(chat);
			const remote = live && isAgentViewSession(live) && live.companionChat?.bind(live);
			if (remote) {
				return {
					todoAgentIdentity: (id, resultTime, taskCallId) =>
						todoAgentIdentity(current, ref.id, id, resultTime, taskCallId),
					parentMaskKey: outputMaskKey(current.session.obfuscator),
					mask: (raw, streaming) => outputMask(current.session.obfuscator, raw, streaming),
					async remote(query) {
						verify();
						verifyTarget();
						const page = await remote(query);
						verify();
						verifyTarget();
						return page;
					},
				};
			}
			const transcript = trackTranscript(current, target);
			const local = live && isLocalAgentSession(live) ? live : undefined;
			const liveChat = local ? (transcript.live ??= new LiveAgentChatMessages()) : undefined;
			let stored = emptyStoredChat;
			if (!local) {
				const pending =
					transcript.pending ??
					(transcript.pending = readStoredAgentChat(current, chat, transcript, () => {
						verifyTarget();
						if (file !== ref.sessionFile) throw new Error("The agent transcript changed.");
					}));
				try {
					stored = await pending;
				} finally {
					if (transcript.pending === pending) transcript.pending = undefined;
				}
				verify();
				verifyTarget();
				if (file !== ref.sessionFile) throw new Error("The agent transcript changed.");
			}
			const agent = chat.mask;
			const parent = current.session.obfuscator;
			return {
				messages: local && liveChat ? liveChat.read(local) : stored.messages,
				partial: local?.agent.state.streamMessage ?? extensionAgentPartial(ref),
				running: local ? local.isRunActive || local.isStreaming : ref.status === "running",
				get details() {
					return local && liveChat ? liveChat.details(local) : stored.details;
				},
				agentMaskKey: outputMaskKey(agent),
				parentMaskKey: outputMaskKey(parent),
				todoAgentIdentity: (id, resultTime, taskCallId) =>
					todoAgentIdentity(current, ref.id, id, resultTime, taskCallId),
				mask: (raw, streaming) => {
					// Keep any live grants as well as rules recovered from the latest journal.
					const agentMasked = outputMask(agent, outputMask(stored.mask, raw, streaming), streaming);
					return agent === parent ? agentMasked : outputMask(parent, agentMasked, streaming);
				},
			};
		},

		*models(catalog): IterableIterator<ControlModel> {
			if (disposed) throw new Error("The Companion link is closed.");
			const current = currentScope();
			verifyModelSelection(current);
			const { resident: activeAir, unavailable } = airModels(current);
			const identifiers = new Map<string, Model | undefined>();
			for (const model of current.session.getAvailableModels()) {
				if (model.provider.includes("/")) continue;
				if (model.provider === "air" && (unavailable?.has(model.id) || (!catalog && !activeAir?.has(model.id))))
					continue;
				const id = formatModelString(model);
				identifiers.set(id, identifiers.has(id) ? undefined : model);
			}
			// Variants can share provider/id. Do not advertise a choice we cannot resolve exactly.
			for (const [id, model] of identifiers) {
				if (!model) continue;
				const resident = catalog && model.provider === "air" && activeAir?.has(model.id);
				if (catalog && model.provider === "air" && !resident) continue;
				yield {
					id,
					window: model.contextWindow ?? 0,
					efforts: catalog ? getSupportedEfforts(model) : undefined,
					current: catalog && routedModelsAreEqual(current.session.model, model) ? true : undefined,
					resident: resident ? true : undefined,
				};
			}
			// Add unloaded AIR models last so they cannot displace existing choices at the wire limit.
			if (catalog) {
				for (const [id, model] of identifiers) {
					if (model?.provider === "air" && !activeAir?.has(model.id)) {
						yield {
							id,
							window: model.contextWindow ?? 0,
							efforts: getSupportedEfforts(model),
							current: routedModelsAreEqual(current.session.model, model) ? true : undefined,
						};
					}
				}
				if (!unavailable?.size || disabledProviderIds(current.session.settings).has("air")) return;
				const { settings, modelRegistry } = current.session;
				const patterns = cfgEnabledModels.get(settings);
				let allowed: Set<string> | undefined;
				if (patterns?.length) {
					// Resolve globs, ambiguous names and role aliases against the full pool.
					// These catalog entries have no endpoint and never enter the registry.
					const pool = modelRegistry
						.getAvailable()
						.filter(model => model.provider !== "air" || !unavailable.has(model.id));
					for (const id of unavailable.keys()) {
						pool.push(
							buildModel({
								id,
								name: id,
								provider: "air",
								api: "openai-completions",
								baseUrl: "",
								input: [],
								contextWindow: null,
								maxTokens: null,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							}),
						);
					}
					allowed = new Set(
						filterAvailableModelsByEnabledPatterns(pool, patterns, settings)
							.filter(model => model.provider === "air")
							.map(model => model.id),
					);
				}
				for (const [id, reason] of unavailable) {
					if (!allowed || allowed.has(id)) yield { id: `air/${id}`, window: 0, unavailable: reason };
				}
			}
		},

		async execute(action: ControlAction, verify?: () => void, signal?: AbortSignal): Promise<void | QueuePreview> {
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
				case "goal": {
					const handler = options.goal;
					if (!handler) throw new Error("Goal controls are not available for this session.");
					const verifyGoalScope = () => {
						verifyScope();
						if (signal?.aborted || session.isAborting) throw new Error("The goal action was cancelled.");
					};
					const verifyGoal = () => {
						verifyGoalScope();
						const goal = handler.current();
						if (
							goal === undefined ||
							current.goalTarget?.token !== action.target ||
							!sameGoalTarget(current, goal) ||
							!goalActionAllowed(goal?.status, action.verb)
						) {
							throw new Error("The goal changed. Review it before trying again.");
						}
						return goal;
					};
					const goal = verifyGoal();
					// The editor only receives a prefill when its value can be shared as written.
					const objective = goal?.status !== "complete" ? goal?.objective : undefined;
					const prefill =
						action.verb === "set" &&
						objective !== undefined &&
						maskGoalObjective(current, objective) === objective
							? objective
							: undefined;
					await handler.execute(action.verb, {
						signal,
						verify: verifyGoal,
						verifyScope: verifyGoalScope,
						prefill,
					});
					return;
				}
				case "effort": {
					verifyModelSelection(current);
					const resolved = resolveThinkingArgument(session, action.target ?? "");
					if ("error" in resolved) throw new Error(resolved.error);
					session.setThinkingLevel(resolved.level);
					return;
				}
				case "model": {
					verifyModelSelection(current);
					const target = action.target;
					const separator = target?.indexOf("/") ?? -1;
					if (!target || separator < 1 || separator === target.length - 1) {
						throw new Error("That model is not available for this session.");
					}
					const provider = target.slice(0, separator);
					const id = target.slice(separator + 1);
					const find = () => {
						if (provider === "air") {
							const { resident, unavailable } = airModels(current);
							if (!resident?.has(id) || unavailable?.has(id)) return undefined;
						}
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
							verifyModelSelection(current);
							if (!routedModelsAreEqual(find(), model)) {
								throw new Error("That model is not available for this session.");
							}
						},
					});
					return;
				}
				case "immediate": {
					const submit = options.submitImmediate;
					if (!submit) throw new Error("Send Immediate is not available for this session.");
					const text = requiredText(action.text);
					const run = current.inputRun;
					const verifyAbort = () => {
						verifyScope();
						if (
							!run ||
							current.inputRun !== run ||
							!session.isRunActive ||
							session.isAborting ||
							session.isBashRunning ||
							session.isEvalRunning ||
							session.isCompacting ||
							mode.hasPendingSubmission({ unstartedOnly: true })
						) {
							throw new Error("The active run changed or is stopping. Review the session before trying again.");
						}
					};
					const verifyDestination = (dispatching: boolean) => {
						verifyScope();
						// Once dispatched, isStreaming includes this replacement's own setup.
						// Keep fencing competing runs through the final agent claim.
						if (
							current.inputRun !== run ||
							(dispatching ? session.agent.state.isStreaming : session.isStreaming) ||
							session.isAborting ||
							session.isCompacting ||
							session.isBashRunning ||
							session.isEvalRunning ||
							mode.hasPendingSubmission()
						) {
							throw new Error("The session is busy. Review it before sending again.");
						}
					};
					verifyAbort();
					await submit(text, current.id, {
						verify: verifyAbort,
						// Preserve user queues, but don't let their idle drain race the replacement for the next turn.
						send: dispatch =>
							session.withQueueDrainPaused(async () => {
								await session.abort({
									reason: USER_INTERRUPT_LABEL,
									verifyAbortAdmission: () => {
										verifyAbort();
										if (mode.loopModeEnabled) mode.pauseLoop();
									},
								});
								await session.waitForAdmittedSubmissions();
								const verifyReplacement = (dispatching: boolean) => {
									verifyDestination(dispatching);
									if (session.isRunActive) throw new Error("The interrupted run has not ended.");
								};
								verifyReplacement(false);
								await dispatch(() => verifyReplacement(true));
							}),
					});
					return;
				}
				case "interrupt":
				case "steer":
				case "followUp":
				case "steerAttached":
				case "followUpAttached": {
					const interrupt = action.op === "interrupt";
					const attached = action.op === "steerAttached" || action.op === "followUpAttached";
					const inputRun = current.inputRun;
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
							(attached && current.inputRun !== inputRun) ||
							session.isAborting ||
							(!session.isRunActive &&
								!(
									interrupt &&
									(session.isStreaming ||
										mode.hasPendingSubmission() ||
										ownerRuntimeForSession(mode.sessionManager)?.waiting)
								))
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
								await ownerRuntimeForSession(mode.sessionManager)?.stop();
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
							const { images, files } = attached ? action : {};
							if (attached && !images?.length && !files?.length) throw new Error("Add an attachment first.");
							if (images?.length && !options.imageInput)
								throw new Error("Running image input is not available.");
							if (files?.length && !options.fileInput) throw new Error("Running file input is not available.");
							await options.submitRunning(
								attached ? action.text.trim() : requiredText(action.text),
								current.id,
								{
									behavior: action.op === "steer" || action.op === "steerAttached" ? "steer" : "followUp",
									verify: verifyRun,
									onQueued: attached
										? message => current.queueUploads.set(message, { images, files })
										: undefined,
								},
								images,
								files,
							);
						}
					} finally {
						unsubscribe();
					}
					return;
				}
				case "cancelQueued":
				case "editQueued":
				case "editQueuedAttached": {
					const selection = action.target && current.queueTargets.get(action.target);
					if (!selection || session.isAborting) throw new Error("That queued message is no longer available.");
					const { target, editable, attachments = 0 } = selection;
					const remove = action.op === "editQueuedAttached" ? action.remove : undefined;
					let text: string | undefined;
					if (action.op !== "cancelQueued") {
						if (
							target.queue === "steering" ||
							(target.queue === "compaction" && target.item.deref()?.mode === "steer")
						)
							throw new Error(
								"Recall this steer to the composer before editing it. You can also edit it from the terminal.",
							);
						text = action.text;
						if (!editable) throw new Error("Edit this queued message from the terminal.");
						if (
							remove &&
							(!remove.length ||
								remove.length > attachments ||
								new Set(remove).size !== remove.length ||
								remove.some(i => !Number.isSafeInteger(i) || i < 0 || i >= attachments))
						)
							throw new Error("Those queued attachments are no longer available.");
						if (
							text === undefined ||
							text.length > QUEUE_EDIT_BYTES ||
							Buffer.byteLength(text) > QUEUE_EDIT_BYTES ||
							maskText(current, text, QUEUE_EDIT_BYTES) !== text
						) {
							throw new Error("Enter plain message text. Use the terminal for commands or structured input.");
						}
						if (!text.trim() && attachments === (remove?.length ?? 0))
							throw new Error("Keep an attachment or enter a message.");
					}
					if (target.queue === "compaction") {
						const entry = target.item.deref();
						const queue = mode.compactionQueuedMessages;
						const index = entry ? queue.indexOf(entry) : -1;
						if (
							!entry ||
							index < 0 ||
							queue.lastIndexOf(entry) !== index ||
							!compactionQueueCurrent(mode) ||
							options.isCompactionDispatching?.(entry)
						)
							throw new Error("That queued message is no longer available.");
						if (text === undefined) {
							queue.splice(index, 1);
						} else {
							const draft = companionQueuedDraft(entry.text, entry.richText);
							if (
								!draft ||
								!session.isPlainQueueEdit(draft.text) ||
								!session.isPlainQueueEdit(text) ||
								maskText(current, draft.text, QUEUE_EDIT_BYTES) !== draft.text ||
								(remove && !companionQueuedAttachmentLabels(draft, entry.images?.length ?? 0, true))
							)
								throw new Error("Edit this queued message from the terminal.");
							const revised = replaceCompanionQueuedDraft(draft, text, entry.images?.length ?? 0, false, remove);
							if (!revised) throw new Error("Those queued attachments are no longer available.");
							const { richText, removed } = revised;
							const kept = removed ? entry.images?.filter((_, i) => !removed.has(i)) : entry.images;
							const replacement = {
								...entry,
								text: richText ? richTextToPlainCopy(richText) : text,
								richText,
								images: kept?.length ? kept : undefined,
							};
							markQueuedMessageOrder(replacement, entry);
							queue[index] = replacement;
						}
						mode.updatePendingMessagesDisplay();
					} else {
						const item = target.item.deref();
						if (!item || options.isCompactionDispatching?.(item))
							throw new Error("That queued message is no longer available.");
						const upload = current.queueUploads.get(item);
						const replacement = session.changeCompanionQueuedMessage(target.queue, item, text, remove);
						if (!replacement) throw new Error("That queued message is no longer available.");
						current.queueUploads.delete(item);
						if (upload && replacement !== item) {
							const imageCount = upload.images?.length ?? 0;
							const kept = remove
								? {
										images: upload.images?.filter((_, i) => !remove.includes(i)),
										files: upload.files?.filter((_, i) => !remove.includes(imageCount + i)),
									}
								: upload;
							if (kept.images?.length || kept.files?.length) current.queueUploads.set(replacement, kept);
						}
					}
					current.queueTargets.delete(target.id);
					return;
				}
				case "previewQueued":
				case "recallQueued": {
					const { queueOrder } = queueDisplay(current, mode, !session.isAborting, options);
					if (!matchesQueueSuffix(queueOrder, action.targets))
						throw new Error("The queued range changed or cannot be restored in Companion.");
					const steering = new Set<AgentMessage>();
					const followUp = new Set<AgentMessage>();
					const compaction = new Set<CompactionQueuedMessage>();
					const preview: QueuePreview | undefined =
						action.op === "previewQueued" ? { images: [], files: [] } : undefined;
					for (const [index, id] of action.targets.entries()) {
						const target = current.queueTargets.get(id)?.target;
						if (!target) throw new Error("The queued range changed.");
						const needsSteer = index === 0;
						if (target.queue === "compaction") {
							const item = target.item.deref();
							if (!item || (needsSteer && item.mode !== "steer"))
								throw new Error("Choose a pending steer to start the recall.");
							compaction.add(item);
						} else {
							const item = target.item.deref();
							if (!item || (needsSteer && target.queue !== "steering"))
								throw new Error("Choose a pending steer to start the recall.");
							(target.queue === "steering" ? steering : followUp).add(item);
							if (preview) {
								const upload = current.queueUploads.get(item);
								if (upload?.images) for (const image of upload.images) preview.images.push(image);
								if (upload?.files) for (const file of upload.files) preview.files.push(file);
							}
						}
					}
					if (preview) return preview;
					const queue = mode.compactionQueuedMessages;
					if (
						!session.recallCompanionQueue(steering, followUp, () => {
							if (!compaction.size) return;
							for (let i = queue.length - 1; i >= 0; i--) if (compaction.has(queue[i])) queue.splice(i, 1);
						})
					)
						throw new Error("The queued range changed.");
					for (const id of action.targets) current.queueTargets.delete(id);
					for (const item of steering) current.queueUploads.delete(item);
					for (const item of followUp) current.queueUploads.delete(item);
					if (compaction.size) mode.updatePendingMessagesDisplay();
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
							const verifyLive = () => {
								verifyScope();
								// Only a parked target may attach a new session to fulfill this send.
								if (
									current.registry.get(ref.id) !== ref ||
									!inScope(current, ref) ||
									ref.session !== live ||
									(target.session && target.session !== live) ||
									!capabilities(ref, !stopping.has(ref)).canMessage
								) {
									throw new Error("This agent changed before it could receive the message.");
								}
							};
							verifyLive();
							await live.prompt(body, {
								streamingBehavior: "steer",
								runCommands: false,
								expandPromptTemplates: false,
								throwOnDrop: true,
								notifyOnDrop: false,
								verifyQueueAdmission: isLocalAgentSession(live) ? verifyLive : undefined,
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

function sameGoalTarget(scope: Scope, goal: Goal | null): boolean {
	const target = scope.goalTarget;
	return (
		target !== undefined &&
		target.id === goal?.id &&
		target.status === goal?.status &&
		target.budget === goal?.tokenBudget
	);
}

function goalActionAllowed(status: GoalStatus | undefined, verb: GoalControlAction["verb"]): boolean {
	switch (status) {
		case undefined:
		case "complete":
			return verb === "set";
		case "active":
		case "budget-limited":
			return verb !== "resume";
		case "paused":
			return verb === "resume" || verb === "drop";
		case "dropped":
			return false;
	}
}

function maskGoalObjective(scope: Scope, objective: string): string {
	const mask = scope.session.obfuscator;
	const maskKey = outputMaskKey(mask);
	if (scope.goalText?.raw === objective && scope.goalText.maskKey === maskKey) return scope.goalText.text;
	const safe = sanitizeText(outputMask(mask, objective));
	const { text } = truncateHeadBytes(
		scope.token ? safe.replaceAll(scope.token, "[redacted]") : safe,
		QUEUE_EDIT_BYTES,
	);
	scope.goalText = { raw: objective, maskKey, text };
	return text;
}

function goalDisplay(scope: Scope, goal: Goal | null): GoalControlState {
	if (!sameGoalTarget(scope, goal)) {
		scope.goalTarget = { token: crypto.randomUUID(), id: goal?.id, status: goal?.status, budget: goal?.tokenBudget };
	}
	const target = scope.goalTarget!.token;
	if (!goal || goal.status === "dropped") {
		scope.goalText = undefined;
		return { target };
	}
	return {
		target,
		current: {
			id: goal.id,
			objective: maskGoalObjective(scope, goal.objective),
			status: goal.status,
			tokensUsed: goal.tokensUsed,
			timeUsedSeconds: goal.timeUsedSeconds,
			tokenBudget: goal.tokenBudget,
		},
	};
}

function rememberChildPolicy(chat: ChatIdentity): void {
	const { session } = chat.ref;
	if (!session) return;
	const cwd = session.sessionManager?.getCwd();
	if (cwd) chat.cwd = cwd;
	if (isLocalAgentSession(session)) chat.mask = session.obfuscator;
}

function chatIdentity(scope: Scope, ref: AgentRef): ChatIdentity {
	const old = scope.chats.get(ref.id);
	// Reopening a killed agent replaces its ref but preserves its original transcript and launch time.
	const reopened =
		old?.ref.status === "aborted" &&
		ref.sessionFile !== null &&
		old.ref.sessionFile === ref.sessionFile &&
		old.ref.createdAt === ref.createdAt;
	const chat = old && (old.ref === ref || reopened) ? old : { id: crypto.randomUUID(), ref };
	chat.ref = ref;
	rememberChildPolicy(chat);
	scope.chats.set(ref.id, chat);
	return chat;
}

function closeScope(scope: Scope): void {
	scope.unsubscribe();
	scope.transcripts.clear();
	scope.queueUploads.clear();
}

function trackTranscript(scope: Scope, target: Target): AgentTranscript {
	const transcript = scope.transcripts.get(target) ?? {};
	scope.transcripts.delete(target);
	scope.transcripts.set(target, transcript);
	if (scope.transcripts.size > TRANSCRIPT_CACHE_SIZE) {
		scope.transcripts.delete(scope.transcripts.keys().next().value!);
	}
	return transcript;
}

export function outputMaskKey(mask: SecretObfuscator | undefined): object | undefined {
	return mask?.withOutputRedaction(() => mask.projectionKey);
}

export function outputMask(mask: SecretObfuscator | undefined, text: string, streaming = false): string {
	if (!mask) return text;
	return mask.withOutputRedaction(() => {
		const end = streaming ? mask.streamPrefixEnd(text) : text.length;
		return mask.obfuscate(end === text.length ? text : text.slice(0, end));
	});
}

/** Cache child chat history and context accounting across polls on the child's home thread. */
export class LiveAgentChatMessages {
	#key?: readonly unknown[];
	#todos?: { revision: number; phases: AgentChatDetails["todos"] };
	#messages: readonly AgentMessage[] = emptyTranscript;
	#context?: {
		messages: readonly AgentMessage[];
		model: AgentSession["model"];
		systemPrompt: AgentSession["systemPrompt"];
		tools: AgentSession["agent"]["state"]["tools"];
		toolRevision: number;
		settingsRevision: number;
		usageRevision: number;
		value: AgentChatDetails["context"];
	};

	read(live: AgentSession): readonly AgentMessage[] {
		const messages = live.messages;
		const manager = live.sessionManager;
		const key = [
			messages,
			messages.length,
			messages.at(-1),
			manager?.bodyRevision,
			manager?.getLeafId(),
			live.isStreaming,
		];
		if (this.#key && key.every((part, index) => this.#key![index] === part)) return this.#messages;
		this.#key = key;
		const history = live.buildTranscriptSessionContext?.({
			collapseCompactedHistory: false,
			includeLiveTranscript: true,
			keepInFlightToolCalls: true,
		}).messages;
		return (this.#messages = history?.length ? history : messages.slice());
	}

	details(live: AgentSession): AgentChatDetails {
		const model = live.model;
		if (!this.#todos || this.#todos.revision !== live.todoRevision) {
			this.#todos = { revision: live.todoRevision, phases: live.getTodoPhases() };
		}
		return {
			model: model && formatModelStringWithRouting(model),
			effort: live.configuredThinkingLevel(),
			activity: liveAgentActivity(live),
			context: this.#contextUsage(live, model),
			todos: this.#todos.phases,
			todoBranch: live.sessionManager?.getBranchView(),
		};
	}

	#contextUsage(live: AgentSession, model: AgentSession["model"]): AgentChatDetails["context"] {
		const { systemPrompt, contextUsageRevision: usageRevision } = live;
		const tools = live.agent.state.tools;
		const toolRevision = getToolSchemaMetadataRevision(tools);
		const settingsRevision = live.settings.revision;
		const previous = this.#context;
		// Context accounting can scan the branch; streaming text deltas do not change its inputs.
		if (
			previous?.messages === this.#messages &&
			previous.model === model &&
			previous.systemPrompt === systemPrompt &&
			previous.tools === tools &&
			previous.toolRevision === toolRevision &&
			previous.settingsRevision === settingsRevision &&
			previous.usageRevision === usageRevision
		) {
			return previous.value;
		}
		const usage = live.getContextUsage();
		const value = usage && { tokens: usage.tokens, window: usage.contextWindow };
		this.#context = {
			messages: this.#messages,
			model,
			systemPrompt,
			tools,
			toolRevision,
			settingsRevision,
			usageRevision,
			value,
		};
		return value;
	}
}

/** Tool results can follow the assistant turn while other calls in its batch are still running. */
export function companionToolActivity(live: AgentSession): string | undefined {
	const { pendingToolCalls, messages } = live.agent.state;
	if (!pendingToolCalls.size) return undefined;
	const turn = messages.findLast(message => message.role === "assistant");
	let waits = 0;
	if (turn) {
		for (const block of turn.content) {
			if (block.type === "toolCall" && pendingToolCalls.has(block.id) && block.name === "wait") waits++;
		}
	}
	return waits === pendingToolCalls.size ? "Waiting" : "Executing tool";
}

function liveAgentActivity(live: AgentSession): string | undefined {
	if (live.isAborting) return "Stopping";
	if (live.isCompacting) return "Compacting context";
	if (live.isRetrying) return "Retrying";
	if (live.isBashRunning) return "Running command";
	if (live.isEvalRunning) return "Evaluating";
	const tool = companionToolActivity(live);
	if (tool) return tool;
	if (!live.isStreaming && !live.isRunActive) return undefined;
	const { streamMessage } = live.agent.state;
	switch (streamMessage?.role === "assistant" ? streamMessage.content.at(-1)?.type : undefined) {
		case "thinking":
			return "Reasoning";
		case "toolCall":
			return "Preparing tool call";
		case "text":
			return "Responding";
		default:
			return "Working";
	}
}

async function readStoredAgentChat(
	scope: Scope,
	chat: ChatIdentity,
	transcript: AgentTranscript,
	verify: () => void,
): Promise<StoredAgentChat> {
	const { ref } = chat;
	const file = ref.sessionFile;
	if (!file) return emptyStoredChat;
	const storage = agentTranscriptStorage(ref) ?? transcriptStorage;
	let stat: SessionStorageStat;
	try {
		stat = storage === transcriptStorage ? await Bun.file(file).stat() : storage.statSync(file);
	} catch (error) {
		if (isEnoent(error)) {
			transcript.cache = undefined;
			return emptyStoredChat;
		}
		throw new Error("The agent transcript could not be read.");
	}
	verify();
	const { settings } = scope.session;
	const cwd = settings && (chat.cwd ?? scope.manager.getCwd());
	const key = [file, storage, stat.size, stat.mtimeMs, cwd, settings?.revision];
	const cached = transcript.cache;
	if (cached && key.every((part, index) => cached.key[index] === part)) return cached.snapshot;
	let journal;
	try {
		journal = await loadSessionJournalReadOnly(file, storage);
	} catch {
		throw new Error("The agent transcript could not be read.");
	}
	verify();
	const { entries, header } = journal;
	const snapshot = storedChatSnapshot(entries, ref.runsElsewhere === true || phase(ref) !== "live");
	if (settings) {
		// A saved header can confirm a known workspace, never grant a new filesystem read.
		// Rebuild on each journal revision: new messages may introduce named references.
		if (isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)) && (!cwd || header?.cwd !== cwd)) {
			throw new Error("The agent transcript could not be protected.");
		}
		const dir = settings.getAgentDir();
		const secrets = new SessionSecrets(settings, dir, () => cwd, dir);
		try {
			await secrets.load(entries);
			snapshot.mask = secrets.obfuscator;
		} catch {
			throw new Error("The agent transcript could not be protected.");
		} finally {
			secrets.dispose();
		}
		verify();
	}
	transcript.cache = { key, snapshot };
	return snapshot;
}

function storedChatSnapshot(entries: SessionEntry[], includeDetails: boolean): StoredAgentChat {
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) byId.set(entry.id, entry);
	const branch: SessionEntry[] = [];
	for (let id = resolveSessionLeafId(entries); id !== null;) {
		const entry = byId.get(id);
		if (!entry) break;
		branch.push(entry);
		// An invalid parent cycle must not keep the reader spinning.
		byId.delete(id);
		id = entry.parentId ?? null;
	}
	branch.reverse();
	const context = buildBranchContext(branch, { transcript: true, includeLiveTranscript: true });
	if (!includeDetails) return { messages: context.messages };
	// A handoff is the child's working model. Only retry hops are temporary here.
	const selected = branch.findLast(
		entry => entry.type === "model_change" && entry.role !== EPHEMERAL_MODEL_CHANGE_ROLE,
	);
	const [recordedModel] = getRestorableSessionModels(
		context.models,
		selected?.type === "model_change" ? selected.role : undefined,
	);
	const model = typeof recordedModel === "string" ? recordedModel : undefined;
	const effort = typeof context.configuredThinkingLevel === "string" ? context.configuredThinkingLevel : undefined;
	let todos: AgentChatDetails["todos"];
	try {
		const phases = getLatestTodoPhasesFromEntries(branch);
		if (phases.length && phases.every(isTodoPhase)) todos = phases;
	} catch (error) {
		// The read-only loader can retain malformed tool/custom payloads. Do not lose the chat over a broken todo.
		if (!(error instanceof TypeError)) throw error;
	}
	return {
		messages: context.messages,
		details: model || effort || todos ? { model, effort, todos, todoBranch: branch } : undefined,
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

function rosterByActivity(scope: Scope): AgentRef[] {
	const refs = scope.registry.list().filter(ref => inScope(scope, ref));
	refs.sort((a, b) => b.lastActivity - a.lastActivity);
	// Anchor each group to its newest member. Pairwise "within 15s" comparisons
	// aren't transitive, and chaining adjacent times can pull in much older work.
	for (let start = 0; start < refs.length && start < MAX_AGENTS;) {
		const cutoff = refs[start]!.lastActivity - ACTIVITY_WINDOW_MS;
		let end = start + 1;
		while (end < refs.length && refs[end]!.lastActivity >= cutoff) end++;
		if (end > start + 1) {
			const group = refs.slice(start, end).sort((a, b) => a.createdAt - b.createdAt || a.generation - b.generation);
			for (let i = 0; i < group.length; i++) refs[start + i] = group[i]!;
		}
		start = end;
	}
	return refs;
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

function todoAgentIdentity(
	scope: Scope,
	parentId: string,
	id: string,
	resultTime: number,
	taskCallId: string,
): string | undefined {
	if (scope.guest || !Number.isFinite(resultTime)) return undefined;
	const ref = scope.registry.get(id);
	if (!ref || ref.kind !== "sub" || (ref.parentId ?? MAIN_AGENT_ID) !== parentId) return undefined;
	const target = scope.identities.get(ref);
	if (!target?.chat || scope.targets.get(target.id) !== target || !sameTarget(scope, target)) return undefined;
	// A queued spawn may register after its parent's result. Its own init record must
	// name that call before we link it; the name alone could now belong to another child.
	if (ref.createdAt <= resultTime || todoSpawnCall(scope, ref) === taskCallId) return target.id;
}

function todoSpawnCall(scope: Scope, ref: AgentRef): string | null | undefined {
	const live = ref.session && isLocalAgentSession(ref.session) ? ref.session.sessionManager : undefined;
	const file = ref.sessionFile;
	const source = live ?? file;
	if (!source) return undefined;
	let proof = scope.todoSpawnProofs.get(ref);
	if (!proof || proof.source !== source) {
		proof = { source };
		scope.todoSpawnProofs.set(ref, proof);
	}
	if (proof.callId !== undefined) return proof.callId;
	if (live) {
		const entries = live.getEntriesView();
		const tail = entries.at(-1);
		if (proof.tail !== tail) {
			proof.tail = tail;
			const init = entries.find(entry => entry.type === "session_init" && entry.parentToolCallId);
			if (init?.type === "session_init") proof.callId = init.parentToolCallId;
		}
	} else if (
		file &&
		!proof.pending &&
		(proof.nextRead ?? 0) <= performance.now() &&
		scope.todoSpawnReads < TODO_SPAWN_READ_LIMIT
	) {
		const read = proof;
		read.pending = true;
		scope.todoSpawnReads++;
		void readTodoSpawnProof(file, agentTranscriptStorage(ref) ?? transcriptStorage, read).finally(() => {
			scope.todoSpawnReads--;
			read.pending = false;
			read.nextRead = performance.now() + TODO_SPAWN_RECHECK_MS;
		});
	}
	return proof.callId;
}

async function readTodoSpawnProof(file: string, storage: SessionStorage, proof: TodoSpawnProof): Promise<void> {
	let stat: SessionStorageStat;
	try {
		stat = storage === transcriptStorage ? await Bun.file(file).stat() : storage.statSync(file);
		if (proof.size === stat.size && proof.stamp === stat.mtimeMs) return;
		const [prefix] = await storage.readTextSlices(file, TODO_SPAWN_PROOF_BYTES, 0);
		proof.size = stat.size;
		proof.stamp = stat.mtimeMs;
		const init = parseSessionEntries(prefix.slice(0, prefix.lastIndexOf("\n") + 1)).find(
			entry => entry.type === "session_init" && entry.parentToolCallId,
		);
		if (init?.type === "session_init") proof.callId = init.parentToolCallId;
		else if (stat.size >= TODO_SPAWN_PROOF_BYTES) proof.callId = null;
	} catch (error) {
		if (!isEnoent(error)) {
			// A proof we cannot read cannot authorize a jump.
			proof.callId = null;
			logger.debug("Companion could not verify the child launch", { error: String(error) });
		}
	}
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

function compactionQueueCurrent(mode: InteractiveMode): boolean {
	const origin = mode.compactionQueueOrigin ?? mode.yieldCompaction;
	return !origin || continuesConversation(mode.sessionManager, origin);
}

export function matchesQueueSuffix(order: readonly (string | null)[] | undefined, targets: readonly string[]): boolean {
	if (!order || !targets.length || targets.length > order.length) return false;
	const start = order.length - targets.length;
	return targets.every((id, i) => id === order[start + i]);
}

function queueDisplay(
	scope: Scope,
	mode: InteractiveMode,
	canWrite: boolean,
	options: ControlOptions,
): Pick<ControlState, "queue" | "queueTargets" | "queueOrder" | "steering" | "recall"> {
	const queued = scope.session.getCompanionQueue();
	const result: string[] = [];
	const targets: NonNullable<ControlState["queueTargets"]> = [];
	const order: { position: number; id: string }[] = [];
	// Only the last barrier matters to a suffix; keep it even when its row
	// was omitted by the display limit or is owned by an in-progress dispatch.
	let barrier = -1;
	const noteOrder = (item: object, id?: string) => {
		if (!canWrite) return;
		const position = getQueuedMessageOrder(item);
		if (id && position !== undefined) order.push({ position, id });
		else barrier = Math.max(barrier, position ?? Number.POSITIVE_INFINITY);
	};
	const staleUploads = scope.queueUploads.size ? new Set(scope.queueUploads.keys()) : undefined;
	let remaining = QUEUE_EDIT_BUDGET;
	scope.queueTargets.clear();
	const add = (text: string, target?: QueueTarget, editText?: string, attachments?: string[]) => {
		if (result.length >= QUEUE_TARGET_LIMIT) {
			if (result.length === QUEUE_TARGET_LIMIT) {
				result.push("More queued messages omitted.");
				targets.push(null);
			}
			return;
		}
		result.push(maskText(scope, text, 1024) || "[Attachment]");
		if (!target) {
			targets.push(null);
			return;
		}
		const bytes = editText === undefined ? 0 : Buffer.byteLength(editText);
		const editable =
			editText !== undefined &&
			bytes <= remaining &&
			bytes <= QUEUE_EDIT_BYTES &&
			maskText(scope, editText, QUEUE_EDIT_BYTES) === editText;
		const labels = editable ? attachments?.map(label => maskText(scope, label, 128) || "Attachment") : undefined;
		scope.queueTargets.set(target.id, { target, editable, attachments: labels?.length });
		targets.push(editable ? { id: target.id, text: editText, attachments: labels } : { id: target.id });
		if (editable) remaining -= bytes;
		return editable;
	};
	type QueueRow = (typeof queued.steering)[number];
	const addSession = (row: QueueRow, queue: QueuedMessageQueue) => {
		const item = row.pending;
		staleUploads?.delete(row.item);
		let target: QueueTarget | undefined;
		if (canWrite && item && result.length < QUEUE_TARGET_LIMIT && !options.isCompactionDispatching?.(item)) {
			target = scope.queueIdentities.get(item);
			if (target?.queue !== queue) {
				target = { id: crypto.randomUUID(), item: new WeakRef(item), queue };
				scope.queueIdentities.set(item, target);
			}
		}
		const editable = add(row.text, target, row.editText, row.attachments);
		if (row.unclaimed) {
			const upload = item && scope.queueUploads.get(item);
			const images = upload?.images?.length ?? 0;
			const files = upload?.files?.length ?? 0;
			const restorable =
				editable && images === row.recallImages && images + files === (row.attachments?.length ?? 0);
			noteOrder(row.item, restorable ? target?.id : undefined);
		}
	};
	const canWriteCompaction = canWrite && compactionQueueCurrent(mode);
	const addCompaction = (entry: CompactionQueuedMessage) => {
		let target: QueueTarget | undefined;
		let editText: string | undefined;
		let attachments: string[] | undefined;
		let plain = false;
		if (canWriteCompaction && result.length < QUEUE_TARGET_LIMIT && !options.isCompactionDispatching?.(entry)) {
			target = scope.queueIdentities.get(entry);
			if (!target) {
				target = { id: crypto.randomUUID(), queue: "compaction", item: new WeakRef(entry) };
				scope.queueIdentities.set(entry, target);
			}
			const draft = companionQueuedDraft(entry.text, entry.richText);
			if (draft && scope.session.isPlainQueueEdit(draft.text)) {
				editText = draft.text;
				attachments = companionQueuedAttachmentLabels(draft, entry.images?.length ?? 0, true);
				plain =
					!entry.images?.length &&
					!draft.files &&
					!draft.richText?.some(part => typeof part !== "string") &&
					Boolean(draft.text.trim());
			}
		}
		const editable = add(entry.text, target, editText, attachments);
		noteOrder(entry, editable && plain ? target?.id : undefined);
	};
	for (const row of queued.steering) addSession(row, "steering");
	for (const entry of mode.compactionQueuedMessages) if (entry.mode === "steer") addCompaction(entry);
	const followStart = result.length;
	for (const row of queued.followUp) addSession(row, "followUp");
	if (mode.yieldCompaction) {
		add(mode.yieldCompaction.text);
		noteOrder(mode.yieldCompaction);
	}
	for (const entry of mode.compactionQueuedMessages) if (entry.mode === "followUp") addCompaction(entry);
	const held = scope.session.heldQueuedMessages;
	if (held) {
		for (const item of held) {
			staleUploads?.delete(item);
			if (isUserAuthoredQueuedMessage(item)) noteOrder(item);
		}
	}
	if (staleUploads) for (const item of staleUploads) scope.queueUploads.delete(item);
	const dispatching = options.compactionDispatching?.();
	if (dispatching) for (const entry of dispatching) noteOrder(entry);
	let queueOrder: ControlState["queueOrder"];
	if (order.length || barrier >= 0) {
		order.sort((a, b) => a.position - b.position);
		// Every suffix must fit back into one draft. Images, including photos
		// delivered as files to text-only models, have a streaming path.
		let filesLeft = COMPANION_MAX_ATTACHMENTS;
		let bytesLeft = COMPANION_ATTACHMENT_BYTES;
		for (let i = order.length - 1; i >= 0 && order[i].position > barrier; i--) {
			const target = scope.queueTargets.get(order[i].id)?.target;
			const item = target && target.queue !== "compaction" && target.item.deref();
			const files = item && scope.queueUploads.get(item)?.files;
			if (!files) continue;
			for (const file of files) {
				if (parseImageMetadata(Buffer.from(file.data.slice(0, 16), "base64"))) continue;
				filesLeft--;
				bytesLeft -= file.data.length;
			}
			if (filesLeft < 0 || bytesLeft < 0) {
				barrier = order[i].position;
				order.splice(0, i + 1);
				break;
			}
		}
		queueOrder = [];
		for (let i = 0; i < order.length; i++) {
			// Reused identities cannot identify one exact draft, regardless of queue.
			const { position, id } = order[i];
			if (order[i + 1]?.position === position || order[i - 1]?.position === position) {
				barrier = Math.max(barrier, position);
			} else queueOrder.push(id);
		}
		if (barrier >= 0) {
			let safe = 0;
			for (let i = order.length - 1; i >= 0 && order[i].position > barrier; i--) safe++;
			queueOrder.splice(queueOrder.length - safe, 0, null);
		}
	}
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
		queueTargets: scope.queueTargets.size ? targets : undefined,
		queueOrder,
		steering: followStart,
		recall: !mode.focusedAgentId && recall !== undefined && recall < QUEUE_TARGET_LIMIT ? recall : undefined,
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
