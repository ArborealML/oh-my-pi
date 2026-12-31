import { type AgentMessage, type AgentToolResult, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { AssistantMessage, ImageContent, ProviderActivity, ThinkingContent, ToolCall } from "@oh-my-pi/pi-ai";
import { isReasoningPlaceholder } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { isRecord, sanitizeText, stringProperty } from "@oh-my-pi/pi-utils";
import { base64ImageDataFailureReason, parseImageMetadata, SUPPORTED_IMAGE_MIME_TYPES } from "@oh-my-pi/pi-utils/mime";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { bashPreviewStyle, renderBashPreviewStyle } from "../exec/bash-preview-style";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "../session/compaction/labels";
import { compactionMarkerLabel } from "../session/compaction/transcript-label";
import { OWNER_RESULT, type OwnerEvent, type OwnerFrame, type OwnerRequestRuntime } from "../session/owner-requests";
import type { SessionEntry } from "../session/session-entries";
import {
	companionFailureCategory,
	companionFailureText,
	COMPANION_TURN_FAILURE,
	safeCompanionFailureText,
} from "../session/transcript/companion-turn-failure";
import { AUTO_THINKING } from "../thinking/levels";
import type { TodoPhase, TodoStatus } from "../tools/details/todo";
import { truncateHeadBytes, truncateTailBytes } from "../tools/streaming-output";
import type { OverlayProjection } from "../ui/shell/shell";
import type { EventBus } from "../utils/event-bus";
import { commandOutput, type CommandOutput, type CommandOutputReply } from "./command-output";
import { ApprovalPolicyError } from "./approval-policy";
import type { ApprovalReview, ReviewSession } from "./approval-review";
import {
	type ApprovalReceipt,
	journalReceipts,
	parseReview,
	projectReview,
	providerReceipts,
	receipt,
	type ReviewPolicy,
	type ReviewRequest,
} from "./companion-reviews";
import { CompanionAlerts, type CompanionAlertPolicy } from "./companion-alerts";
import type { CompanionChanges } from "./companion-changes";
import {
	type CompanionControls,
	type ControlAction,
	type ControlState,
	matchesQueueSuffix,
	QUEUE_EDIT_BYTES,
	QUEUE_TARGET_LIMIT,
} from "./companion-controls";
import { COMPANION_ATTACHMENT_BYTES, COMPANION_MAX_ATTACHMENTS, type CompanionFile } from "./companion-files";
import { type DialogAction, overlayEvent, overlayRows, type ProjectedDialog } from "./companion-overlay";
import { bindProposals, launchSettingsError, type Proposal, type ProposalCatalog } from "./companion-proposals";
import type { Admission, CompanionReceipts } from "./companion-receipts";
import {
	CompanionTodoHistory,
	MAX_TODO_LINKS,
	type TodoAgentLookup,
	type TodoLinks,
	todoTimeline,
	type TodoTimelineOp,
} from "./companion-todos";
import {
	type CompanionTurnAction,
	CompanionTurnError,
	type CompanionTurns,
	companionTurnPage,
	isCompanionTurnId,
	requireCompanionTurn,
} from "./companion-turns";
import {
	type InputAttachments,
	parseUploadAction,
	QueueUploadPreview,
	sameUploadScope,
	SUBMIT_FILE_NAME_BYTES,
	type UploadAction,
	UploadBatch,
} from "./companion-uploads";

const FRAME_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_TEXT_BYTES = 512 * 1024;
const SNAPSHOT_IMAGE_BYTES = 6 * 1024 * 1024;
const IMAGE_CHUNK_BYTES = 768 * 1024;
const IMAGE_CHUNK_BASE64 = (IMAGE_CHUNK_BYTES / 3) * 4;
const IMAGE_TICKET_PREFIX = "omp-attachment:";
const MESSAGE_BYTES = 8 * 1024;
const MASK_INPUT_CHARS = 128 * 1024;
const STREAM_BYTES = 32 * 1024;
const MAX_REASONING_BLOCKS = 32;
const TODO_BYTES = 64 * 1024;
const TODO_LINK_BYTES = 64 * 1024;
const TODO_LABEL_BYTES = 1024;
const TOOL_ID_BYTES = 256;
const MAX_TODO_ROWS = 256;
const MAX_MESSAGES = 200;
const MAX_COMMANDS = 2_048;
const MAX_MODELS = 1_024;
const MODEL_ID_BYTES = 512;
const AIR_UNAVAILABLE = "AIR cannot run this model with the current configuration.";
// The first slash separates the provider; the model may have namespaced path segments.
const MODEL_ID =
	/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_.-]*\/[\p{L}\p{N}_][\p{L}\p{N}\p{M}_.:+-]*(?:\/[\p{L}\p{N}_][\p{L}\p{N}\p{M}_.:+-]*)*$/u;
export const MAX_COMPANION_DECISION_OPTIONS = 128;
export const MAX_COMPANION_DECISION_OPTION_BYTES = 2048;
export const MAX_COMPANION_DECISION_MEDIA = 12;
const DECISION_INLINE_BYTES = 2 * 1024 * 1024;
const DECISION_PATH_BYTES = 1024;
const DECISION_MEDIA_LABEL_BYTES = 256;
const DECISION_DIAGRAM_BYTES = 16 * 1024;
const DECISION_VISUAL_HINT = "Visuals attached.";
const PNG_DATA_PREFIX = "data:image/png;base64,";
const VISUAL_TEXT_MARKUP_OR_URL = /<\/?[a-z]|<[!?]|:\/\/|\b(?:file|data):|(?:^|[\s("'`])(?:[a-z]:[\\/]|\/)/i;
const FLUSH_MS = 80;
const POLL_MS = 250;
const COMMAND_POLL_MS = 1_000;
const ELLIPSIS = "…";
const TRANSCRIPT_OMITTED = "Earlier live transcript omitted.";
const CHAT_PAGE_BYTES = SNAPSHOT_TEXT_BYTES - TRANSCRIPT_OMITTED.length;
const TERMINAL_DIALOG_NOTICE = "Finish the open dialog in the terminal.";
const MAX_AGENT_CHAT_CACHE = 4;
const LEGACY_ACTIVITY = "external-agent-activity";
const LEGACY_TOOL_LOG = "dev.arboreal.omp-antigravity.tool-log";
const AIR_PROGRESS_EVENT = "air:progress:v1";
const AIR_PHASES: Record<string, true> = {
	Submitting: true,
	Queued: true,
	"Switching model": true,
	"Waiting for AIR": true,
	"Waiting for AIR restart": true,
	Reasoning: true,
	Responding: true,
	"Preparing Tool": true,
};
const AIR_CONTEXT_PHASE = /^Reading Context \((?:(?:[0-9]|[1-9][0-9])\.[0-9]|100\.0)%\)$/;
const AIR_RATE = /^~?(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,3})? tok\/s$/;

interface AirProgress {
	phase?: string;
	prefill?: string;
	decode?: string;
}

function airRate(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 27 || !value.endsWith(" tok/s") || !AIR_RATE.test(value))
		return undefined;
	const rate = Number(value.slice(value.startsWith("~") ? 1 : 0, -6));
	return rate > 0 && rate <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

function airProgress(value: unknown): AirProgress | undefined {
	if (!isRecord(value)) return undefined;
	const label = value.phase;
	const phase =
		typeof label === "string" &&
		label.length <= 32 &&
		(Object.hasOwn(AIR_PHASES, label) || (label.endsWith(")") && AIR_CONTEXT_PHASE.test(label)))
			? label
			: undefined;
	const prefill = airRate(value.prefill);
	const decode = airRate(value.decode);
	if (phase || prefill || decode) return { phase, prefill, decode };
}

interface HandoffMetadata {
	action: string;
	requests: { id: string; title?: string; kind?: string; status?: string; waiting?: boolean }[];
}

const OWNER_TOOL_ACTION: Record<string, string> = {
	assign_to_owner: "create",
	request_owner_decision: "create",
	request_owner_input: "create",
	request_owner_review: "create",
	request_owner_terminal: "create",
	list_owner_requests: "list",
	update_owner_request: "update",
};

interface ToolMetadata {
	approval?: ApprovalReceipt;
	id: string;
	name: string;
	failed?: boolean;
	target?: string;
	intent?: string;
	todoOp?: TodoTimelineOp;
	started?: string;
	handoff?: HandoffMetadata;
}

interface Message {
	role: string;
	text: string;
	/** Recorded assistant message time, in milliseconds since the Unix epoch. */
	timestamp?: number;
	tool?: ToolMetadata;
}

type TranscriptMessage = Message & { reasoningText?: string };
type TranscriptImageBlock = { type: string; data?: unknown; mimeType?: unknown };
type TranscriptRow = TranscriptMessage | { image: TranscriptImageBlock };

interface ReasoningBlock {
	id: string;
	text: string;
	summary: boolean;
	active: boolean;
}

interface Todo {
	name: string;
	tasks: { content: string; status: TodoStatus; links?: TodoLinks }[];
}

interface Decision {
	review?: ApprovalReview;
	launch?: boolean;
	proposal?: Proposal;
	id: string;
	wait?: string;
	input?: { value: string; multiline: boolean };
	title: string;
	options: string[];
	media?: DecisionMedia[];
}

interface DecisionMedia {
	kind: "image" | "mermaid" | "unavailable";
	label: string;
	source: string;
}

export type CompanionDialogMedia =
	| DecisionMedia
	| {
			kind: "svg";
			label: string;
			/** Only the terminal's generated PNG; undefined while it is being drawn. */
			raster?: Uint8Array;
			/** Check the original markup for secrets before sending the raster, without serializing it. */
			allows: (check: (markup: string) => boolean) => boolean;
	  };

interface Context {
	tokens: number;
	window: number;
}

interface SessionView {
	id: string;
	sessionFile?: string;
	journalHead?: object;
	journalPending?: boolean;
	cloneCheckpoint?: boolean;
	title: string;
	project: string;
	managed?: boolean;
	busy: boolean;
	terminalOnly: boolean;
	transitioning: boolean;
	transcriptEpoch: number;
	navigation: number;
	contextUsageRevision?: number;
	contextWindow?: number;
	messages: readonly AgentMessage[];
	partial: AgentMessage | null;
}

interface CompanionHost {
	reviews?: ReviewPolicy;
	installation?(executable: string): void;
	owner?(): OwnerRequestRuntime | undefined;
	ownerChanged?(): void;
	receipts?: CompanionReceipts;
	journalRevision?(): Promise<string | undefined>;
	checkpoint?(): Promise<string | undefined>;
	activity?(): string | undefined;
	airProgressEvents?: Pick<EventBus, "on">;
	history?(): readonly AgentMessage[];
	context?(): Context | undefined;
	compactedAt?(): number | undefined;
	imageRoot?(): string;
	changes?(mask: (text: string) => string, path?: string, record?: string): Promise<CompanionChanges | undefined>;
	controls?: CompanionControls;
	overlay?(): OverlayProjection | undefined;
	managedDialog?():
		| { owner: object; focus: object | null; projection?: OverlayProjection; cancel(): boolean }
		| undefined;
	restart?(): void;
	turns?: CompanionTurns;
	complete?(text: string, signal: AbortSignal): Promise<string[]>;
	sleep?(verify: () => void, receipt: (journalRevision: string) => boolean): Promise<void>;
	view(): SessionView;
	todos?(): readonly TodoPhase[];
	commands(): Iterable<string>;
	submit(text: string, sessionId: string, images?: ImageContent[], files?: readonly CompanionFile[]): Promise<void>;
	shutdown?(receipt: () => boolean): void;
	mask(text: string): string;
	maskOutput?(text: string, streaming?: boolean): string;
}

type AttachedControl = Extract<ControlAction, { op: "steerAttached" | "followUpAttached" }>;
type WireAttachedControl = {
	[Op in AttachedControl["op"]]: { op: Op; text: string; images?: unknown; files?: unknown };
}[AttachedControl["op"]];

type Action = { id: string; request: string; command?: string } & (
	| { type: "receipt"; command: string }
	| { type: "history"; branch: string; before: Cursor }
	| { type: "checkpoint"; revision: string; branch: string }
	| { type: "sleep"; revision: string; branch: string }
	| { type: "explorer"; branch: string; project: string; path?: string; record?: string }
	| { type: "agentchat"; target?: string; query?: AgentChatQuery }
	| { type: "turns"; revision: string; before?: string }
	| { type: "turnControl"; revision: string; action?: CompanionTurnAction }
	| { type: "submit"; text: string; revision: string; images?: unknown; files?: unknown }
	| { type: "review"; decision: string; action: ReviewRequest }
	| { type: "answer"; decision: string; choice: number | null; text?: string }
	| { type: "launch"; decision: string; choice: number; text: string; settings?: unknown }
	| { type: "installation"; executable: string; launch: boolean; handoffs: boolean }
	| OwnerFrame
	| { type: "launched"; session?: string; error?: string }
	| {
			type: "control";
			revision: string;
			streamPreview?: true;
			queuePreview?: string;
			action:
				| Exclude<ControlAction, AttachedControl>
				| WireAttachedControl
				| DialogAction
				| { op: "notify"; policy: CompanionAlertPolicy }
				| { op: "reply"; target: string; text: string }
				| { op: "shutdown" };
	  }
	| { type: "complete"; revision: string; text: string }
	| { type: "models"; revision: string; catalog?: true }
	| ImageChunkAction
);

type ImageChunkAction = { type: "imagechunk"; branch: string; ticket: string; offset: number };

export interface CompanionDialog {
	review?: ReviewSession;
	launch?: boolean;
	proposal?: Proposal;
	onLaunch?(session?: string, error?: string): void;
	title: string;
	context?: string;
	options: readonly string[];
	answer: (choice: number | null, text?: string) => void;
	surface?: boolean;
	humanWait?: boolean;
	input?: Decision["input"];
	media?: readonly CompanionDialogMedia[];
}

/** Reject an answer before delivering it, leaving an unchanged question available for retry. */
export class CompanionAnswerRejected extends Error {}

interface Dialog {
	sessionId: string;
	navigation: number;
	cancel?: () => void;
	interactiveSurface?: boolean;
	remote?: {
		decision: Decision;
		answer: CompanionDialog["answer"];
		review?: ReviewSession;
		discussion?: AbortController;
		claimed: boolean;
		onLaunch?: CompanionDialog["onLaunch"];
	};
	wait?: string;
}

// Source message count and number of rows already consumed from its tail.
// One assistant message can span a page boundary between content blocks.
type Cursor = [number, number];

export interface AgentChatQuery {
	version: string;
	before?: Cursor;
}

/** Child-owned display state, independent of transcript and stream versions. */
export interface AgentChatDetails {
	model?: string;
	effort?: string;
	activity?: string;
	context?: { tokens: number; window: number };
	todos?: readonly TodoPhase[];
	/** Host-only journal, including todo edits that have no transcript row. */
	todoBranch?: readonly SessionEntry[];
}

type WireAgentChatDetails = Omit<AgentChatDetails, "todoBranch" | "todos"> & {
	todos?: Todo[];
	providerRows?: TranscriptMessage[];
};

export interface AgentChatPage extends AgentChatQuery {
	messages?: TranscriptMessage[];
	stream?: string;
	details?: WireAgentChatDetails;
}

export interface AgentChatTranscript {
	details?: AgentChatDetails;
	messages: readonly AgentMessage[];
	partial: AgentMessage | null;
	running?: boolean;
	agentMaskKey?: object;
	parentMaskKey?: object;
	todoAgentIdentity?: TodoAgentLookup;
	mask(text: string, streaming?: boolean): string;
}

export interface RemoteAgentChatTranscript {
	todoAgentIdentity?: TodoAgentLookup;
	parentMaskKey?: object;
	mask(text: string, streaming?: boolean): string;
	remote(query: AgentChatQuery): Promise<AgentChatPage>;
}

interface History {
	before: Cursor;
	positions: Cursor[];
}

interface ActiveOverlay {
	sessionId: string;
	branch: string;
	source?: OverlayProjection;
	owner?: object;
	focus?: object | null;
	cancel?: () => boolean;
	dialog: ProjectedDialog;
	redacted: Set<number>;
}

interface JournalProof {
	id: string;
	file: string;
	head?: object;
	title: string;
	revision: string;
	stamp?: string;
}

interface CommandPreview {
	id: string;
	command: string;
	output: string;
	styledOutput?: string;
}

type CommandExecutionEvent = Extract<
	AgentSessionEvent,
	{ type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end" }
>;

interface SentView {
	activity?: string;
	airProgress?: AirProgress;
	commandPreview?: CommandPreview;
	branch: string;
	journalRevision?: string;
	cloneCheckpoint?: true;
	sleepCapable?: true;
	starting?: true;
	history: History;
	controls?: ControlState;
	policy?: CompanionAlertPolicy;
	revision: string;
	id: string;
	title: string;
	project: string;
	managed: boolean;
	busy: boolean;
	messages: TranscriptMessage[];
	todos?: Todo[];
	commands: string[];
	turns?: boolean;
	decision?: Decision;
	dialog?: ProjectedDialog;
	notice?: string;
	compactionNotice?: string;
	context?: Context;
	contextUsageRevision?: number;
	compactedAt?: number;
	stream: string;
	reasoning?: ReasoningBlock[];
	providerRows?: TranscriptMessage[];
}

export interface CompanionOptions {
	port: number;
	token: string;
	alertDir?: string;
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
	return { port: number, token, alertDir: Bun.env.OMP_COMPANION_ALERT_DIR };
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
	#agentMessages = 0;
	#sleepPending = false;
	#sleepAccepted = false;
	#goalRequest?: { controller: AbortController; sessionId: string; branch: string };
	#turnLeaf: string | null | undefined;
	#controls?: ControlState;
	#airRequest?: { id: string; scope: string; progress?: AirProgress };
	#commandPreviews?: { scope: string; calls: Map<string, CommandPreview> };
	#unsubscribeAirProgress?: () => void;
	#queuePreview?: { sessionId: string; revision: string; targets: readonly string[] };
	readonly #uploads = new Map<string, UploadBatch>();
	#finishingUploads = 0;
	readonly #uploadPreviews = new Map<string, QueueUploadPreview>();
	#inputRun?: object;
	#output?: {
		id: string;
		branch: string;
		value: Omit<CommandOutput, "replyTo">;
		masked?: CommandOutput;
		reply?: CommandOutputReply;
		claimed?: boolean;
	};
	#policy?: CompanionAlertPolicy;
	#starting = false;
	#incarnation = crypto.randomUUID();
	#generation = 0;
	readonly #alerts: CompanionAlerts;
	#dialogs = new Set<Dialog>();
	#overlay: ActiveOverlay | undefined;
	#notice: { sessionId: string; text: string; key?: string; compactionNotice?: string } | undefined;
	#last: SentView | undefined;
	#journal?: JournalProof;
	#transcriptDirty = true;
	#contextDirty = true;
	#commandRefresh = 0;
	#epoch = -1;
	#sourceMessages: readonly AgentMessage[] | undefined;
	#sourceBusy = false;
	#sourceTail: AgentMessage | undefined;
	#sourceLength = 0;
	#partialSequence = 0;
	#partial: AgentMessage | null = null;
	#eventPartial: AgentMessage | null = null;
	#retiredPartial: AgentMessage | null = null;
	#streamScope?: string;
	#streamDirty = true;
	#reasoningDirty = true;
	#activeReasoning?: number;
	#activeText?: number | null;
	#transcript = new TranscriptProjection(
		text => this.#masked(text),
		false,
		false,
		(assignment, call) => this.#ownerRuntime?.waitingOn(assignment, call) ?? false,
		text => this.#maskedCommandText(text),
	);
	#transcriptImages?: TranscriptImages;
	#providerPlan?: readonly unknown[];
	#todoHistory?: CompanionTodoHistory;
	#todoJournalTail?: SessionEntry;
	#checkpointSocket?: WebSocket;
	#readingChanges = false;
	#proposals?: { id: string; project: string; release(): void };
	#launch?: { request: string; id: string; finish: NonNullable<CompanionDialog["onLaunch"]> };
	#launchAvailable = false;
	#ownerApproved?: { id: string; project: string };
	#ownerRuntime?: OwnerRequestRuntime;
	#ownerLink?: { branch: string; managed: boolean };
	#ownerBlocked?: boolean;
	#agentChats = new Map<string, CompanionAgentChat>();

	constructor(
		private readonly options: CompanionOptions,
		private readonly host: CompanionHost,
	) {
		this.#alerts = new CompanionAlerts(message => this.notice(message), options.alertDir);
	}

	start(starting = false): void {
		this.#starting = starting;
		this.#unsubscribeAirProgress ??= this.host.airProgressEvents?.on(AIR_PROGRESS_EVENT, event =>
			this.#onAirProgress(event),
		);
		this.#connect();
	}

	#onAirProgress(event: unknown): void {
		if (!isRecord(event) || typeof event.request !== "string" || !event.request || event.request.length > 64) return;
		const view = this.host.view();
		if (view.transitioning || event.sessionId !== view.id) return;
		const scope = this.#scope(view);
		if (event.kind === "start") {
			this.#airRequest = { id: event.request, scope, progress: airProgress(event.progress) };
		} else {
			const request = this.#airRequest;
			if (request?.id !== event.request || request.scope !== scope) return;
			if (event.kind === "clear") this.#airRequest = undefined;
			else if (event.kind === "update") {
				const progress = airProgress(event.progress);
				if (Bun.deepEquals(progress, request.progress)) return;
				request.progress = progress;
			} else return;
		}
		this.changed();
	}

	ready(): void {
		this.#starting = false;
		this.#generation++;
		this.#ownerRuntime?.maybeResume();
		this.commandsChanged();
	}

	#revision(view: SessionView): string {
		return `${this.#incarnation}:${this.#generation}:${view.navigation}:${view.transcriptEpoch}`;
	}

	#branch(view: SessionView): string {
		return `${this.#incarnation}:${view.navigation}:${view.transcriptEpoch}`;
	}

	canUpgrade(): boolean {
		// A running submit awaits the whole turn, including the safe tool boundary.
		return (
			!this.#closed &&
			!this.#starting &&
			!this.#dialogs.size &&
			!this.#launch &&
			!this.#controlling &&
			!this.#goalRequest &&
			!this.#readingChanges &&
			(!this.#submitting || this.host.view().busy)
		);
	}

	#lostInstallation(): void {
		this.#launchAvailable = false;
		this.#ownerApproved = undefined;
		this.#disconnectOwner();
		const pending = this.#launch;
		this.#launch = undefined;
		pending?.finish();
	}

	#disconnectOwner(): void {
		const runtime = this.#ownerRuntime;
		if (!runtime) return;
		this.#ownerRuntime = undefined;
		this.#ownerLink = undefined;
		this.#ownerBlocked = undefined;
		runtime.disconnect();
		this.host.ownerChanged?.();
	}

	#syncOwner(socket: WebSocket, view: SessionView): void {
		const { id, project } = view;
		const branch = this.#branch(view);
		const runtime =
			!view.transitioning &&
			this.#ownerApproved?.id === id &&
			this.#ownerApproved.project === project &&
			this.#last?.id === id &&
			this.#last.branch === branch
				? this.host.owner?.()
				: undefined;
		if (runtime !== this.#ownerRuntime) this.#disconnectOwner();
		if (!runtime) return;
		const managed = view.managed === true;
		if (this.#ownerLink?.branch !== branch || this.#ownerLink.managed !== managed) {
			const attached = this.#ownerRuntime === runtime;
			this.#ownerRuntime = runtime;
			this.#ownerLink = { branch, managed };
			runtime.connect({
				id,
				branch,
				managed,
				send: (request, run, action) => {
					const current = this.host.view();
					return (
						this.#ownerRuntime === runtime &&
						current.id === id &&
						current.project === project &&
						!current.transitioning &&
						this.#branch(current) === branch &&
						this.#send(socket, { type: "owner", id, branch, request, run, action })
					);
				},
			});
			if (!attached) this.host.ownerChanged?.();
		}
		const blocked = runtime.blocked;
		if (this.#ownerBlocked && !blocked) runtime.maybeResume();
		this.#ownerBlocked = blocked;
	}

	close(): void {
		this.#closed = true;
		this.#unsubscribeAirProgress?.();
		this.#unsubscribeAirProgress = undefined;
		this.#airRequest = undefined;
		this.#commandPreviews = undefined;
		this.#lostInstallation();
		this.#proposals?.release();
		this.#proposals = undefined;
		this.#goalRequest?.controller.abort();
		this.host.controls?.dispose();
		this.host.receipts?.close();
		this.#agentChats.clear();
		clearTimeout(this.#retryTimer);
		clearTimeout(this.#dialTimer);
		clearTimeout(this.#flushTimer);
		clearInterval(this.#pollTimer);
		const socket = this.#socket;
		this.#socket = undefined;
		this.#queuePreview = undefined;
		this.#clearTransfers();
		socket?.close(1000);
	}

	beginRun(): void {
		this.#generation++;
		this.#commandPreviews = undefined;
		this.#alerts.begin(this.host.view().id);
	}

	onSessionEvent(event: AgentSessionEvent): void {
		if (event.type === "agent_start" || event.type === "agent_end") {
			this.#generation++;
			this.#alerts.onEvent(this.host.view().id, event);
		}
		switch (event.type) {
			case "message_update": {
				this.#eventPartial = event.message;
				const update = event.assistantMessageEvent;
				switch (update.type) {
					case "start":
						this.#startPartial();
						break;
					case "thinking_start":
					case "thinking_delta":
						this.#activeReasoning = update.contentIndex;
						this.#reasoningDirty = true;
						break;
					case "thinking_end":
						if (this.#activeReasoning === update.contentIndex) this.#activeReasoning = undefined;
						// The provider can correct both the text and its provenance at block end.
						this.#reasoningDirty = true;
						break;
					case "text_start":
						this.#activeText = update.contentIndex;
						this.#reasoningDirty = true;
						this.#streamDirty = true;
						this.#endActiveReasoning();
						break;
					case "text_end":
						if (this.#activeText === update.contentIndex || this.#activeText === undefined)
							this.#activeText = null;
						this.#reasoningDirty = true;
						this.#streamDirty = true;
						this.#endActiveReasoning();
						break;
					case "provider_activity":
						this.#reasoningDirty = true;
						this.#streamDirty = true;
						break;
					case "toolcall_start":
					case "toolcall_end":
					case "image_end":
						this.#reasoningDirty = true;
						this.#streamDirty = true;
						this.#endActiveReasoning();
						break;
					case "text_delta":
						this.#activeText = update.contentIndex;
						this.#streamDirty = true;
						this.#endActiveReasoning();
						break;
					case "toolcall_delta":
						if (this.#activeReasoning === undefined) return;
						this.#endActiveReasoning();
						break;
					default:
						return;
				}
				break;
			}
			case "tool_execution_update":
				this.#observeCommandExecution(event);
				if (
					event.toolName === "wait" &&
					isRecord(event.partialResult?.details) &&
					isRecord(event.partialResult.details.waitingOwner)
				)
					this.#transcriptDirty = true;
				break;
			case "tool_execution_start":
			case "tool_execution_end":
				this.#observeCommandExecution(event);
				this.#endActiveReasoning();
				break;
			case "message_start":
				this.#streamDirty = true;
				if (event.message.role === "assistant") {
					this.#eventPartial = event.message;
					this.#startPartial();
				}
				break;
			case "message_end":
				this.#transcriptDirty = true;
				this.#streamDirty = true;
				if (event.message.role === "assistant") this.#retirePartial();
				break;
			case "agent_end":
			case "agent_pause":
			case "manual_compaction_end":
			case "auto_compaction_end":
				this.#airRequest = undefined;
				this.#commandPreviews = undefined;
				this.#transcriptDirty = true;
				this.#retirePartial();
				break;
			case "model_changed":
				this.#generation++;
				this.#contextDirty = true;
				break;
			case "agent_start":
				this.#contextDirty = true;
				break;
			case "manual_compaction_start":
			case "auto_compaction_start":
				this.#airRequest = undefined;
				break;
			case "queue_update":
			case "todo_auto_clear":
				break;
			default:
				return;
		}
		this.changed();
	}

	#scope(view: SessionView): string {
		// Session IDs and branch revisions can advance independently.
		return `${view.id}:${this.#branch(view)}`;
	}

	#commandsInFlight(view: SessionView): Map<string, CommandPreview> | undefined {
		const previews = this.#commandPreviews;
		if (!previews) return undefined;
		if (view.transitioning || previews.scope !== this.#scope(view)) {
			this.#commandPreviews = undefined;
			return undefined;
		}
		return previews.calls;
	}

	#observeCommandExecution(event: CommandExecutionEvent): void {
		if (
			event.toolName !== "bash" ||
			this.#closed ||
			(!this.#commandPreviews && event.type !== "tool_execution_start")
		)
			return;
		const view = this.host.view();
		const calls = this.#commandsInFlight(view);
		if (event.type === "tool_execution_start") {
			if (view.transitioning || !isRecord(event.args) || typeof event.args.command !== "string") return;
			const mask = (text: string) => this.#maskedCommandText(text);
			const id = projectedToolId(event.toolCallId, mask);
			if (!id) return;
			const command = boundedText(event.args.command, MESSAGE_BYTES, mask);
			if (!command.trim()) return;
			const active = (this.#commandPreviews ??= { scope: this.#scope(view), calls: new Map() });
			active.calls.set(id, { id, command, output: "" });
			return;
		}
		if (!calls) return;
		if (event.type === "tool_execution_end") {
			calls.delete(event.toolCallId);
			if (!calls.size) this.#commandPreviews = undefined;
			return;
		}
		const preview = calls.get(event.toolCallId);
		if (!preview) return;
		const content: AgentToolResult["content"] | undefined = event.partialResult?.content;
		// Bash updates already contain the whole current view, not chunks. Ignore details-only updates.
		if (!content?.some(part => part.type === "text")) return;
		const text = this.#transcript.chatText(content, raw => this.#maskedCommandText(raw, true));
		const output = truncateTailBytes(text, STREAM_BYTES).text;
		const details = event.partialResult?.details;
		const style = isRecord(details) ? bashPreviewStyle(details) : undefined;
		const styledOutput = style && renderBashPreviewStyle(style, text, output, raw => this.#maskedCommandText(raw));
		if (output !== preview.output || styledOutput !== preview.styledOutput) {
			calls.set(preview.id, {
				id: preview.id,
				command: preview.command,
				output,
				...(styledOutput === undefined ? {} : { styledOutput }),
			});
		}
	}

	#startPartial(): void {
		// A provider retry can reuse content indexes within the same session revision.
		this.#partialSequence++;
		this.#streamScope = this.#scope(this.host.view());
		this.#activeReasoning = undefined;
		this.#activeText = undefined;
		this.#reasoningDirty = true;
		this.#streamDirty = true;
	}

	#endActiveReasoning(): void {
		if (this.#activeReasoning === undefined) return;
		this.#activeReasoning = undefined;
		this.#reasoningDirty = true;
	}

	#retirePartial(partial = this.#eventPartial ?? this.#partial): void {
		this.#retiredPartial = partial ?? this.#retiredPartial;
		this.#eventPartial = null;
		this.#activeReasoning = undefined;
		this.#activeText = undefined;
		this.#reasoningDirty = true;
		this.#streamDirty = true;
	}

	changed(): void {
		if (this.#socket?.readyState !== WebSocket.OPEN || this.#flushTimer) return;
		this.#flushTimer = setTimeout(() => {
			this.#flushTimer = undefined;
			this.#flush();
		}, FLUSH_MS).unref();
	}

	approvalRecorded(): void {
		// The journal changed, but the assistant message itself did not.
		this.#transcriptDirty = true;
		this.changed();
	}

	commandsChanged(): void {
		this.#commandRefresh = 0;
		this.#contextDirty = true;
		this.changed();
	}

	notice(text: string | undefined, key?: string, compaction = false): void {
		if (text === undefined && this.#notice?.key !== key) return;
		this.#notice =
			text === undefined
				? undefined
				: {
						sessionId: this.host.view().id,
						text: this.#text(text),
						key,
						compactionNotice: compaction ? crypto.randomUUID() : undefined,
					};
		this.changed();
	}

	/** The release is called by the same settlement that hides the terminal dialog. */
	presentDialog(
		remote?: CompanionDialog,
		cancel?: () => void,
	): (() => void) & { update(remote?: CompanionDialog): void } {
		const path = remote?.proposal?.settings.path;
		if (path && this.#masked(path) !== path) {
			throw new Error("Companion cannot display this folder path. Remove private or unsupported text.");
		}
		const view = this.host.view();
		const dialog: Dialog = { sessionId: view.id, navigation: view.navigation, cancel };
		this.#dialogs.add(dialog);
		const clearWait = () => {
			if (dialog.wait) this.#alerts.resolve(dialog.wait);
			dialog.wait = undefined;
		};
		const release = () => {
			if (!this.#dialogs.delete(dialog)) return;
			dialog.remote?.discussion?.abort();
			clearWait();
			this.#generation++;
			this.changed();
		};
		const update = (presentation?: CompanionDialog) => {
			if (!this.#dialogs.has(dialog)) return;
			const previous = dialog.remote;
			previous?.discussion?.abort();
			dialog.remote = undefined;
			const human = presentation && (presentation.humanWait ?? !presentation.surface);
			dialog.interactiveSurface = false;
			if (
				presentation &&
				presentation.options.length &&
				presentation.options.length <= MAX_COMPANION_DECISION_OPTIONS
			) {
				const visualHint = presentation.media?.length ? DECISION_VISUAL_HINT : "";
				const heading = this.#decisionText(
					presentation.title,
					STREAM_BYTES - (visualHint ? visualHint.length + 2 : 0),
				);
				const options = presentation.options.map(option =>
					this.#decisionText(option, MAX_COMPANION_DECISION_OPTION_BYTES),
				);
				const input = presentation.input;
				const safe =
					!input ||
					(Buffer.byteLength(input.value) <= 65536 &&
						this.#masked(input.value) === input.value &&
						(!this.#goalRequest || (this.host.maskOutput?.(input.value) ?? input.value) === input.value));
				// Keep a goal editor answerable if a terminal edit added content we cannot share.
				const remoteInput = input && !safe && this.#goalRequest ? { ...input, value: "" } : input;
				if (
					heading &&
					(safe || (!!this.#goalRequest && !presentation.launch)) &&
					options.every(option => option !== undefined)
				) {
					// Only upgrade a custom view already eligible for Companion's
					// six-key surface. Explicit human waits stay typed decisions.
					if (presentation.surface && !human && view.managed && this.host.managedDialog && this.host.restart) {
						dialog.interactiveSurface = true;
						this.changed();
						return;
					}
					const context = presentation.context
						? this.#text(presentation.context, STREAM_BYTES - Buffer.byteLength(heading) - visualHint.length - 4)
						: "";
					const title = [heading, context, visualHint].filter(Boolean).join("\n\n");
					const media = presentation.media?.length ? this.#decisionMedia(presentation.media) : undefined;
					// A late raster changes display data only. Keep the open answer and the app's unsent draft.
					if (
						previous?.decision.media &&
						media &&
						human === !!dialog.wait &&
						!previous.claimed &&
						previous.answer === presentation.answer &&
						previous.decision.title === title &&
						Bun.deepEquals(previous.decision.options, options) &&
						Bun.deepEquals(previous.decision.input, remoteInput) &&
						Bun.deepEquals(previous.decision.proposal, presentation.proposal)
					) {
						dialog.remote = previous;
						if (Bun.deepEquals(previous.decision.media, media)) return;
						previous.decision = { ...previous.decision, media };
						this.changed();
						return;
					}
					const review = presentation.review;
					if (
						review &&
						(input ||
							presentation.launch ||
							options[0] !== "Deny" ||
							!(options.length === 1 || (options.length === 2 && options[1] === "Allow once")))
					) {
						throw new Error("Unexpected approval choices.");
					}
					const id = crypto.randomUUID();
					if (human && !dialog.wait) {
						dialog.wait = id;
						this.#alerts.present(dialog.sessionId, id);
					}
					dialog.remote = {
						review,
						decision: {
							id,
							review: review && projectReview(review.snapshot, text => this.#maskedCommandText(text)),
							title,
							options,
							input: remoteInput,
							media,
							launch: presentation.launch,
							proposal: presentation.proposal,
							wait: human && dialog.wait !== id ? dialog.wait : undefined,
						},
						answer: presentation.answer,
						onLaunch: presentation.onLaunch,
						claimed: false,
					};
				}
			}
			if (!human || !dialog.remote) clearWait();
			this.#generation++;
			this.changed();
		};
		update(remote);
		if (remote?.launch && !dialog.remote) {
			release();
			throw new Error("Companion cannot display this starting prompt. Remove private or unsupported content.");
		}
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
			if (this.#last?.journalRevision) this.#generation++;
			this.#last = undefined;
			this.#journal = undefined;
			this.#overlay = undefined;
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
			this.#queuePreview = undefined;
			this.#clearTransfers();
			this.#goalRequest?.controller.abort();
			this.#lostInstallation();
			this.#scheduleReconnect();
		};
	}

	#scheduleReconnect(): void {
		if (this.#closed) return;
		const ms = Math.min(15_000, 250 * 2 ** Math.min(this.#attempt++, 6));
		this.#retryTimer = setTimeout(() => this.#connect(), ms * (0.8 + Math.random() * 0.2)).unref();
	}

	#send(socket: WebSocket | undefined, frame: object): boolean {
		if (!socket || this.#socket !== socket || socket.readyState !== WebSocket.OPEN) return false;
		try {
			const payload = JSON.stringify(frame);
			const bytes = Buffer.byteLength(payload);
			if (bytes > FRAME_BYTES) {
				socket.close(1009, "Companion frame exceeds the 16 MiB limit");
				return false;
			}
			// Count the next frame as well as the queued frames on a stalled connection.
			if (socket.bufferedAmount + bytes > FRAME_BYTES) {
				socket.close(1008, "Companion link is not reading frames");
				return false;
			}
			socket.send(payload);
			return true;
		} catch {
			socket.close();
			return false;
		}
	}

	#activeDialog(id: string): Dialog | undefined {
		if (this.#dialogs.size !== 1) return undefined;
		for (const dialog of this.#dialogs)
			if (dialog.sessionId === id && dialog.navigation === this.host.view().navigation) return dialog;
		return undefined;
	}

	#observeOverlay(view: SessionView): ActiveOverlay | undefined {
		const previous = this.#overlay;
		this.#overlay = undefined;
		if (!this.#controls || view.transitioning || (!view.terminalOnly && !this.#dialogs.size)) return undefined;
		const explicit = this.#activeDialog(view.id);
		if (explicit?.remote) return undefined;
		const native = !this.#starting && !this.#dialogs.size ? this.host.overlay?.() : undefined;
		// A typed question that failed masking can only be cancelled, never reinterpreted as a terminal.
		const dismiss = view.managed && this.host.restart ? explicit?.cancel : undefined;
		const managed =
			!native && !dismiss && view.managed && this.host.restart ? this.host.managedDialog?.() : undefined;
		const owner = dismiss ? explicit : managed?.owner;
		const focus = managed?.focus;
		let source = native ?? (!this.#dialogs.size || explicit?.interactiveSurface ? managed?.projection : undefined);
		let output = source && overlayRows(source, text => this.#masked(text));
		if (owner && (!output || output.redacted.size)) {
			source = undefined;
			output = { lines: ["This dialog cannot be shown safely."], redacted: new Set<number>() };
		}
		if (!output) return undefined;
		const fallback = owner ? (source ? "interactive" : "recovery") : undefined;
		const branch = this.#branch(view);
		return (this.#overlay =
			previous &&
			previous.source === source &&
			previous.owner === owner &&
			previous.focus === focus &&
			previous.sessionId === view.id &&
			previous.branch === branch &&
			Bun.deepEquals(previous.dialog.lines, output.lines) &&
			Bun.deepEquals(previous.redacted, output.redacted)
				? previous
				: {
						sessionId: view.id,
						branch,
						source,
						owner,
						focus,
						cancel: dismiss
							? () => {
									dismiss();
									return true;
								}
							: managed?.cancel,
						dialog: { id: crypto.randomUUID(), cols: source?.columns ?? 36, lines: output.lines, fallback },
						redacted: output.redacted,
					});
	}

	#dispatchInput(socket: WebSocket, view: SessionView, dispatch: () => Promise<void>): Promise<void> {
		const branch = this.#branch(view);
		const { id } = view;
		const current = () => {
			if (this.#closed) return undefined;
			const session = this.host.view();
			if (!session.transitioning && session.id === id && this.#branch(session) === branch) return session;
		};
		return commandOutput.run(
			{
				verify: () => {
					const session = current();
					if (!session || socket !== this.#socket || socket.readyState !== WebSocket.OPEN)
						throw new Error("The session changed. Review it before trying again.");
					if (this.#dialogs.size || session.terminalOnly) throw new Error(TERMINAL_DIALOG_NOTICE);
				},
				publish: (value, reply) => {
					if (!current()) return;
					this.#output = { id, branch, value, reply };
					this.changed();
				},
			},
			dispatch,
		);
	}

	#observeControls(view: SessionView): ControlState | undefined {
		const current = this.host.controls?.snapshot();
		let next: ControlState | undefined = current && {
			...current,
			uploadChunks: true,
			reviews: this.host.reviews ? true : undefined,
		};
		const inputRun = (next?.immediate || next?.runningAttachments) && this.host.controls?.inputRun?.();
		if (inputRun !== this.#inputRun) {
			this.#inputRun = inputRun;
			this.#generation++;
		}
		if (next?.model !== undefined && !this.#safeModelId(next.model)) next = { ...next, model: undefined };
		const output = this.#output;
		if (output && (output.id !== view.id || output.branch !== this.#branch(view))) this.#output = undefined;
		else if (next && output) {
			const replyTo =
				!output.claimed && !view.terminalOnly && !this.#dialogs.size && output.reply?.isCurrent()
					? output.value.id
					: undefined;
			output.masked ??= {
				id: output.value.id,
				title: this.#text(output.value.title, 1024),
				text: this.#text(output.value.text, STREAM_BYTES),
				status: this.#text(output.value.status, 64),
				replyTo,
			};
			if (output.masked.replyTo !== replyTo) output.masked = { ...output.masked, replyTo };
			next = { ...next, output: output.masked };
		}
		// Cache target identity and editability, not the full queued draft. The next state
		// frame gets its text from a new snapshot of what is still pending.
		let cached = next;
		if (next?.queueTargets) {
			let withheld: Set<string> | undefined;
			const queueTargets = next.queueTargets.map(target => {
				if (target?.text !== undefined && this.#masked(target.text) !== target.text) {
					(withheld ??= new Set()).add(target.id);
					return { id: target.id };
				}
				return target?.attachments
					? { ...target, attachments: target.attachments.map(label => this.#text(label, 128) || "Attachment") }
					: target;
			});
			next = {
				...next,
				queueTargets,
				queueOrder: withheld
					? next.queueOrder?.map(id => (id !== null && withheld?.has(id) ? null : id))
					: next.queueOrder,
			};
			cached = {
				...next,
				queueTargets: next.queueTargets?.map(target =>
					target?.text === undefined ? target : { ...target, text: "" },
				),
			};
		}
		const policy = this.#alerts.enabled ? this.#alerts.policy(view.id) : undefined;
		if (!Bun.deepEquals(cached, this.#controls) || !Bun.deepEquals(policy, this.#policy)) {
			// Streaming inspection text is display-only. A changing agent transcript
			// must not invalidate every click, but a different generation must.
			if (
				next?.running !== this.#controls?.running ||
				next?.ownerWaiting !== this.#controls?.ownerWaiting ||
				next?.runningModel !== this.#controls?.runningModel ||
				next?.model !== this.#controls?.model ||
				!Bun.deepEquals(next?.effort, this.#controls?.effort) ||
				next?.images !== this.#controls?.images ||
				next?.files !== this.#controls?.files ||
				next?.runningAttachments !== this.#controls?.runningAttachments ||
				next?.immediate !== this.#controls?.immediate ||
				next?.recall !== this.#controls?.recall ||
				next?.steering !== this.#controls?.steering ||
				!Bun.deepEquals(next?.queue, this.#controls?.queue) ||
				!Bun.deepEquals(cached?.queueTargets, this.#controls?.queueTargets) ||
				!Bun.deepEquals(next?.queueOrder, this.#controls?.queueOrder) ||
				!Bun.deepEquals(next?.agents, this.#controls?.agents) ||
				!Bun.deepEquals(policy, this.#policy)
			)
				this.#generation++;
			this.#controls = cached;
			this.#policy = policy;
		}
		return next;
	}

	#verifyModelSelection(view: SessionView): void {
		if (this.#dialogs.size || view.terminalOnly) throw new Error(TERMINAL_DIALOG_NOTICE);
		// A submit can stay pending for the whole run. Only the running host can
		// distinguish that from an input that hasn't started yet.
		if ((this.#submitting || view.busy) && !(this.#controls?.running && this.#controls.runningModel))
			throw new Error("The session is busy.");
	}

	#hasPendingManagedWork(controls: ControlState | undefined): boolean {
		return (
			this.#controlling ||
			this.#agentMessages > 0 ||
			!!this.#goalRequest ||
			!!controls?.running ||
			!!controls?.queue.length ||
			!!controls?.agents.some(agent => agent.status === "running")
		);
	}

	async #control(
		socket: WebSocket,
		command: Extract<Action, { type: "control" | "complete" | "models" }>,
		view: SessionView,
		admission?: Admission,
		attachments?: InputAttachments,
	): Promise<boolean> {
		const controls = this.host.controls;
		if (
			!controls ||
			(this.#starting && !(view.managed && command.type === "control" && command.action.op === "dialog"))
		)
			throw new Error("Session controls are not ready.");
		const observed = this.#observeControls(view);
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
			return current;
		};
		if (command.revision !== this.#revision(view))
			throw new Error("The session changed. Review it before trying again.");
		if (command.type === "models") {
			this.#verifyModelSelection(verify());
			if (this.#controlling) throw new Error("Another control action is pending.");
			if (!controls.models) throw new Error("Model selection is not available for this session.");
			const items: string[] = [];
			const windows: number[] = [];
			const airResident: string[] | undefined = command.catalog ? [] : undefined;
			let airUnavailable: Record<string, string> | undefined;
			let count = 0;
			for (const { id: item, window, resident, unavailable: reason } of controls.models(command.catalog)) {
				if (!this.#safeModelId(item)) continue;
				if (reason !== undefined) {
					// Older clients must not interpret a disabled entry as an invitation to load.
					if (!command.catalog || !item.startsWith("air/")) continue;
					airUnavailable ??= {};
					airUnavailable[item] = this.#decisionText(reason, 1024) ?? AIR_UNAVAILABLE;
				} else {
					items.push(item);
					windows.push(Number.isSafeInteger(window) && window > 0 ? window : 0);
					if (resident) airResident?.push(item);
				}
				if (++count === MAX_MODELS) break;
			}
			this.#send(socket, {
				type: "completions",
				id: view.id,
				request: command.request,
				items,
				windows,
				airResident,
				airUnavailable,
			});
			return true;
		}
		if (command.type === "complete") {
			if (
				!this.host.complete ||
				(view.busy && !(this.#controls?.running && this.#controls.runningCompletion)) ||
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
			const current = verify();
			if (current.terminalOnly || this.#dialogs.size || command.revision !== this.#revision(current)) {
				throw new Error("Command suggestions are no longer current.");
			}
			const items = values.filter(v => this.#decisionText(v, 4096) === v).slice(0, 64);
			this.#send(socket, { type: "completions", id: view.id, request: command.request, items });
			return true;
		}
		if (command.action.op === "dialog") {
			const published = this.#last?.dialog;
			if (published?.id !== command.action.target)
				throw new Error("The dialog changed. Review it before trying again.");
			const overlay = this.#observeOverlay(view);
			if (!overlay || overlay.dialog !== published)
				throw new Error("The dialog changed. Review it before trying again.");
			if (published.fallback && verify().managed) {
				if (command.action.key === "restart" && this.host.restart) {
					this.host.restart();
					this.#overlay = undefined;
					this.#generation++;
					this.#send(socket, { type: "result", request: command.request, id: view.id });
					return true;
				}
				if (command.action.key === "escape") {
					if (!overlay.cancel?.())
						throw new Error("The dialog did not accept Escape. You can restart this session.");
					return false;
				}
			}
			const event = overlayEvent(command.action, published);
			if (!event || !overlay.source) throw new Error("That dialog input is not available.");
			if (command.action.key === "click" && overlay.redacted.has(command.action.y))
				throw new Error("That dialog input is not available.");
			verify();
			if (!overlay.source.dispatch(event)) throw new Error("The dialog changed. Review it before trying again.");
			return false;
		}
		const raw = command.action;
		const attached = raw.op === "steerAttached" || raw.op === "followUpAttached";
		const action = attached ? { op: raw.op, text: raw.text, ...attachments } : raw;
		if (action.op === "goal") {
			if (this.#dialogs.size || view.terminalOnly) throw new Error(TERMINAL_DIALOG_NOTICE);
			if (this.#controlling || this.#submitting || this.#goalRequest)
				throw new Error("Another control action is pending.");
			if (
				this.#last?.id !== view.id ||
				this.#last.branch !== this.#branch(view) ||
				this.#last.controls?.goal?.target !== action.target
			) {
				throw new Error("The goal changed. Review it before trying again.");
			}
			const controller = new AbortController();
			// An editor or confirmation can outlive a turn. Do not hold the shared control lock.
			this.#goalRequest = { controller, sessionId: view.id, branch: this.#branch(view) };
			this.changed();
			try {
				await controls.execute(action, verify, controller.signal);
			} finally {
				this.#goalRequest = undefined;
			}
			return false;
		}
		if (action.op === "shutdown") {
			const current = verify();
			if (!current.managed || !this.#last?.managed || !this.host.shutdown)
				throw new Error("This session was not started by Companion.");
			if (this.#dialogs.size || current.terminalOnly) throw new Error(TERMINAL_DIALOG_NOTICE);
			if (current.busy || this.#submitting || this.#hasPendingManagedWork(this.#controls))
				throw new Error("The session is busy.");
			this.host.shutdown(() => {
				if (!this.#send(socket, { type: "result", request: command.request, id: view.id })) return false;
				this.#generation++;
				this.changed();
				return true;
			});
			return true;
		}
		const immediate = action.op === "immediate";
		const input = immediate || attached || action.op === "steer" || action.op === "followUp";
		const queueRange = action.op === "recallQueued" || action.op === "previewQueued";
		const queueAction =
			action.op === "cancelQueued" || action.op === "editQueued" || action.op === "editQueuedAttached";
		if ((input || queueAction || queueRange || action.op === "reply") && (this.#dialogs.size || view.terminalOnly))
			throw new Error(TERMINAL_DIALOG_NOTICE);
		if (
			this.#controlling ||
			((queueAction || queueRange || immediate || attached) && this.#submitting) ||
			(immediate && this.#goalRequest)
		)
			throw new Error("Another control action is pending.");
		if (immediate && (!this.#controls?.immediate || !this.#controls.running))
			throw new Error("Send Immediate requires an active run.");
		if (attached) {
			if (
				!this.#last?.controls?.runningAttachments ||
				!this.#controls?.runningAttachments ||
				!this.#controls.running
			)
				throw new Error("Running attachments require an active run that accepts attachments.");
			this.#verifyAttachments(attachments);
			if (!attachments?.images && !attachments?.files) throw new Error("Add an attachment first.");
		}
		// Stop is not an answer to the goal dialog. Cancel it without taking a choice, then stop the run.
		if (action.op === "interrupt" && this.#controls?.running) this.#goalRequest?.controller.abort();
		if (queueRange) {
			const published = this.#last;
			if (
				published?.id !== view.id ||
				published.revision !== command.revision ||
				!matchesQueueSuffix(published.controls?.queueOrder, action.targets) ||
				!matchesQueueSuffix(observed?.queueOrder, action.targets)
			)
				throw new Error("The queued range changed or cannot be restored in Companion.");
			const selected = new Set(action.targets);
			let attachmentCount = 0;
			for (const target of observed?.queueTargets ?? []) {
				if (target && selected.has(target.id)) attachmentCount += target.attachments?.length ?? 0;
			}
			if (action.op === "previewQueued") {
				const preview = await controls.execute(action, verify);
				const current = verify();
				this.#observeControls(current);
				if (command.revision !== this.#revision(current) || this.#dialogs.size || current.terminalOnly)
					throw new Error("The queued range changed or cannot be restored in Companion.");
				if (!preview || preview.images.length + preview.files.length !== attachmentCount)
					throw new Error("The queued attachments are no longer available.");
				const request = command.request;
				const images = preview.images;
				const files = preview.files.map(({ name, data }) => ({
					name: this.#text(name, SUBMIT_FILE_NAME_BYTES) || "file",
					data,
				}));
				let bytes = 0;
				for (const image of images) bytes += image.data.length;
				for (const file of files) bytes += file.data.length;
				const streamed = bytes > COMPANION_ATTACHMENT_BYTES || files.length > COMPANION_MAX_ATTACHMENTS;
				if (streamed && !command.streamPreview)
					throw new Error("Update Arbalest Companion to recover large queued attachments.");
				const sessionId = view.id;
				const revision = command.revision;
				const targets = action.targets;
				const inline = streamed
					? undefined
					: {
							type: "queuepreview",
							id: sessionId,
							request,
							images: images.map(({ mimeType, data }) => ({ mimeType, data })),
							files,
						};
				if (command.streamPreview) {
					const transfer = new QueueUploadPreview(
						{ id: sessionId, revision, branch: this.#branch(current) },
						targets,
						streamed ? images : [],
						streamed ? files : [],
						() => this.#discardTransfer(request),
					);
					const sent = this.#send(
						socket,
						inline ?? {
							type: "queuepreviewstream",
							id: sessionId,
							request,
							attachments: transfer.offers,
						},
					);
					if (!sent) {
						transfer.discard();
						throw new Error("The queued attachment list could not be sent. Nothing was recalled.");
					}
					this.#uploadPreviews.set(request, transfer);
				} else {
					if (!inline || !this.#send(socket, inline))
						throw new Error("The queued attachments could not be sent. Nothing was recalled.");
					if (attachmentCount) this.#queuePreview = { sessionId, revision, targets };
				}
				return true;
			}
			if (command.queuePreview !== undefined) {
				const preview = this.#uploadPreviews.get(command.queuePreview);
				if (
					!preview?.complete ||
					!sameUploadScope(preview.scope, {
						id: view.id,
						revision: command.revision,
						branch: this.#branch(view),
					}) ||
					!Bun.deepEquals(preview.targets, action.targets)
				)
					throw new Error("Recover the queued attachments before recalling this range.");
				this.#discardTransfer(command.queuePreview);
			} else if (attachmentCount) {
				const preview = this.#queuePreview;
				if (
					preview?.sessionId !== view.id ||
					preview.revision !== command.revision ||
					!Bun.deepEquals(preview.targets, action.targets)
				)
					throw new Error("Recover the queued attachments before recalling this range.");
				this.#queuePreview = undefined;
			}
		} else if (queueAction) {
			const target = this.#last?.controls?.queueTargets?.find(item => item?.id === action.target);
			const attachmentCount = target?.attachments?.length ?? 0;
			if (
				!target ||
				(action.op !== "cancelQueued" && target.text === undefined) ||
				(action.op === "editQueuedAttached" && action.remove.some(index => index >= attachmentCount))
			) {
				throw new Error("That queued message is no longer available for this action.");
			}
		}
		if (action.op === "effort") {
			this.#verifyModelSelection(verify());
			if (!action.target || !this.#controls?.effort?.levels.includes(action.target))
				throw new Error("That effort level is not available for this session.");
		}
		if (action.op === "model") {
			this.#verifyModelSelection(verify());
			if (!controls.models || !action.target || !this.#safeModelId(action.target)) {
				throw new Error("That model is not available for this session.");
			}
		}
		// An agent message can await the entire turn. Stop must remain available.
		const exclusive = action.op !== "message" && action.op !== "inspect";
		this.#controlling = exclusive;
		if (action.op === "message") this.#agentMessages++;
		const generation = ++this.#generation;
		this.changed();
		try {
			if (action.op === "notify") this.#alerts.configure(view.id, action.policy);
			else if (action.op === "reply") {
				const output = this.#output;
				const reply = output?.reply;
				if (!output || output.claimed || output.value.id !== action.target || !reply?.isCurrent())
					throw new Error("This side answer is no longer available for replies.");
				const text = action.text.trim();
				if (!text) throw new Error("Enter a follow-up question first.");
				verify();
				admission?.admit();
				output.claimed = true;
				this.#notice = undefined;
				try {
					await this.#dispatchInput(socket, view, () => reply.run(text));
				} catch (error) {
					// A refused start may be retried if its answer is still current.
					output.claimed = false;
					throw error;
				}
			} else if (input) {
				admission?.admit();
				this.#notice = undefined;
				await this.#dispatchInput(socket, view, async () => {
					await controls.execute(action, () => {
						const current = verify();
						if ((immediate || attached) && (this.#dialogs.size || current.terminalOnly))
							throw new Error(TERMINAL_DIALOG_NOTICE);
					});
				});
			} else if (action.op === "model") {
				await controls.execute(action, () => {
					const current = verify();
					this.#verifyModelSelection(current);
					this.#observeControls(current);
					if (generation !== this.#generation) {
						throw new Error("The session changed. Review it before trying again.");
					}
				});
			} else {
				admission?.admit();
				await controls.execute(action, verify);
			}
		} finally {
			if (exclusive) this.#controlling = false;
			if (action.op === "message") this.#agentMessages--;
		}
		return false;
	}

	#observeTurns(view: SessionView): boolean {
		const leaf =
			!this.#starting &&
			!this.#dialogs.size &&
			!view.busy &&
			!view.terminalOnly &&
			!view.transitioning &&
			!this.#controls?.queue.length
				? this.host.turns?.leaf()
				: undefined;
		if (leaf !== this.#turnLeaf) {
			this.#turnLeaf = leaf;
			this.#generation++;
		}
		// A control's temporary lock must not stale its own generation-bound verification.
		return leaf !== undefined && !this.#submitting && !this.#controlling;
	}

	async #receiveTurn(
		socket: WebSocket,
		command: Extract<Action, { type: "turns" | "turnControl" }>,
		view: SessionView,
		admission?: Admission,
	): Promise<boolean> {
		const turns = this.host.turns;
		const verifyLink = () => {
			const current = this.host.view();
			if (socket !== this.#socket || socket.readyState !== WebSocket.OPEN)
				throw new CompanionTurnError("The Companion link changed.");
			if (this.#dialogs.size || current.terminalOnly) throw new CompanionTurnError(TERMINAL_DIALOG_NOTICE);
		};
		verifyLink();
		if (!turns) throw new CompanionTurnError("Message actions are unavailable for this session.");
		this.#observeControls(view);
		if (!this.#observeTurns(view))
			throw new CompanionTurnError("Message actions require an idle main session with no queued input.");
		if (command.revision !== this.#revision(view))
			throw new CompanionTurnError("The session changed. Open the message list again.");
		const safe = (text: string) => this.#masked(text);
		const entries = turns.entries();
		if (command.type === "turns") {
			const page = companionTurnPage(entries, command.before, safe);
			this.#send(socket, { type: "turns", id: view.id, request: command.request, ...page });
			return true;
		}
		if (!command.action) throw new CompanionTurnError("The message action is missing a valid target or prompt.");
		const target = requireCompanionTurn(entries, command.action, safe);
		admission?.admit();
		this.#controlling = true;
		this.#generation++;
		this.changed();
		let forked: string | undefined;
		try {
			forked = await turns.execute(command.action, target, verifyLink);
		} finally {
			this.#controlling = false;
		}
		if (command.action.op !== "forkTurn") return false;
		verifyLink();
		const current = this.host.view();
		if (!forked || current.transitioning || current.id !== forked || forked === command.id)
			throw new CompanionTurnError("The terminal switched before the fork could be opened.");
		// The hub must know this live session before the client attempts to select it.
		this.#flush();
		this.#send(socket, { type: "forked", id: command.id, request: command.request, session: forked });
		return true;
	}

	#canCheckpoint(view: SessionView): boolean {
		return (
			view.busy &&
			!!view.cloneCheckpoint &&
			!!view.sessionFile &&
			!view.transitioning &&
			!view.journalPending &&
			!this.#starting &&
			!!this.host.checkpoint
		);
	}

	async #receiveCheckpoint(
		socket: WebSocket,
		{ id, request, revision, branch, command }: Extract<Action, { type: "checkpoint" }>,
		view: SessionView,
	): Promise<void> {
		const { sessionFile, project } = view;
		const attached = (state: SessionView) =>
			socket === this.#socket &&
			socket.readyState === WebSocket.OPEN &&
			!state.transitioning &&
			state.id === id &&
			state.sessionFile === sessionFile &&
			state.project === project &&
			this.#branch(state) === branch;

		let journalRevision: string | undefined;
		if (
			command === undefined &&
			this.#checkpointSocket !== socket &&
			this.#last?.cloneCheckpoint === true &&
			this.#last.id === id &&
			this.#last.revision === revision &&
			this.#last.branch === branch &&
			this.#revision(view) === revision &&
			this.#canCheckpoint(view) &&
			attached(view)
		) {
			this.#checkpointSocket = socket;
			try {
				// Pin before yielding. Ordinary journal appends and run completion
				// do not change the requested prefix or its source branch.
				const stamp = await this.host.checkpoint?.();
				if (stamp && attached(this.host.view())) journalRevision = stamp;
			} catch {
				// Persistence or verification failed. Leave the live turn alone.
			} finally {
				if (this.#checkpointSocket === socket) this.#checkpointSocket = undefined;
			}
		}
		this.#send(socket, { type: "checkpoint", id, request, journalRevision });
	}

	async #receiveSleep(
		socket: WebSocket,
		{ id, request, revision, branch, command }: Extract<Action, { type: "sleep" }>,
		view: SessionView,
	): Promise<void> {
		const sleep = this.host.sleep;
		const published = this.#last;
		const { sessionFile, project, journalHead, title } = view;
		const changed = "The session changed before it could be suspended.";
		const verify = () => {
			const current = this.host.view();
			if (
				socket !== this.#socket ||
				socket.readyState !== WebSocket.OPEN ||
				current.transitioning ||
				current.id !== id ||
				current.sessionFile !== sessionFile ||
				current.project !== project ||
				current.journalHead !== journalHead ||
				current.title !== title ||
				this.#branch(current) !== branch
			)
				throw new Error(changed);
			const controls = this.#observeControls(current);
			this.#observeTurns(current);
			if (this.#last?.revision !== revision || this.#revision(current) !== revision) throw new Error(changed);
			if (!current.managed) throw new Error("Only sessions started by Companion can be suspended.");
			if (
				current.busy ||
				current.terminalOnly ||
				current.journalPending ||
				current.partial ||
				!this.canUpgrade() ||
				this.#hasPendingManagedWork(controls) ||
				this.#uploads.size ||
				this.#finishingUploads ||
				this.#checkpointSocket ||
				this.#ownerRuntime?.hasPendingWork
			)
				throw new Error("The session is not idle.");
		};

		try {
			if (command !== undefined || !sleep || !published?.sleepCapable)
				throw new Error("This session does not support idle suspension.");
			if (this.#sleepPending) throw new Error("Idle suspension is already pending.");
			if (published.id !== id || published.branch !== branch || published.revision !== revision)
				throw new Error(changed);
			if (!sessionFile || !published.journalRevision) throw new Error("The session is not saved for suspension.");
			if (published.busy) throw new Error("The session is not idle.");
			verify();
			this.#sleepPending = true;
			try {
				await sleep(verify, journalRevision => {
					verify();
					if (published.journalRevision !== journalRevision) throw new Error(changed);
					if (!this.#send(socket, { type: "result", id, request }) || socket.readyState !== WebSocket.OPEN)
						return false;
					// No further bridge work may enter after the host commits to closing.
					this.#sleepAccepted = true;
					return true;
				});
			} finally {
				this.#sleepPending = false;
			}
		} catch (cause) {
			if (!this.#sleepAccepted) {
				const error = this.#text(cause instanceof Error ? cause.message : "The session could not be suspended.");
				this.#send(socket, { type: "result", id, request, error });
			}
		}
	}

	#imagesFor(view: SessionView, source: readonly AgentMessage[]): TranscriptImages {
		const scope = this.#scope(view);
		if (this.#transcriptImages?.scope !== scope) this.#transcriptImages = new TranscriptImages(scope);
		this.#transcriptImages.source = source;
		return this.#transcriptImages;
	}

	#receiveImageChunk(
		socket: WebSocket,
		view: SessionView,
		{ id, branch, ticket, offset }: Action & ImageChunkAction,
	): void {
		const images = this.#transcriptImages;
		const chunk =
			!view.transitioning &&
			view.id === id &&
			this.#last?.id === id &&
			this.#last.branch === branch &&
			this.#branch(view) === branch &&
			images?.scope === this.#scope(view)
				? images.chunk(ticket, offset)
				: undefined;
		this.#send(socket, { type: "imagechunk", ticket, offset, size: 0, mime: "", data: "", ...chunk });
	}

	#discardTransfer(request: string): void {
		const upload = this.#uploads.get(request);
		if (upload) {
			this.#uploads.delete(request);
			void upload.discard();
		}
		const preview = this.#uploadPreviews.get(request);
		if (preview) {
			this.#uploadPreviews.delete(request);
			preview.discard();
		}
	}

	#clearTransfers(): void {
		for (const request of this.#uploads.keys()) this.#discardTransfer(request);
		for (const request of this.#uploadPreviews.keys()) this.#discardTransfer(request);
	}

	async #receiveUpload(socket: WebSocket, action: UploadAction, view: SessionView): Promise<void> {
		const { id, request } = action;
		if (action.type === "uploadcancel") {
			this.#discardTransfer(request);
			return;
		}
		const scope = { id: view.id, revision: this.#revision(view), branch: this.#branch(view) };
		const changed = "The chat changed. Review the draft before trying again.";
		try {
			if (view.id !== id || view.transitioning || view.terminalOnly || this.#dialogs.size) throw new Error(changed);
			if (action.type === "queuepreviewnext") {
				const preview = this.#uploadPreviews.get(request);
				if (!preview || !sameUploadScope(scope, preview.scope)) throw new Error(changed);
				const { index, offset } = action;
				const data = preview.chunk(index, offset);
				if (!this.#send(socket, { type: "queuepreviewchunk", request, index, offset, data }))
					this.#discardTransfer(request);
				return;
			}
			let batch = this.#uploads.get(request);
			if (action.type === "uploadstart") {
				const { revision, branch, index, attachment } = action;
				const controls = this.#observeControls(view);
				scope.revision = this.#revision(view);
				if (
					!sameUploadScope(scope, { id, revision, branch }) ||
					!controls ||
					(attachment.kind === "image" ? !controls.images : !controls.files)
				)
					throw new Error(changed);
				if (!batch && index === 0) {
					batch = new UploadBatch(scope, () => this.#discardTransfer(request));
					this.#uploads.set(request, batch);
				}
				if (!batch || !sameUploadScope(scope, batch.scope)) throw new Error(changed);
				batch.start(index, attachment);
				if (!this.#send(socket, { type: "uploadack", request, index, offset: 0 })) this.#discardTransfer(request);
			} else if (action.type === "uploadchunk") {
				if (!batch || !sameUploadScope(scope, batch.scope)) throw new Error(changed);
				const { index, offset, data } = action;
				const next = await batch.chunk(index, offset, data);
				if (
					this.#uploads.get(request) === batch &&
					!this.#send(socket, { type: "uploadack", request, index, offset: next })
				)
					this.#discardTransfer(request);
			} else {
				if (!batch || !sameUploadScope(scope, batch.scope) || action.revision !== scope.revision)
					throw new Error(changed);
				this.#uploads.delete(request);
				this.#finishingUploads++;
				let attachments: InputAttachments;
				try {
					attachments = await batch.take(this.options.token);
				} finally {
					this.#finishingUploads--;
				}
				const current = this.host.view();
				if (
					socket !== this.#socket ||
					current.transitioning ||
					!sameUploadScope(scope, {
						id: current.id,
						revision: this.#revision(current),
						branch: this.#branch(current),
					})
				)
					throw new Error(changed);
				const { text, revision, mode, command } = action;
				const normal: Action =
					mode === "submit"
						? { type: "submit", id, request, revision, text, command }
						: {
								type: "control",
								id,
								request,
								revision,
								command,
								action: { op: mode === "steer" ? "steerAttached" : "followUpAttached", text },
							};
				await this.#receive(socket, normal, attachments);
			}
		} catch (cause) {
			this.#discardTransfer(request);
			// Disk errors may include an operating-system path; never return it to a reader.
			const error =
				cause instanceof Error && !("code" in cause)
					? this.#text(cause.message)
					: "The terminal could not stage the attachment.";
			if (action.type === "uploadsubmit") this.#send(socket, { type: "result", id, request, error });
			else if (action.type === "queuepreviewnext")
				this.#send(socket, {
					type: "queuepreviewchunk",
					request,
					index: action.index,
					offset: action.offset,
					data: "",
					error,
				});
			else
				this.#send(socket, {
					type: "uploadack",
					request,
					index: action.index,
					offset: action.type === "uploadstart" ? 0 : action.offset,
					error,
				});
		}
	}

	async #receiveReview(socket: WebSocket, frame: Extract<Action, { type: "review" }>): Promise<void> {
		const { id, request, decision, action } = frame;
		const policy = this.host.reviews;
		const mask = (text: string) => this.#maskedCommandText(text);
		let error: string | undefined;
		try {
			if (!policy || frame.command !== undefined || socket !== this.#socket)
				throw new ApprovalPolicyError("Approval review is unavailable in this chat.");
			const edit = action.op === "settings" ? action.edit : action.op === "save" ? action : undefined;
			if (edit && "text" in edit && mask(edit.text) !== edit.text)
				throw new ApprovalPolicyError("Remove private values from the instruction.");
			if (action.op === "settings") {
				if (decision) throw new ApprovalPolicyError("Open Approvals in Settings.");
				if (
					edit?.op === "configure" &&
					edit.model &&
					(!this.#safeModelId(edit.model) || edit.model.startsWith("agy/"))
				)
					throw new ApprovalPolicyError("Select a reviewer outside Antigravity.");
				const settings = policy(action.revision, action.edit);
				this.#send(socket, {
					type: "reviewsettings",
					id,
					request,
					settings: {
						...settings,
						model: mask(settings.model),
						rules: settings.rules.map(rule => ({ ...rule, text: mask(rule.text) })),
					},
				});
				return;
			}
			const remote = this.#activeDialog(id)?.remote;
			if (
				!remote?.review ||
				remote.claimed ||
				remote.discussion ||
				remote.decision.id !== decision ||
				!remote.decision.review
			)
				throw new ApprovalPolicyError("This review is busy or no longer open.");
			if (action.op === "retry" && !remote.decision.review.timedOut)
				throw new ApprovalPolicyError("This review has already changed.");
			const question = action.op === "ask" ? action.text.trim() : "";
			if (action.op === "ask" && (!question || question.length > 2000 || mask(question) !== question))
				throw new ApprovalPolicyError("Enter a question up to 2,000 characters without private values.");
			if (action.op === "save") {
				if (
					remote.decision.review.revision !== action.revision ||
					!remote.decision.review.scopes.includes(action.scope)
				)
					throw new ApprovalPolicyError("The approval scope changed. Ask for a fresh assessment.");
				policy(action.revision, { op: "add", scope: action.scope, text: action.text });
			}
			const discussion = new AbortController();
			remote.discussion = discussion;
			let review = remote.decision.review;
			remote.decision = { ...remote.decision, review: { ...review, busy: true } };
			this.#flush();
			try {
				const next = await remote.review.discuss(question, discussion.signal);
				if (discussion.signal.aborted || this.#activeDialog(id)?.remote !== remote)
					throw new ApprovalPolicyError("This approval is no longer open.");
				review = projectReview(next, mask);
			} finally {
				remote.discussion = undefined;
				remote.decision = { ...remote.decision, review };
				this.#flush();
			}
		} catch (cause) {
			error =
				cause instanceof ApprovalPolicyError
					? cause.message
					: "Could not complete the review. Check Approvals before retrying.";
		}
		this.#send(socket, { type: "result", id, request, error });
	}

	async #receive(socket: WebSocket, action: Action | UploadAction, staged?: InputAttachments): Promise<void> {
		if (this.#sleepAccepted) return;
		let error: string | undefined;
		let retryable: true | undefined;
		const view = this.host.view();
		const { id, request, command } = action;
		if (
			action.type === "uploadstart" ||
			action.type === "uploadchunk" ||
			action.type === "uploadcancel" ||
			action.type === "uploadsubmit" ||
			action.type === "queuepreviewnext"
		)
			return this.#receiveUpload(socket, action, view);
		if (action.type === "checkpoint") return this.#receiveCheckpoint(socket, action, view);
		if (action.type === "sleep") return this.#receiveSleep(socket, action, view);
		if (action.type === "imagechunk") return this.#receiveImageChunk(socket, view, action);
		const receipts = this.host.receipts;
		if (action.type === "owner_ready" || action.type === "owner_result") {
			if (id === view.id && !view.transitioning && this.#last?.branch === this.#branch(view)) {
				this.#ownerRuntime?.receive(action);
			}
			return;
		}
		if (action.type === "installation") {
			if (id !== view.id || view.transitioning) return;
			this.#launchAvailable = action.launch;
			this.#ownerApproved = action.handoffs ? { id, project: view.project } : undefined;
			this.#syncOwner(socket, view);
			if (!this.#proposals) {
				this.#proposals = {
					id,
					project: view.project,
					release: bindProposals(id, {
						available: () => {
							const current = this.host.view();
							return (
								this.#launchAvailable &&
								!this.#starting &&
								!this.#dialogs.size &&
								!this.#launch &&
								!current.terminalOnly &&
								!current.transitioning &&
								current.id === id &&
								current.project === view.project
							);
						},
						catalog: () => this.#proposalCatalog(),
						present: dialog => this.presentDialog(dialog),
					}),
				};
			}
			this.host.installation?.(action.executable);
			return;
		}
		if (action.type === "launched") {
			const pending = this.#launch;
			if (pending && pending.id === id && pending.request === request) {
				this.#launch = undefined;
				pending.finish(action.session, action.error);
			}
			return;
		}
		if (action.type === "explorer") {
			const current = () => {
				const state = this.host.view();
				return (
					!state.transitioning &&
					state.id === id &&
					state.project === action.project &&
					this.#branch(state) === action.branch &&
					socket === this.#socket
				);
			};
			const unavailable = { kind: "error", message: "Edit history is unavailable." };
			if (command !== undefined || this.#readingChanges || !this.host.changes || !current()) {
				this.#send(socket, { type: "explorer", request, reply: unavailable });
				return;
			}
			this.#readingChanges = true;
			try {
				const changes = await this.host.changes(text => this.#masked(text), action.path, action.record);
				const reply = changes && current() ? { kind: "changes", ...changes } : unavailable;
				this.#send(socket, { type: "explorer", request, reply });
			} catch {
				this.#send(socket, { type: "explorer", request, reply: unavailable });
			} finally {
				this.#readingChanges = false;
			}
			return;
		}
		if (id !== view.id || view.transitioning) {
			error = id !== view.id ? "The terminal switched to another session." : "The terminal is switching sessions.";
			this.#send(socket, { type: "result", id, request, error });
			return;
		}
		if (action.type === "review") return this.#receiveReview(socket, action);
		if (action.type === "receipt") {
			const status = receipts?.lookup(action.command, view) ?? "unknown";
			this.#send(socket, { type: "receipt", id, request, command, status });
			return;
		}

		let admission: Admission | undefined;
		let attachments = staged;
		try {
			if (!staged && action.type === "submit" && (action.images !== undefined || action.files !== undefined)) {
				this.#observeControls(view);
				attachments = parseSubmitAttachments(action.images, action.files, this.options.token);
			} else if (
				!staged &&
				action.type === "control" &&
				(action.action.op === "steerAttached" || action.action.op === "followUpAttached")
			) {
				attachments = parseSubmitAttachments(action.action.images, action.action.files, this.options.token);
			}
			// Recover an existing result before checking the *current* busy state,
			// dialog or revision. Only a new admission may enter a handler.
			if (command !== undefined) {
				const input =
					action.type === "submit"
						? { op: "submit" as const, text: action.text }
						: action.type === "control" || action.type === "turnControl"
							? action.action
							: undefined;
				if (!receipts || !input || !("text" in input) || typeof input.text !== "string")
					throw new Error("This action cannot use a command ID.");
				const prepared = receipts.prepare(command, view, {
					op: input.op,
					text: input.text,
					target: "target" in input ? input.target : undefined,
					remove: input.op === "editQueuedAttached" ? input.remove : undefined,
					...attachments,
				});
				if (typeof prepared === "string") {
					if (prepared === "failed") error = "OMP reported an error for this command. It was not repeated.";
					else if (prepared !== "settled")
						error = "OMP already received this command. Its outcome is not confirmed.";
					this.#send(socket, { type: "result", id, request, error });
					return;
				}
				admission = prepared;
			}
		} catch (cause) {
			error = this.#text(cause instanceof Error ? cause.message : String(cause));
			this.#send(socket, { type: "result", id, request, error });
			return;
		}
		if (action.type === "history") {
			if (action.branch !== this.#branch(view)) error = "The session history changed.";
			else {
				const source = this.host.history?.() ?? view.messages;
				if (action.before[0] > source.length) error = "The session history changed.";
				else {
					const page = this.#transcript.snapshot(
						source,
						action.before,
						this.#sourceBusy,
						this.#imagesFor(view, source),
					);
					this.#send(socket, {
						type: "history",
						id: view.id,
						request: action.request,
						branch: action.branch,
						...page,
					});
					return;
				}
			}
		} else if (action.type === "agentchat") {
			try {
				await this.#receiveAgentChat(socket, action, view);
				return;
			} catch (cause) {
				error = this.#text(cause instanceof Error ? cause.message : "The agent transcript could not be read.");
			}
		} else if (action.type === "turns" || action.type === "turnControl") {
			try {
				if (await this.#receiveTurn(socket, action, view, admission)) return;
			} catch (cause) {
				error = cause instanceof CompanionTurnError ? cause.message : "The message action could not be completed.";
			}
			this.#flush();
		} else if (action.type === "control" || action.type === "complete" || action.type === "models") {
			try {
				if (await this.#control(socket, action, view, admission, attachments)) return;
			} catch (cause) {
				error = this.#text(cause instanceof Error ? cause.message : String(cause));
			}
			this.#flush();
		} else if (action.type === "answer" || action.type === "launch") {
			const dialog = this.#activeDialog(view.id);
			const remote = dialog?.remote;
			if (!dialog || !remote || remote.claimed || remote.decision.id !== action.decision) {
				error = "This decision is no longer open.";
			} else if (remote.review && (remote.discussion || action.choice === null)) {
				error = "Wait for the review, then choose an explicit answer.";
			} else {
				const { input, options } = remote.decision;
				const approval = !!remote.decision.launch && action.choice === options.length - 1;
				const settingsError =
					action.type === "launch" && approval
						? this.#launchSettingsError(remote.decision.proposal, action.settings)
						: undefined;
				if (settingsError) {
					error = settingsError;
				} else if (
					approval !== (action.type === "launch") ||
					(approval &&
						(!this.#launchAvailable ||
							this.#launch ||
							!remote.onLaunch ||
							!action.text?.trim() ||
							/^[!?/>]/u.test(action.text.trimStart()) ||
							this.#masked(action.text) !== action.text))
				) {
					error = "Use an updated Companion client and a plain starting prompt without private values.";
				} else if (action.choice !== null && (action.choice < 0 || action.choice >= options.length)) {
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
						if (approval && remote.onLaunch) this.#launch = { id, request, finish: remote.onLaunch };
					} catch (cause) {
						rejected = cause instanceof CompanionAnswerRejected;
						error = this.#text(cause instanceof Error ? cause.message : String(cause));
					} finally {
						// Do not replace any newer question the callback published.
						if (dialog.remote === remote) {
							if (rejected) remote.claimed = false;
							else dialog.remote = undefined;
						}
						// The hub must see the approval retire before it can act on the receipt.
						if (approval && !error) this.#flush();
						else this.changed();
					}
				}
				// An exception after claiming a decision is not permission to retry.
				if (action.type === "launch" && error && dialog.remote === remote && !remote.claimed) {
					retryable = true;
				}
			}
		} else if (this.#dialogs.size || view.terminalOnly) {
			error = TERMINAL_DIALOG_NOTICE;
		} else if (this.#starting || this.#submitting || this.#controlling || view.busy) {
			error = "The session is busy.";
		} else if (action.revision !== this.#revision(view)) {
			error = "The session changed. Review it before sending again.";
			this.changed();
		} else {
			try {
				const { images, files } = attachments ?? {};
				this.#verifyAttachments(attachments);
				const text = action.text.trim();
				if (files && text.startsWith("/")) throw new Error("Send files with a prompt, not a command.");
				if (!text && !images && !files) {
					throw new Error(
						this.#controls?.files
							? "Enter a prompt or add an attachment."
							: this.#controls?.images
								? "Enter a prompt or attach an image."
								: "Enter a prompt or a slash command.",
					);
				}
				admission?.admit();
				this.#submitting = true;
				this.#generation++;
				this.#notice = undefined;
				this.changed();
				try {
					await this.#dispatchInput(socket, view, () => this.host.submit(action.text, action.id, images, files));
				} finally {
					this.#submitting = false;
					this.#flush();
				}
			} catch (cause) {
				error = this.#text(cause instanceof Error ? cause.message : String(cause));
			}
		}
		if (admission?.settle(error !== undefined) === "unknown")
			error =
				"OMP received this command but could not save the outcome. Check the conversation before sending again.";
		this.#send(socket, { type: "result", request, id, error, retryable });
	}

	async #receiveAgentChat(
		socket: WebSocket,
		action: Extract<Action, { type: "agentchat" }>,
		view: SessionView,
	): Promise<void> {
		const controls = this.host.controls;
		const { target, query } = action;
		if (!target || !query) throw new Error("That agent transcript request is invalid.");
		if (this.#starting || !controls?.agentChat) throw new Error("Agent chats are not ready.");
		const branch = this.#branch(view);
		const verify = () => {
			const current = this.host.view();
			if (
				this.#socket !== socket ||
				socket.readyState !== WebSocket.OPEN ||
				current.transitioning ||
				view.id !== current.id ||
				branch !== this.#branch(current)
			) {
				throw new Error("The session changed. Open the agent chat again.");
			}
		};
		const source = await controls.agentChat(target, verify);
		let chat = this.#agentChats.get(target);
		if (chat) this.#agentChats.delete(target);
		else chat = new CompanionAgentChat();
		this.#agentChats.set(target, chat);
		if (this.#agentChats.size > MAX_AGENT_CHAT_CACHE) {
			this.#agentChats.delete(this.#agentChats.keys().next().value!);
		}
		const page =
			"remote" in source
				? await chat.readRemote(query, source, this.options.token)
				: chat.read(query, source, this.options.token);
		verify();
		this.#send(socket, { type: "agentchat", id: view.id, request: action.request, target, ...page });
	}

	#flush(): void {
		const socket = this.#socket;
		if (socket?.readyState !== WebSocket.OPEN) return;
		const view = this.host.view();
		const goal = this.#goalRequest;
		if (goal && (view.transitioning || view.id !== goal.sessionId || this.#branch(view) !== goal.branch)) {
			goal.controller.abort();
		}
		const previous = this.#last;
		const commandsInFlight = this.#commandsInFlight(view);
		if (this.#proposals && (this.#proposals.id !== view.id || this.#proposals.project !== view.project)) {
			this.#proposals.release();
			this.#proposals = undefined;
			this.#lostInstallation();
		}
		// Transcript and ID may change in either order during a transition.
		if (view.transitioning) {
			this.#disconnectOwner();
			this.#journal = undefined;
			this.#overlay = undefined;
			this.#airRequest = undefined;
			this.#retirePartial(view.partial ?? this.#eventPartial ?? this.#partial);
			if (
				previous &&
				(previous.reasoning || previous.providerRows || previous.airProgress || previous.commandPreview)
			) {
				previous.airProgress = undefined;
				previous.commandPreview = undefined;
				previous.reasoning = undefined;
				if (previous.providerRows) previous.stream = "";
				previous.providerRows = undefined;
				this.#send(socket, {
					type: "stream",
					id: previous.id,
					branch: previous.branch,
					stream: previous.stream,
					activity: previous.activity,
				});
			}
			return;
		}
		const controls = this.#observeControls(view);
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
		let history = previous?.history;
		const branch = this.#branch(view);
		const transcriptChanged =
			switched ||
			previous?.branch !== branch ||
			this.#epoch !== view.transcriptEpoch ||
			this.#transcriptDirty ||
			this.#sourceBusy !== view.busy ||
			this.#sourceMessages !== view.messages ||
			this.#sourceLength !== view.messages.length ||
			this.#sourceTail !== view.messages.at(-1);
		const phases = this.host.todos?.();
		const todoBranch = this.host.controls?.todoBranch?.();
		const todoJournalTail = todoBranch?.at(-1);
		if (switched || previous?.branch !== branch || todoJournalTail !== this.#todoJournalTail)
			this.#transcript.approvals = journalReceipts(todoBranch, text => this.#maskedCommandText(text));
		if (transcriptChanged || todoJournalTail !== this.#todoJournalTail) {
			this.#todoJournalTail = todoJournalTail;
			this.#todoHistory = undefined;
		}
		const refreshTodoHistory = phases?.length && !this.#todoHistory;
		const source = transcriptChanged || refreshTodoHistory ? (this.host.history?.() ?? view.messages) : undefined;
		if (refreshTodoHistory && source) this.#todoHistory = new CompanionTodoHistory(source, todoBranch);
		if (transcriptChanged && source) {
			this.#epoch = view.transcriptEpoch;
			this.#sourceMessages = view.messages;
			this.#sourceBusy = view.busy;
			this.#sourceLength = view.messages.length;
			this.#sourceTail = view.messages.at(-1);
			this.#transcriptDirty = false;
			this.#providerPlan = latestProviderPlan(source);
			({ messages, history } = this.#transcript.snapshot(
				source,
				undefined,
				view.busy,
				this.#imagesFor(view, source),
			));
			// Older clients do not know how to request the preceding window.
			if (history.before[0]) messages.unshift({ role: "custom", text: TRANSCRIPT_OMITTED });
		}
		if (!history) return;
		const compactedAt = this.host.compactedAt?.();
		let context = previous?.context;
		// The usage estimate can scan the active branch. Text deltas alone do not change it.
		if (
			this.#contextDirty ||
			transcriptChanged ||
			previous?.branch !== branch ||
			previous?.compactedAt !== compactedAt ||
			previous?.controls?.model !== controls?.model ||
			(view.contextWindow !== undefined && previous?.context?.window !== view.contextWindow) ||
			previous?.contextUsageRevision !== view.contextUsageRevision
		) {
			this.#contextDirty = false;
			context = this.host.context?.();
		}
		const scope = this.#scope(view);
		if (this.#airRequest?.scope !== scope) this.#airRequest = undefined;
		if (this.#streamScope !== undefined && this.#streamScope !== scope) this.#retirePartial();
		this.#streamScope = scope;
		const partial = view.partial === this.#retiredPartial ? null : view.partial;
		const assistant = partial?.role === "assistant" ? partial : undefined;
		const provider = assistant?.providerActivity;
		// Todo edits need not alter the transcript or invalidate pending controls.
		const mask = (value: string) => this.#masked(value);
		const providerPlan = provider?.findLast(item => item.tasks !== undefined)?.tasks ?? this.#providerPlan;
		const todoSnapshot =
			phases || providerPlan?.length
				? snapshotTodos(
						phases ?? [],
						mask,
						false,
						this.#todoHistory,
						this.host.controls?.todoAgentIdentity,
						false,
						providerPlan,
					)
				: undefined;
		const todos = Bun.deepEquals(todoSnapshot, previous?.todos) ? previous?.todos : todoSnapshot;
		const partialChanged = this.#partial !== partial;
		if (!assistant || (partialChanged && partial !== this.#eventPartial)) {
			this.#endActiveReasoning();
			this.#activeText = undefined;
		}
		this.#partial = partial;
		let reasoning = previous?.reasoning;
		let providerRows = previous?.providerRows;
		let stream = previous?.stream ?? "";
		const thinkingChanged = switched || this.#reasoningDirty || (partialChanged && partial !== this.#eventPartial);
		const textChanged = switched || this.#streamDirty || partialChanged;
		this.#reasoningDirty = false;
		this.#streamDirty = false;
		if (thinkingChanged) {
			const next = assistant && this.#snapshotReasoning(assistant.content, provider !== undefined);
			if (!Bun.deepEquals(next, reasoning)) reasoning = next;
		}
		if (assistant && provider) {
			if (thinkingChanged || textChanged) {
				const preview = this.#transcript.providerPreview(
					assistant,
					text => this.#masked(text, true),
					this.#activeReasoning,
					this.#activeText,
				);
				if (!Bun.deepEquals(preview.rows, providerRows)) providerRows = preview.rows;
				stream = preview.stream;
			}
		} else if (textChanged) {
			providerRows = undefined;
			stream = assistant ? boundedStream(this.#transcript.chatText(assistant.content)) : "";
		}
		const remote = this.#activeDialog(view.id)?.remote;
		const decision = remote?.claimed ? undefined : remote?.decision;
		const dialog = this.#observeOverlay(view)?.dialog;
		const terminalOnly = (this.#dialogs.size > 0 || view.terminalOnly) && !decision && !dialog;
		const turns = this.#observeTurns(view) || undefined;
		const notice = terminalOnly ? TERMINAL_DIALOG_NOTICE : this.#notice?.text;
		const compactionNotice = terminalOnly ? undefined : this.#notice?.compactionNotice;
		// Display-only progress must not invalidate controls or resend the transcript.
		const running = controls?.running ?? false;
		const displayProgress = controls !== undefined && (running || view.busy);
		const activity = displayProgress ? this.#activity(partial, running) : undefined;
		if (!displayProgress) this.#airRequest = undefined;
		const airProgress = this.#airRequest?.progress;
		const pending = this.#hasPendingManagedWork(controls);
		const busy =
			this.#starting ||
			view.busy ||
			this.#submitting ||
			terminalOnly ||
			!!decision ||
			!!dialog ||
			(view.managed === true && pending);
		const cloneCheckpoint = this.#canCheckpoint(view) ? true : undefined;
		let revision = this.#revision(view);
		const journalRevision = this.#observeJournal(
			view,
			revision,
			busy || pending || !!view.partial,
			transcriptChanged,
		);
		if (previous?.journalRevision && previous.journalRevision !== journalRevision && previous.revision === revision) {
			// An idle journal edit may not change the branch or emit a run event.
			// Do not let a clone selection from the old state authorize the new bytes.
			this.#generation++;
			revision = this.#revision(view);
			if (this.#journal) this.#journal.revision = revision;
		}
		if (previous?.revision !== revision || previous?.branch !== branch || previous?.id !== view.id) {
			const scope = { id: view.id, revision, branch };
			for (const [request, batch] of this.#uploads)
				if (!sameUploadScope(scope, batch.scope)) this.#discardTransfer(request);
			for (const [request, preview] of this.#uploadPreviews)
				if (!sameUploadScope(scope, preview.scope)) this.#discardTransfer(request);
		}
		// Show the last Bash call that started and has not ended. Updates do not change that order.
		let commandPreview: CommandPreview | undefined;
		if (commandsInFlight) for (const preview of commandsInFlight.values()) commandPreview = preview;
		const next: SentView = {
			activity,
			airProgress,
			commandPreview,
			revision,
			branch,
			journalRevision,
			cloneCheckpoint,
			sleepCapable: view.managed === true && this.host.sleep ? true : undefined,
			starting: view.managed === true && this.#starting ? true : undefined,
			controls: this.#controls,
			policy: this.#policy,
			id: view.id,
			title: this.#text(view.title),
			project: this.#text(view.project),
			managed: view.managed === true,
			busy,
			messages,
			history,
			todos,
			commands,
			turns,
			decision,
			dialog,
			notice,
			compactionNotice,
			context,
			contextUsageRevision: view.contextUsageRevision,
			compactedAt,
			stream,
			reasoning,
			providerRows,
		};
		this.#last = next;
		if (
			previous?.id !== next.id ||
			previous.revision !== next.revision ||
			previous.journalRevision !== journalRevision ||
			previous.cloneCheckpoint !== cloneCheckpoint ||
			previous.sleepCapable !== next.sleepCapable ||
			previous.starting !== next.starting ||
			previous.controls !== next.controls ||
			(previous.activity !== undefined && activity === undefined) ||
			previous.policy !== next.policy ||
			previous.title !== next.title ||
			previous.project !== next.project ||
			previous.managed !== next.managed ||
			previous.busy !== next.busy ||
			previous.messages !== messages ||
			previous.todos !== todos ||
			previous.commands !== commands ||
			previous.turns !== turns ||
			previous.decision !== decision ||
			previous.dialog !== dialog ||
			previous.notice !== notice ||
			previous.compactionNotice !== compactionNotice ||
			previous.context?.tokens !== context?.tokens ||
			previous.context?.window !== context?.window ||
			previous.compactedAt !== compactedAt
		) {
			const { id, title, project, busy, managed } = next;
			this.#send(socket, {
				type: "state",
				state: {
					revision: next.revision,
					branch: next.branch,
					journalRevision,
					cloneCheckpoint,
					sleepCapable: next.sleepCapable,
					starting: next.starting,
					receipts: this.host.receipts?.scope,
					installation: true,
					controls: controls && (activity || airProgress ? { ...controls, activity, airProgress } : controls),
					policy: next.policy,
					session: { id, title, project, busy, managed, live: true },
					messages,
					history,
					imageRoot: this.host.imageRoot?.(),
					editHistory: this.host.changes !== undefined,
					todos,
					commands,
					turns,
					decision,
					dialog,
					notice,
					compactionNotice,
					context,
					compactedAt,
					stream,
					commandPreview,
					reasoning,
					providerRows,
				},
			});
		} else if (
			previous.stream !== stream ||
			previous.activity !== activity ||
			!Bun.deepEquals(previous.airProgress, airProgress) ||
			!Bun.deepEquals(previous.commandPreview, commandPreview) ||
			previous.reasoning !== reasoning ||
			previous.providerRows !== providerRows
		) {
			this.#send(socket, {
				type: "stream",
				id: view.id,
				branch,
				stream,
				activity,
				airProgress,
				commandPreview,
				reasoning,
				providerRows,
			});
		}
		if (this.#ownerApproved) this.#syncOwner(socket, view);
	}

	#snapshotReasoning(content: AssistantMessage["content"], activeOnly: boolean): ReasoningBlock[] | undefined {
		const mask = (text: string) => this.#masked(text, true);
		const activeIndex = this.#activeReasoning ?? -1;
		const activePart = content[activeIndex];
		let active: ReasoningBlock | undefined;
		if (displayableThinking(activePart)) {
			const text = boundedStream(this.#transcript.chatText(activePart.thinking, mask));
			if (text) active = { id: this.#reasoningId(activeIndex), text, summary: activePart.summary, active: true };
		}
		if (activeOnly) return active ? [active] : undefined;
		// Keep room for the active block even if the provider streams items out of order.
		const max = MAX_REASONING_BLOCKS - (active ? 1 : 0);
		let remaining = CHAT_PAGE_BYTES - (active ? Buffer.byteLength(active.text) : 0);
		let blocks: ReasoningBlock[] | undefined;
		let newer = 0;
		for (let index = content.length - 1; index >= 0 && remaining > 0 && (blocks?.length ?? 0) < max; index--) {
			if (index === activeIndex) continue;
			const part = content[index];
			if (!displayableThinking(part)) continue;
			const text = boundedStream(this.#transcript.chatText(part.thinking, mask));
			if (!text) continue;
			remaining -= Buffer.byteLength(text);
			if (remaining < 0) break;
			(blocks ??= []).push({ id: this.#reasoningId(index), text, summary: part.summary, active: false });
			if (active && index > activeIndex) newer++;
		}
		if (active) (blocks ??= []).splice(newer, 0, active);
		return blocks?.reverse();
	}

	#reasoningId(index: number): string {
		return `${this.#incarnation}:${this.#partialSequence}:${index}`;
	}

	#observeJournal(view: SessionView, revision: string, busy: boolean, transcriptChanged: boolean): string | undefined {
		if (busy || view.journalPending || !view.sessionFile || !this.host.journalRevision) {
			this.#journal = undefined;
			return;
		}
		const proof = this.#journal;
		if (
			!transcriptChanged &&
			proof?.id === view.id &&
			proof.file === view.sessionFile &&
			proof.head === view.journalHead &&
			proof.title === view.title &&
			proof.revision === revision
		) {
			return proof.stamp;
		}
		// Journal work must not delay state updates or run on every heartbeat.
		const next: JournalProof = {
			id: view.id,
			file: view.sessionFile,
			head: view.journalHead,
			title: view.title,
			revision,
		};
		this.#journal = next;
		void this.host.journalRevision().then(
			stamp => {
				if (!stamp || this.#journal !== next) return;
				next.stamp = stamp;
				this.changed();
			},
			() => {
				// An unavailable journal disables clone, not the live session.
			},
		);
	}

	#activity(partial: AgentMessage | null, running: boolean): string | undefined {
		const label = this.host.activity?.()?.trim();
		if (label) {
			const safe = this.#decisionText(label, 160);
			if (safe) return safe;
		}
		if (!running) return undefined;
		const block = partial?.role === "assistant" ? partial.content.at(-1) : undefined;
		switch (block?.type) {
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

	#verifyAttachments(attachments: InputAttachments | undefined): void {
		if (attachments?.images && !this.#controls?.images)
			throw new Error("The current session cannot accept image attachments.");
		if (attachments?.files && !this.#controls?.files)
			throw new Error("The current session cannot accept file attachments.");
	}

	#masked(text: string, streaming = false): string {
		return this.host.mask(withoutBearerToken(sanitizeText(text), this.options.token, streaming));
	}

	#maskedCommandText(raw: string, streaming = false): string {
		const token = this.options.token;
		const text = withoutBearerToken(sanitizeText(raw), token, streaming);
		const masked = this.host.maskOutput?.(text, streaming) ?? this.host.mask(text);
		return masked === text ? text : withoutBearerToken(sanitizeText(masked), token, streaming);
	}

	#proposalCatalog(): ProposalCatalog {
		const result: ProposalCatalog = { models: [] };
		const rows = this.host.controls?.models?.(true);
		if (!rows) return result;
		for (const { id, window, efforts, current, resident, unavailable } of rows) {
			if (!this.#safeModelId(id)) continue;
			if (unavailable !== undefined) {
				if (!id.startsWith("air/")) continue;
				result.models.push({
					id,
					levels: [],
					window: 0,
					unavailable: this.#decisionText(unavailable, 1024) ?? AIR_UNAVAILABLE,
				});
			} else {
				if (current) result.current = id;
				result.models.push({
					id,
					levels: efforts?.length ? [AUTO_THINKING, ThinkingLevel.Off, ...efforts] : [],
					window: Number.isSafeInteger(window) && window > 0 ? window : 0,
					resident,
				});
			}
			if (result.models.length === MAX_MODELS) break;
		}
		return result;
	}

	#launchSettingsError(proposal: Proposal | undefined, raw: unknown): string | undefined {
		if (raw === undefined)
			return proposal ? "Update Companion to review and approve the launch settings." : undefined;
		if (!proposal || !isRecord(raw)) return "These launch settings do not match the proposal.";
		const { path, model, effort } = raw;
		if (
			(path !== undefined && typeof path !== "string") ||
			(model !== undefined && typeof model !== "string") ||
			(effort !== undefined && typeof effort !== "string") ||
			Object.keys(raw).some(key => key !== "path" && key !== "model" && key !== "effort")
		) {
			return "These launch settings do not match the proposal.";
		}
		if (effort !== undefined && model === undefined) return "Choose a model before setting effort.";
		const invalid = launchSettingsError({ path, model, effort }, proposal);
		if (invalid) return invalid;
		if (path && this.#masked(path) !== path) return "Remove private or unsupported text from the folder path.";
		if (model !== undefined && !this.#safeModelId(model)) return "Choose an available model from the proposal.";
	}

	#safeModelId(id: string): boolean {
		return id.length <= MODEL_ID_BYTES && MODEL_ID.test(id) && this.#decisionText(id, MODEL_ID_BYTES) === id;
	}

	#decisionText(text: string, bytes: number): string | undefined {
		return visibleIdentity(text, bytes, value => this.#masked(value));
	}

	#decisionMedia(entries: readonly CompanionDialogMedia[]): DecisionMedia[] {
		const media: DecisionMedia[] = [];
		let remaining = DECISION_INLINE_BYTES;
		const safe = (text: string) => this.#masked(text) === text;
		const shareSvg = (markup: string) =>
			markup.length <= MASK_INPUT_CHARS && this.#masked(markup) === sanitizeText(markup);
		for (const entry of entries) {
			if (media.length >= MAX_COMPANION_DECISION_MEDIA) break;
			const fallback = entry.kind === "mermaid" ? "Diagram" : "Image";
			const label =
				(entry.label.length <= MASK_INPUT_CHARS &&
					!VISUAL_TEXT_MARKUP_OR_URL.test(entry.label) &&
					!/(?:^|\s)[.~\w-]+[\\/][^\s]/u.test(entry.label) &&
					this.#text(entry.label, DECISION_MEDIA_LABEL_BYTES).trim()) ||
				fallback;
			let visual: DecisionMedia | undefined;
			if (entry.kind === "svg" && entry.allows(shareSvg)) {
				const raster = entry.raster;
				if (!raster) visual = { kind: "image", label, source: "" };
				else if (
					PNG_DATA_PREFIX.length + Math.ceil(raster.length / 3) * 4 <= remaining &&
					parseImageMetadata(raster)?.mimeType === "image/png"
				) {
					const source =
						PNG_DATA_PREFIX + Buffer.from(raster.buffer, raster.byteOffset, raster.byteLength).toString("base64");
					if (safe(source)) {
						visual = { kind: "image", label, source };
						remaining -= source.length;
					}
				}
			} else if (entry.kind === "image") {
				if (entry.source.startsWith("data:")) {
					const source = decisionDataUrl(entry.source, remaining);
					if (source && safe(source)) {
						visual = { kind: "image", label, source };
						remaining -= source.length;
					}
				} else {
					const source = decisionImagePath(entry.source);
					if (source && safe(entry.source) && safe(source)) visual = { kind: "image", label, source };
				}
			} else if (
				entry.kind === "mermaid" &&
				entry.source.length <= DECISION_DIAGRAM_BYTES &&
				Buffer.byteLength(entry.source) <= DECISION_DIAGRAM_BYTES &&
				entry.source.trim() &&
				!VISUAL_TEXT_MARKUP_OR_URL.test(entry.source) &&
				!/(?:^|\n)\s*---|%%\{|@\{|(?:^|[;\n])\s*(?:click|links?)\b/i.test(entry.source) &&
				safe(entry.source)
			) {
				visual = { kind: "mermaid", label, source: entry.source };
			}
			media.push(visual ?? { kind: "unavailable", label, source: "" });
		}
		return media;
	}

	#text(raw: string, bytes = MESSAGE_BYTES): string {
		return boundedText(raw, bytes, value => this.#masked(value));
	}
}

function snapshotTodos(
	phases: readonly (TodoPhase | Todo)[],
	mask: (raw: string) => string,
	beforeParentMask = false,
	history?: CompanionTodoHistory,
	agentIdentity?: TodoAgentLookup,
	fromWorker = false,
	providerPlan?: readonly unknown[],
): Todo[] {
	const todos: Todo[] = [];
	const identity = (id: string) => projectedToolId(id, mask);
	let rows = MAX_TODO_ROWS;
	let bytes = TODO_BYTES;
	let linkBytes = TODO_LINK_BYTES;
	// A provider plan only fills in when there are no native todos.
	const count = phases.length || (providerPlan?.length ? 1 : 0);
	for (let index = 0; index < count; index++) {
		if (rows-- <= 0 || bytes <= 0) break;
		const provider = index === phases.length;
		const phase = provider ? { name: "Provider plan", tasks: providerPlan } : phases[index];
		if (!isRecord(phase) || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) continue;
		const name = boundedText(phase.name, Math.min(bytes, 256), mask, beforeParentMask);
		bytes -= Buffer.byteLength(name);
		const tasks: Todo["tasks"] = [];
		todos.push({ name, tasks });
		for (const task of phase.tasks) {
			if (rows-- <= 0 || bytes <= 0) break;
			if (!isRecord(task) || typeof task.content !== "string") continue;
			const { status } = task;
			if (status !== "pending" && status !== "in_progress" && status !== "completed" && status !== "abandoned")
				continue;
			const content = boundedText(task.content, Math.min(bytes, TODO_LABEL_BYTES), mask, beforeParentMask);
			bytes -= Buffer.byteLength(content);
			const links =
				!provider && linkBytes > 0
					? fromWorker
						? projectWorkerTodoLinks("links" in task ? task.links : undefined, identity, agentIdentity)
						: history?.links(phase.name, task.content, status, identity, agentIdentity, beforeParentMask)
					: undefined;
			if (links) {
				linkBytes -=
					Buffer.byteLength(links.registered ?? "") +
					Buffer.byteLength(links.completed ?? "") +
					(links.starts?.reduce((total, id) => total + Buffer.byteLength(id), 0) ?? 0) +
					(links.agents?.reduce((total, id) => total + Buffer.byteLength(id), 0) ?? 0) +
					(links.assignments?.reduce(
						(total, a) => total + Buffer.byteLength(a.id) + Buffer.byteLength(a.toolCallId) + 64,
						0,
					) ?? 0);
			}
			tasks.push(links && linkBytes >= 0 ? { content, status, links } : { content, status });
		}
	}
	return todos;
}

function projectWorkerTodoLinks(
	raw: unknown,
	identity: (id: string) => string | undefined,
	lookup?: TodoAgentLookup,
): TodoLinks | undefined {
	if (!isRecord(raw)) return undefined;
	const registered = typeof raw.registered === "string" ? identity(raw.registered) : undefined;
	const completed = typeof raw.completed === "string" ? identity(raw.completed) : undefined;
	const starts = Array.isArray(raw.starts)
		? raw.starts.slice(0, MAX_TODO_LINKS).flatMap(id => (typeof id === "string" && identity(id) ? [id] : []))
		: undefined;
	// Only the parent bridge has the current roster; the worker cannot supply its target IDs.
	let agents: string[] | undefined;
	if (lookup && Array.isArray(raw.assignments)) {
		for (const assignment of raw.assignments.slice(0, MAX_TODO_LINKS)) {
			if (!isRecord(assignment)) continue;
			const { id, timestamp, toolCallId } = assignment;
			if (
				typeof id !== "string" ||
				typeof timestamp !== "number" ||
				typeof toolCallId !== "string" ||
				!identity(id) ||
				!identity(toolCallId)
			)
				continue;
			const target = lookup(id, timestamp, toolCallId);
			if (target) (agents ??= []).push(target);
		}
	}
	if (registered || completed || starts?.length || agents) {
		const links: TodoLinks = { registered, completed, starts: starts?.length ? starts : undefined, agents };
		if (
			completed &&
			starts?.length === 1 &&
			Array.isArray(raw.starts) &&
			raw.starts.length === 1 &&
			typeof raw.elapsedMs === "number" &&
			Number.isSafeInteger(raw.elapsedMs) &&
			raw.elapsedMs > 0
		)
			links.elapsedMs = raw.elapsedMs;
		return links;
	}
}

function projectAgentDetails(
	details: AgentChatDetails | WireAgentChatDetails | undefined,
	mask: (raw: string) => string,
	beforeParentMask = false,
	history?: CompanionTodoHistory,
	agentIdentity?: TodoAgentLookup,
	fromWorker = false,
	providerPlan?: readonly unknown[],
): WireAgentChatDetails | undefined {
	if (!details && !providerPlan?.length) return undefined;
	const { model, effort, activity, context, todos } = details ?? {};
	const valid =
		context &&
		Number.isSafeInteger(context.tokens) &&
		context.tokens >= 0 &&
		Number.isSafeInteger(context.window) &&
		context.window > 0;
	return {
		model: model && visibleIdentity(model, MODEL_ID_BYTES, mask),
		effort: effort && visibleIdentity(effort, 64, mask),
		activity: activity && boundedText(activity, 256, mask, beforeParentMask),
		context: valid ? { tokens: context.tokens, window: context.window } : undefined,
		todos:
			todos?.length || providerPlan?.length
				? snapshotTodos(todos ?? [], mask, beforeParentMask, history, agentIdentity, fromWorker, providerPlan)
				: undefined,
	};
}

/** A latest page and an independently changing assistant stream, bound to one agent generation. */
export class CompanionAgentChat {
	#messages?: readonly AgentMessage[];
	#agentMaskKey?: object;
	#parentMaskKey?: object;
	#page?: { messages: TranscriptMessage[]; history: History };
	#todoHistory?: CompanionTodoHistory;
	#providerPlan?: readonly unknown[];
	#todoJournalTail?: SessionEntry;
	#pageVersion = "";
	#running = false;
	#streamVersion = "";
	#stream = "";
	#streamParts: string[] = [];
	#providerPartial = false;
	#cursors = new Set<string>();
	#remoteVersionPrefix = "";

	read(query: AgentChatQuery, source: AgentChatTranscript, token?: string, beforeParentMask = false): AgentChatPage {
		const changedMask = source.agentMaskKey !== this.#agentMaskKey || source.parentMaskKey !== this.#parentMaskKey;
		const running = source.running === true;
		const changed = !this.#page || changedMask || source.messages !== this.#messages || running !== this.#running;
		const separator = query.version.indexOf(":");
		const samePage = !changed && separator >= 0 && query.version.slice(0, separator) === this.#pageVersion;
		const mask = (raw: string, streaming = false) => {
			const clean = withoutBearerToken(sanitizeText(raw), token, streaming);
			return sanitizeText(withoutBearerToken(source.mask(clean, streaming), token));
		};
		let projection: TranscriptProjection | undefined;
		if (query.before) {
			if (changed || !samePage || !this.#cursors.has(query.before.join(":")))
				throw new Error("The agent transcript changed. Refresh it before loading earlier messages.");
			const page = new TranscriptProjection(mask, true, beforeParentMask).snapshot(
				source.messages,
				query.before,
				running,
			);
			return { version: query.version, messages: page.messages, before: this.#rememberCursor(page.history.before) };
		}
		const details = source.details;
		const todoJournalTail = details?.todoBranch?.at(-1);
		if (source.messages !== this.#messages || todoJournalTail !== this.#todoJournalTail) {
			this.#todoHistory = undefined;
			this.#todoJournalTail = todoJournalTail;
		}
		if (details?.todos?.length && !this.#todoHistory)
			this.#todoHistory = new CompanionTodoHistory(source.messages, details.todoBranch);
		if (changed) {
			if (source.messages !== this.#messages) this.#providerPlan = latestProviderPlan(source.messages);
			this.#messages = source.messages;
			this.#running = running;
			this.#agentMaskKey = source.agentMaskKey;
			this.#parentMaskKey = source.parentMaskKey;
			this.#pageVersion = crypto.randomUUID();
			this.#cursors.clear();
			projection = new TranscriptProjection(mask, true, beforeParentMask);
			this.#page = projection.snapshot(source.messages, undefined, running);
		}
		const partial = source.partial?.role === "assistant" ? source.partial : undefined;
		const provider = partial?.providerActivity;
		let providerRows: TranscriptMessage[] | undefined;
		let stream = this.#stream;
		if (partial && provider) {
			projection ??= new TranscriptProjection(mask, true, beforeParentMask);
			const preview = projection.providerPreview(partial, text => mask(text, true));
			providerRows = preview.rows;
			stream = preview.stream;
			this.#streamParts.length = 0;
		} else if (this.#textChanged(partial?.content, changedMask || this.#providerPartial) || !this.#streamVersion) {
			if (partial) {
				projection ??= new TranscriptProjection(mask, true, beforeParentMask);
				stream = boundedStream(
					projection.chatText(partial.content, text => mask(text, true)),
					beforeParentMask,
				);
			} else stream = "";
		}
		this.#providerPartial = provider !== undefined;
		if (!this.#streamVersion || stream !== this.#stream) {
			this.#stream = stream;
			this.#streamVersion = crypto.randomUUID();
		}
		const providerPlan = provider?.findLast(item => item.tasks !== undefined)?.tasks ?? this.#providerPlan;
		const projected = projectAgentDetails(
			details,
			mask,
			beforeParentMask,
			this.#todoHistory,
			source.todoAgentIdentity,
			false,
			providerPlan,
		);
		const page = !samePage ? this.#page : undefined;
		return {
			version: `${this.#pageVersion}:${this.#streamVersion}`,
			details: providerRows ? { ...projected, providerRows } : projected,
			messages: page?.messages,
			before: page && this.#rememberCursor(page.history.before),
			stream:
				separator >= 0 && query.version.slice(separator + 1) === this.#streamVersion ? undefined : this.#stream,
		};
	}

	#textChanged(content: AssistantMessage["content"] | undefined, changed: boolean): boolean {
		const streamParts = this.#streamParts;
		let index = 0;
		if (content) {
			for (const part of content) {
				if (part.type !== "text" || !part.text) continue;
				if (streamParts[index] !== part.text) {
					changed = true;
					streamParts[index] = part.text;
				}
				index++;
			}
		}
		if (streamParts.length !== index) {
			changed = true;
			streamParts.length = index;
		}
		return changed;
	}

	async readRemote(query: AgentChatQuery, source: RemoteAgentChatTranscript, token: string): Promise<AgentChatPage> {
		// A parent's redaction policy can change independently of the worker's.
		if (!this.#remoteVersionPrefix || source.parentMaskKey !== this.#parentMaskKey) {
			this.#parentMaskKey = source.parentMaskKey;
			this.#remoteVersionPrefix = `${crypto.randomUUID()}:`;
		}
		const prefix = this.#remoteVersionPrefix;
		const version = query.version.startsWith(prefix) ? query.version.slice(prefix.length) : "";
		if (query.before && !version)
			throw new Error("The agent transcript changed. Refresh it before loading earlier messages.");
		const page = await source.remote({ version, before: query.before });
		const mask = (raw: string, streaming = false) =>
			sanitizeText(withoutBearerToken(source.mask(withoutBearerToken(raw, token, streaming), streaming), token));
		const bound = (raw: string, streaming = false) => {
			const text = mask(raw, streaming);
			// The worker already bounded the page. Don't let longer redaction
			// placeholders push the frame over its size limit.
			return text === raw ? raw : truncateHeadBytes(text, Buffer.byteLength(raw) + 64).text;
		};
		const details = query.before
			? undefined
			: projectAgentDetails(page.details, mask, false, undefined, source.todoAgentIdentity, true);
		if (details && page.details?.providerRows)
			details.providerRows = collectProviderRows(remoteProviderRows(page.details.providerRows, bound));
		return {
			version: prefix + page.version,
			details,
			before: page.before,
			messages: page.messages?.map(({ role, text, timestamp, tool, reasoningText }) => {
				if (role === "assistantError") return { role, text: safeCompanionFailureText(text) };
				if (role === "reasoning" || role === "reasoningSummary" || role === "providerApproval")
					return {
						role,
						text: "",
						reasoningText: typeof reasoningText === "string" ? bound(reasoningText) : undefined,
					};
				const operation = role === "toolResult" && !tool?.failed ? tool?.todoOp : undefined;
				const todoOp =
					operation === "init" || operation === "append" || operation === "start" || operation === "done"
						? operation
						: undefined;
				const row: TranscriptMessage = {
					role,
					text: bound(text),
					tool: tool && {
						id: projectedToolId(tool.id, mask) ?? "",
						name: bound(tool.name),
						approval: receipt(tool.approval, raw => bound(raw)),
						failed: tool.failed,
						intent: tool.intent && bound(tool.intent),
						todoOp,
						// Accept started from a worker that did not yet send the other landmarks.
						started:
							role === "toolResult" && !tool.failed && typeof tool.started === "string"
								? boundedText(tool.started, TODO_LABEL_BYTES, mask)
								: undefined,
					},
				};
				if ((role === "assistant" || role === "user" || role === "toolResult") && isRecordedTimestamp(timestamp)) {
					row.timestamp = timestamp;
				}
				return row;
			}),
			stream: page.stream === undefined ? undefined : bound(page.stream, true),
		};
	}

	#rememberCursor(cursor: Cursor): Cursor | undefined {
		if (cursor[0] === 0) return undefined;
		this.#cursors.add(cursor.join(":"));
		return cursor;
	}
}

function startsTurn(message: AgentMessage): boolean {
	return message.role === "user" && !message.steering && !message.synthetic && message.attribution !== "agent";
}

interface LegacyActivity {
	provider: string;
	items: readonly unknown[];
}

function legacyActivity(message: AgentMessage | undefined): LegacyActivity | undefined {
	if (message?.role !== "custom" || !message.display || message.customType !== LEGACY_ACTIVITY) return undefined;
	const { details } = message;
	if (!isRecord(details) || details.schemaVersion !== 1) return undefined;
	const { provider, items } = details;
	if (typeof provider === "string" && Array.isArray(items) && items.length) return { provider, items };
}

function beyondLegacyToolLogs(source: readonly AgentMessage[], index: number, step: 1 | -1): number {
	for (;;) {
		const message = source[index];
		if (message?.role !== "custom" || message.customType !== LEGACY_TOOL_LOG) return index;
		index += step;
	}
}

function latestProviderPlan(source: readonly AgentMessage[]): readonly unknown[] | undefined {
	for (let index = source.length - 1; index >= 0; index--) {
		const message = source[index]!;
		if (startsTurn(message)) break;
		if (message.role === "assistant") {
			const plan = message.providerActivity?.findLast(item => item.tasks !== undefined);
			if (plan) return plan.tasks;
		} else {
			const plan = legacyActivity(message)?.items.findLast(
				item => isRecord(item) && item.kind === "plan" && Array.isArray(item.entries),
			);
			if (isRecord(plan) && Array.isArray(plan.entries)) return plan.entries;
		}
	}
}

function boundedStream(text: string, beforeParentMask = false): string {
	if (Buffer.byteLength(text) <= CHAT_PAGE_BYTES) return text;
	if (beforeParentMask) return ELLIPSIS;
	return `Earlier text will be available when the reply finishes.\n\n${truncateTailBytes(text, CHAT_PAGE_BYTES - 64).text}`;
}

function rowTextBytes(row: TranscriptMessage): number {
	return Buffer.byteLength(row.reasoningText ?? row.text) + (row.tool ? toolTextBytes(row.tool) : 0);
}

function collectProviderRows(source: Iterable<TranscriptRow>): TranscriptMessage[] | undefined {
	let remaining = CHAT_PAGE_BYTES;
	let rows: TranscriptMessage[] | undefined;
	for (const row of source) {
		if ("image" in row || (!row.text && !row.reasoningText && !row.tool)) continue;
		remaining -= rowTextBytes(row);
		if (remaining < 0 || rows?.length === MAX_MESSAGES) break;
		(rows ??= []).push(row);
	}
	return rows?.reverse();
}

function* remoteProviderRows(
	rows: readonly TranscriptMessage[],
	bound: (raw: string, streaming?: boolean) => string,
): IterableIterator<TranscriptMessage> {
	for (let index = rows.length - 1; index >= 0; index--) {
		const { role, tool, text, reasoningText } = rows[index]!;
		if (role === "reasoning" || role === "reasoningSummary" || role === "providerApproval") {
			if (typeof reasoningText === "string") yield { role, text: "", reasoningText: bound(reasoningText, true) };
		} else if (role === "assistant") {
			yield { role, text: bound(text, true) };
		} else if ((role === "toolCall" || role === "toolResult") && tool) {
			// Restate the display-only contract at the parent boundary; never relay action metadata.
			const safe: ToolMetadata = { id: "", name: bound(tool.name, true) };
			if (tool.approval) safe.approval = receipt(tool.approval, raw => bound(raw, true));
			if (tool.intent !== undefined) safe.intent = bound(tool.intent, true);
			if (tool.failed === true && role === "toolResult") safe.failed = true;
			yield { role, text: bound(text, true), tool: safe };
		}
	}
}

function isRecordedTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

interface TranscriptImageRef {
	block: WeakRef<TranscriptImageBlock>;
	at: number;
}

interface StreamedImage {
	image: ImageContent;
	rawData: unknown;
	ticket: string;
	size: number;
}

function transcriptImageAt(message: AgentMessage | undefined, image: TranscriptImageBlock): boolean {
	return (
		!!message &&
		"content" in message &&
		Array.isArray(message.content) &&
		message.content.some(part => part === image)
	);
}

/** Only tickets issued for a typed image in this branch can be read back. */
class TranscriptImages {
	source: readonly AgentMessage[] = [];
	#issued = new Map<string, TranscriptImageRef>();
	#images = new WeakMap<TranscriptImageBlock, StreamedImage>();

	constructor(readonly scope: string) {}

	reference(block: TranscriptImageBlock, image: ImageContent, at: number): string {
		let stored = this.#images.get(block);
		if (stored?.image.mimeType !== image.mimeType || stored.rawData !== block.data) {
			const { data } = image;
			const hash = new Bun.CryptoHasher("sha256");
			for (let start = 0; start < data.length; start += IMAGE_CHUNK_BASE64) {
				hash.update(Buffer.from(data.slice(start, start + IMAGE_CHUNK_BASE64), "base64"));
			}
			const size = (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
			stored = { image, rawData: block.data, size, ticket: IMAGE_TICKET_PREFIX + hash.digest("hex") };
			this.#images.set(block, stored);
		}
		if (this.#issued.get(stored.ticket)?.block.deref() !== block) {
			this.#issued.set(stored.ticket, { block: new WeakRef(block), at });
		}
		return stored.ticket;
	}

	chunk(ticket: string, offset: number): { size: number; mime: string; data: string } | undefined {
		const ref = this.#issued.get(ticket);
		if (!ref) return undefined;
		const block = ref.block.deref();
		if (block?.type !== "image") return undefined;
		const stored = this.#images.get(block);
		if (!stored || stored.ticket !== ticket || offset >= stored.size || block.data !== stored.rawData)
			return undefined;
		const { image, size } = stored;
		if (block.mimeType !== image.mimeType) return undefined;
		// Older provider logs can be projected beside their assistant message, and
		// a transcript rebuild may move the same block to a different source index.
		if (!transcriptImageAt(this.source[ref.at], block)) {
			const at = this.source.findIndex(message => transcriptImageAt(message, block));
			if (at === -1) return undefined;
			ref.at = at;
		}

		const end = Math.min(size, offset + IMAGE_CHUNK_BYTES);
		const startGroup = Math.floor(offset / 3);
		const encoded = image.data.slice(startGroup * 4, Math.ceil(end / 3) * 4);
		const data =
			offset % 3 === 0
				? encoded
				: Buffer.from(encoded, "base64")
						.subarray(offset % 3, end - startGroup * 3)
						.toString("base64");
		return { size, mime: image.mimeType, data };
	}
}

class TranscriptProjection {
	approvals?: Map<string, ApprovalReceipt | undefined>;
	constructor(
		private readonly mask: (raw: string) => string,
		private readonly agent = false,
		// The parent must see whole fields to mask its own secrets across arbitrary cuts.
		private readonly beforeParentMask = false,
		private readonly ownerWaiting?: (assignment: string, call: string) => boolean,
		private readonly maskCommand = mask,
	) {}

	snapshot(
		source: readonly AgentMessage[],
		[end, skip]: Cursor = [source.length, 0],
		running = false,
		images?: TranscriptImages,
	): {
		messages: TranscriptMessage[];
		history: History;
	} {
		const messages: TranscriptMessage[] = [];
		const positions: Cursor[] = [];
		const first = Math.max(0, end - MAX_MESSAGES);
		let remaining = CHAT_PAGE_BYTES;
		let imageBytes = SNAPSHOT_IMAGE_BYTES;
		let before: Cursor = [first, 0];
		// A provider attempt is not yet a turn failure while retries can replace it.
		// Earlier turns, and failures already recorded at settle, stay visible.
		const unsettled = running
			? source.findLastIndex(
					message =>
						startsTurn(message) || (message.role === "custom" && message.customType === COMPANION_TURN_FAILURE),
				) + 1
			: source.length;
		outer: for (let i = end - 1; i >= first; i--) {
			const message = source[i]!;
			// Providers may stamp the start of a request. Prefer OMP's local
			// message_end time, with the provider time for older journals.
			const timestamp =
				message.role === "assistant"
					? isRecordedTimestamp(message.completedAt)
						? message.completedAt
						: message.timestamp
					: message.role === "user" || message.role === "toolResult"
						? message.timestamp
						: undefined;
			const hasTimestamp = isRecordedTimestamp(timestamp);
			let offset = 0;
			for (const row of this.#project(source, i, i < unsettled)) {
				if (i === end - 1 && offset < skip) {
					offset++;
					continue;
				}
				const rowOffset = offset++;
				let item: TranscriptMessage;
				if ("image" in row) {
					const image = boundedImage(row.image, images ? Infinity : imageBytes);
					if (!image || this.mask(image.data) !== image.data) continue;
					if (messages.length >= MAX_MESSAGES) {
						before = [i + 1, rowOffset];
						break outer;
					}
					if (images && image.data.length > imageBytes) {
						item = { role: "image", text: images.reference(row.image, image, i) };
					} else {
						imageBytes -= image.data.length;
						item = { role: "image", text: `data:${image.mimeType};base64,${image.data}` };
					}
				} else {
					if (!row.text && !row.reasoningText && !row.tool) continue;
					remaining -= rowTextBytes(row);
					item = row;
				}
				if (remaining < 0 || messages.length >= MAX_MESSAGES) {
					before = [i + 1, rowOffset];
					break outer;
				}
				// Only assistant images have reply footers. Tool and prompt images
				// must not inherit the timestamp used to measure a work block.
				if (
					hasTimestamp &&
					(item.role === message.role || (message.role === "assistant" && item.role === "image"))
				) {
					item.timestamp = timestamp;
				}
				messages.push(item);
				if (!this.agent) positions.push([i + 1, rowOffset]);
			}
		}
		return { messages: messages.reverse(), history: { before, positions: positions.reverse() } };
	}

	// The snapshot collects newest rows first, then reverses them for display.
	*#project(source: readonly AgentMessage[], index: number, settled: boolean): IterableIterator<TranscriptRow> {
		const message = source[index]!;
		switch (message.role) {
			case "assistant": {
				const failure = companionFailureCategory(message);
				// Keep cursor offsets stable while an attempt awaits or finishes recovery.
				if (failure) {
					yield {
						role: "assistantError",
						text: settled && !message.retryRecovery ? companionFailureText(failure) : "",
					};
				}
				const logEnd = beyondLegacyToolLogs(source, index + 1, 1);
				const legacy = legacyActivity(source[logEnd]);
				const attached = legacy?.provider === message.provider ? legacy : undefined;
				if (this.agent && !message.providerActivity) {
					for (let index = message.content.length - 1; index >= 0; index--) {
						const part = message.content[index]!;
						if (part.type === "toolCall") yield this.#toolCall(part);
					}
					yield* this.#chatRows("assistant", this.chatText(message.content));
				} else {
					yield* this.#assistantRows(message);
				}
				// Old ACP activity has no block positions. Keep its logs and cards before the reply,
				// under the same source cursor even when the group spans multiple history pages.
				if (attached && !message.providerActivity?.length) yield* this.#legacyRows(attached);
				if (message.provider === "agy") {
					for (let logIndex = logEnd - 1; logIndex > index; logIndex--) {
						const log = source[logIndex]!;
						if (log.role === "custom" && log.display) yield* this.#legacyLog(log.content);
					}
				}
				break;
			}
			case "user":
				if (!message.synthetic && message.attribution !== "agent") {
					yield* this.#images(message.content);
					yield* this.#chatRows("user", this.chatText(message.content));
				}
				break;
			case "toolResult": {
				if (isSyntheticToolResultMessage(message)) break;
				const mask = this.#toolMask(message.toolName);
				const tool = this.#toolIdentity(message.toolCallId, message.toolName, mask);
				let terminalResult = false;
				if (!this.agent && !message.isError && isRecord(message.details)) {
					const details = message.details;
					if (message.toolName === "wait") {
						if (isRecord(details.owner)) {
							tool.handoff = this.#handoff("received", [details.owner]);
							terminalResult = isRecord(details.owner.terminal);
						} else if (isRecord(details.waitingOwner)) {
							const id = details.waitingOwner.id;
							if (typeof id === "string") {
								tool.handoff = this.#handoff("wait", [
									{ id, waiting: this.ownerWaiting?.(id, message.toolCallId) },
								]);
							}
						}
					} else if (Object.hasOwn(OWNER_TOOL_ACTION, message.toolName) && Array.isArray(details.requests)) {
						const action =
							typeof details.action === "string" ? details.action : OWNER_TOOL_ACTION[message.toolName];
						tool.handoff = this.#handoff(action, details.requests);
					}
				}
				if (message.isError) tool.failed = true;
				else {
					const timeline = todoTimeline(message);
					if (timeline) {
						tool.todoOp = timeline.op;
						if (timeline.started) tool.started = this.#text(timeline.started, TODO_LABEL_BYTES);
					}
				}
				yield* this.#images(message.content);
				yield {
					role: message.role,
					text:
						tool.handoff && !terminalResult
							? tool.name
							: this.#content(message.content, MESSAGE_BYTES - toolTextBytes(tool), mask),
					tool,
				};
				break;
			}
			case "custom":
			case "hookMessage":
				if (
					!this.agent &&
					message.role === "custom" &&
					message.customType === OWNER_RESULT &&
					isRecord(message.details)
				) {
					const tool = this.#toolIdentity("", "owner_reply");
					tool.handoff = this.#handoff("received", [message.details]);
					const text = isRecord(message.details.terminal)
						? this.#content(message.content, MESSAGE_BYTES - toolTextBytes(tool), this.mask)
						: "Owner reply";
					yield { role: "toolResult", tool, text };
				} else if (
					message.role === "custom" &&
					message.customType === COMPANION_TURN_FAILURE &&
					!message.display &&
					message.excludeFromContext
				) {
					yield { role: "assistantError", text: companionFailureText(message.details) };
				} else if (
					message.display &&
					message.role === "custom" &&
					message.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE
				) {
					yield { role: "compaction", text: this.#text(compactionMarkerLabel(message.details)) };
				} else if (message.display) {
					const legacy = legacyActivity(message);
					if (legacy) {
						const previous = source[beyondLegacyToolLogs(source, index - 1, -1)];
						if (previous?.role !== "assistant" || previous.provider !== legacy.provider)
							yield* this.#legacyRows(legacy);
					} else if (message.role === "custom" && message.customType === LEGACY_TOOL_LOG) {
						const previous = source[beyondLegacyToolLogs(source, index - 1, -1)];
						if (previous?.role !== "assistant" || previous.provider !== "agy")
							yield* this.#legacyLog(message.content);
					} else {
						yield* this.#images(message.content);
						// Display messages can contain a whole Markdown envelope. Cutting
						// them like tool output loses the closing tag and the card.
						const incoming = message.role === "custom" && message.customType === "irc:incoming";
						yield* this.#chatRows("custom", this.chatText(message.content), incoming);
					}
				}
				break;
			case "compactionSummary": {
				const { tokensBefore, tokensAfter } = message;
				let text = "Compacted";
				// Imported entries use zero when the before count is unknown.
				if (Number.isSafeInteger(tokensBefore) && tokensBefore > 0) {
					text +=
						tokensAfter !== undefined && Number.isSafeInteger(tokensAfter) && tokensAfter >= 0
							? ` · ${tokensBefore} → ~${tokensAfter} tokens`
							: ` · ${tokensBefore} tokens before`;
				}
				yield { role: "compaction", text: this.#text(text) };
				break;
			}
			case "branchSummary":
				if (this.agent) yield { role: "custom", text: this.#text(message.summary) };
				break;
			case "bashExecution":
			case "pythonExecution": {
				const name = message.role === "bashExecution" ? "bash" : "python";
				const failed = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
				yield {
					role: "toolResult",
					text: this.#text(message.output, MESSAGE_BYTES - name.length, this.#toolMask(name)),
					tool: { id: "", name, failed: failed || undefined },
				};
				break;
			}
		}
	}

	providerPreview(
		message: AssistantMessage,
		mask: (raw: string) => string,
		activeThinking?: number,
		activeText?: number | null,
	): { rows?: TranscriptMessage[]; stream: string } {
		const preview = { stream: "", activeThinking, activeText };
		const rows = collectProviderRows(this.#assistantRows(message, mask, preview));
		return { rows, stream: boundedStream(preview.stream, this.beforeParentMask) };
	}

	*#assistantRows(
		{ content, providerActivity }: AssistantMessage,
		mask = this.mask,
		preview?: { stream: string; activeThinking?: number; activeText?: number | null },
	): IterableIterator<TranscriptRow> {
		// Read each gap before the content block on its left, newest first.
		let activityIndex = (providerActivity?.length ?? 0) - 1;
		const approvals = providerReceipts(providerActivity, mask);
		let index = content.length;
		let textStart = 0;
		let textEnd = 0;
		let tail = true;
		const flushText = () => {
			const text = this.chatText(content, mask, textStart, textEnd);
			const active = preview?.activeText;
			if (
				preview &&
				tail &&
				(active === undefined || (active !== null && active >= textStart && active < textEnd))
			) {
				preview.stream = text;
				return "";
			}
			return text;
		};

		while (index > 0 || activityIndex >= 0) {
			const activity = providerActivity?.[activityIndex];
			let row: TranscriptRow | undefined;
			if (activity && (index === 0 || activity.before >= index)) {
				activityIndex--;
				const approval = approvals?.get(activity);
				if (approval === null) continue;
				row = this.#providerRow(activity, mask);
				if (approval && row.tool) row.tool.approval = approval;
			} else {
				const part = content[--index]!;
				if (part.type === "text") {
					if (part.text) {
						textStart = index;
						if (!textEnd) textEnd = index + 1;
					}
					continue;
				}
				if (index !== preview?.activeThinking) {
					if (part.type === "toolCall" && !preview) row = this.#toolCall(part);
					else if (part.type === "image" && !this.agent && !preview) row = { image: part };
					else if (displayableThinking(part)) {
						const reasoningText = this.chatText(part.thinking, mask);
						if (reasoningText)
							row = { role: part.summary ? "reasoningSummary" : "reasoning", text: "", reasoningText };
					}
					if (!row) continue;
				}
			}
			if (textEnd) {
				yield* this.#chatRows("assistant", flushText());
				textEnd = 0;
			}
			if (row && "reasoningText" in row && row.reasoningText && row.role !== "providerApproval") {
				// Keep every page out of the Markdown field scanned by older clients.
				for (const reasoningText of this.#pages(row.reasoningText))
					yield { role: row.role, text: "", reasoningText };
			} else if (row) yield row;
			tail = false;
		}
		if (textEnd) yield* this.#chatRows("assistant", flushText());
	}

	#providerRow(
		{ name, title, status, detail }: Pick<ProviderActivity, "name" | "title" | "status" | "detail">,
		mask: (raw: string) => string,
	): TranscriptMessage {
		const text = (raw: string, bytes: number) => boundedText(raw, bytes, mask, this.beforeParentMask);
		if (name === "approval")
			return { role: "providerApproval", text: "", reasoningText: text(detail, MESSAGE_BYTES) };
		const tool: ToolMetadata = { id: "", name: text(name, 128), intent: text(title, 256) };
		if (status === "failed" || status === "cancelled") tool.failed = true;
		return {
			role: status === "pending" || status === "in_progress" ? "toolCall" : "toolResult",
			text: text(detail, MESSAGE_BYTES - toolTextBytes(tool)),
			tool,
		};
	}

	*#legacyLog(content: Extract<AgentMessage, { role: "custom" }>["content"]): IterableIterator<TranscriptRow> {
		const text = this.#content(content);
		if (text.startsWith("[agy approval · ")) yield { role: "providerApproval", text: "", reasoningText: text };
		else {
			yield* this.#images(content);
			yield { role: "custom", text };
		}
	}

	*#legacyRows(snapshot: LegacyActivity): IterableIterator<TranscriptMessage> {
		for (let index = snapshot.items.length - 1; index >= 0; index--) {
			const item: unknown = snapshot.items[index];
			if (!isRecord(item)) continue;
			switch (item.kind) {
				case "tool": {
					const name = typeof item.toolKind === "string" ? item.toolKind : "tool";
					const title = typeof item.title === "string" ? item.title : name;
					const status = item.status === "failed" || item.status === "cancelled" ? item.status : "completed";
					let detail = "";
					if (Array.isArray(item.diffs)) {
						for (const diff of item.diffs.slice(0, 12)) {
							if (!isRecord(diff)) continue;
							const { path, oldLines, newLines, addedLines, removedLines } = diff;
							if (typeof path !== "string" || path.length > MASK_INPUT_CHARS) continue;
							const count = (value: unknown) =>
								typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
							detail += `${detail ? "\n" : ""}diff: ${path} (+${count(addedLines)}/-${count(removedLines)}, ${count(oldLines)} → ${count(newLines)} lines)`;
						}
					}
					yield this.#providerRow({ name: name === "approval" ? "tool" : name, title, status, detail }, this.mask);
					break;
				}
				case "plan": {
					if (!Array.isArray(item.entries)) break;
					const tasks = item.entries.slice(0, MAX_TODO_ROWS);
					const completed = tasks.filter(task => isRecord(task) && task.status === "completed").length;
					yield this.#providerRow(
						{
							name: "todo",
							title: "Provider plan",
							status: "completed",
							detail: `${completed}/${tasks.length} completed`,
						},
						this.mask,
					);
					break;
				}
				case "steer":
					if (typeof item.text === "string")
						yield this.#providerRow(
							{ name: "steer", title: "Steered", status: "completed", detail: item.text },
							this.mask,
						);
					break;
				case "compaction":
					yield this.#providerRow(
						{ name: "compaction", title: "Context compacted", status: "completed", detail: "" },
						this.mask,
					);
					break;
			}
		}
	}

	*#images(content: string | readonly { type: string }[]): IterableIterator<TranscriptRow> {
		if (this.agent || typeof content === "string") return;
		for (let index = content.length - 1; index >= 0; index--) {
			const part = content[index]!;
			if (part.type === "image") yield { image: part };
		}
	}

	#toolMask(name: string): (raw: string) => string {
		return name === "bash" ? this.maskCommand : this.mask;
	}

	#toolIdentity(id: string, name: string, mask = this.mask): ToolMetadata {
		return { id: projectedToolId(id, mask) ?? "", name: this.#text(name, 128, mask) };
	}

	#handoff(action: string, input: readonly unknown[]): HandoffMetadata | undefined {
		const requests: HandoffMetadata["requests"] = [];
		for (const value of input.slice(0, 8)) {
			if (!isRecord(value)) continue;
			const id = typeof value.id === "string" ? visibleIdentity(value.id, 128, this.mask) : "";
			const title = typeof value.title === "string" ? this.#text(value.title, 256) : undefined;
			if (id === undefined || (!id && !title)) continue;
			requests.push({
				id,
				title,
				kind: typeof value.kind === "string" ? this.#text(value.kind, 32) : undefined,
				status: typeof value.status === "string" ? this.#text(value.status, 32) : undefined,
				waiting: typeof value.waiting === "boolean" ? value.waiting : undefined,
			});
		}
		const safeAction = this.#text(action, 32);
		if (safeAction && requests.length) return { action: safeAction, requests };
	}

	#toolCall(part: ToolCall): Message {
		const mask = this.#toolMask(part.name);
		const tool = this.#toolIdentity(part.id, part.name, mask);
		if (this.approvals) tool.approval = this.approvals.get(part.id);
		const args = !this.agent && isRecord(part.arguments) ? part.arguments : undefined;
		if (args) {
			if (part.name === "wait" && typeof args.owner === "string") {
				tool.handoff = this.#handoff("wait", [
					{ id: args.owner, waiting: this.ownerWaiting?.(args.owner, part.id) },
				]);
			} else if (Object.hasOwn(OWNER_TOOL_ACTION, part.name)) {
				tool.handoff = this.#handoff(OWNER_TOOL_ACTION[part.name], [
					{ id: args.id ?? args.request_id, title: args.title },
				]);
			}
		}
		// Only display subjects and intent, never the argument object or arbitrary payload fields.
		const target =
			args &&
			(stringProperty(args, "command") ||
				stringProperty(args, "path") ||
				stringProperty(args, "query") ||
				stringProperty(args, "pattern") ||
				stringProperty(args, "url"));
		const intent = stringProperty(part, "intent") || (args && stringProperty(args, INTENT_FIELD));
		if (target) tool.target = this.#text(target, 1024, mask);
		if (intent) tool.intent = this.#text(intent, 256, mask);
		return { role: "toolCall", text: tool.name, tool };
	}

	chatText(
		content: string | readonly { type: string; text?: string }[],
		mask = this.mask,
		start = 0,
		end?: number,
	): string {
		let raw = "";
		if (typeof content === "string") raw = content;
		else {
			const limit = end ?? content.length;
			for (let index = start; index < limit; index++) {
				const part = content[index]!;
				if (part.type !== "text" || !part.text) continue;
				raw += (raw ? "\n" : "") + part.text;
				if (raw.length > FRAME_BYTES) break;
			}
		}
		// Never cut through a secret before masking. Keep pathological saved blobs out of the scanner.
		if (raw.length > FRAME_BYTES || Buffer.byteLength(raw) > FRAME_BYTES) {
			return "Message exceeds the 16 MiB Companion limit. Read it in the terminal.";
		}
		return raw ? mask(raw) : "";
	}

	*#chatRows(role: "assistant" | "user" | "custom", text: string, incoming = false): IterableIterator<Message> {
		for (const page of this.#pages(text, incoming)) yield { role, text: page };
	}

	// Page only after masking. A worker must not split a secret before its parent can mask it.
	*#pages(text: string, incoming = false): IterableIterator<string> {
		let bytes = Buffer.byteLength(text);
		if (bytes <= CHAT_PAGE_BYTES) {
			yield text;
			return;
		}
		if (this.beforeParentMask) {
			yield ELLIPSIS;
			return;
		}
		// Repeat the masked sender line so each page is independently foldable.
		let prefix = "";
		let suffix = "";
		let limit = CHAT_PAGE_BYTES;
		if (incoming && text.startsWith("<irc>\n") && text.endsWith("\n</irc>")) {
			const end = text.indexOf("\n\n");
			if (end > 0 && end < MESSAGE_BYTES) {
				prefix = text.slice(0, end + 2);
				suffix = "\n</irc>";
				const overhead = Buffer.byteLength(prefix) + suffix.length;
				text = text.slice(prefix.length, -suffix.length);
				limit -= overhead;
				bytes -= overhead;
			}
		}
		while (bytes > limit) {
			const tail = truncateTailBytes(text, limit);
			yield prefix + tail.text + suffix;
			text = text.slice(0, text.length - tail.text.length);
			bytes -= tail.bytes;
		}
		yield prefix + text + suffix;
	}

	#content(
		content: string | readonly { type: string; text?: string }[],
		bytes = MESSAGE_BYTES,
		mask = this.mask,
	): string {
		// Bash already masks joined output in the live preview. Mask across the same block boundaries at settle.
		if (mask !== this.mask) return this.chatText(content, raw => this.#text(raw, bytes, mask));
		if (this.beforeParentMask) {
			const text = this.chatText(content);
			return Buffer.byteLength(text) <= bytes ? text : ELLIPSIS;
		}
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

	#text(raw: string, bytes = MESSAGE_BYTES, mask = this.mask): string {
		return boundedText(raw, bytes, mask, this.beforeParentMask);
	}
}

function displayableThinking(
	part: AssistantMessage["content"][number] | undefined,
): part is ThinkingContent & { summary: boolean } {
	// Provider provenance is explicit. Never infer it from replay signatures or block position.
	return (
		part?.type === "thinking" &&
		!part.narration &&
		(part.summary === true || part.summary === false) &&
		typeof part.thinking === "string" &&
		part.thinking.length <= FRAME_BYTES &&
		!isReasoningPlaceholder(part.thinking)
	);
}

function withoutBearerToken(raw: string, token?: string, streaming = false): string {
	if (!token) return raw;
	const text = raw.replaceAll(token, "[redacted]");
	if (!streaming) return text;
	// Do not show a bearer-token prefix while the rest may still arrive.
	const first = token[0]!;
	const start = Math.max(0, text.length - token.length + 1);
	for (let at = text.indexOf(first, start); at >= 0; at = text.indexOf(first, at + 1)) {
		let end = at + 1;
		while (end < text.length && text.charCodeAt(end) === token.charCodeAt(end - at)) end++;
		if (end === text.length) return text.slice(0, at);
	}
	return text;
}

function projectedToolId(id: string, mask: (value: string) => string): string | undefined {
	// An unsafe ID is unpaired, never silently transformed into another link target.
	return id && visibleIdentity(id, TOOL_ID_BYTES, mask) === id ? id : undefined;
}

function visibleIdentity(text: string, bytes: number, mask: (value: string) => string): string | undefined {
	if (text.length > bytes || Buffer.byteLength(text) > bytes) return undefined;
	const clean = sanitizeText(text);
	return clean.trim() && mask(clean) === clean ? clean : undefined;
}

function boundedText(raw: string, bytes: number, mask: (text: string) => string, omitOversized = false): string {
	if (bytes <= 0) return "";
	// Do not scan giant saved blobs for every live snapshot. Omitting the whole field also
	// avoids cutting a credential in half before the masking pass could recognize it.
	if (raw.length > MASK_INPUT_CHARS) return ELLIPSIS;
	const text = mask(raw);
	if (Buffer.byteLength(text) <= bytes) return text;
	if (bytes < 3) return "";
	if (omitOversized) return ELLIPSIS;
	return `${truncateHeadBytes(text, bytes - 3).text}${ELLIPSIS}`;
}

function toolTextBytes(tool: ToolMetadata): number {
	let handoff = 0;
	if (tool.handoff) {
		handoff = Buffer.byteLength(tool.handoff.action);
		for (const item of tool.handoff.requests)
			handoff +=
				Buffer.byteLength(item.id) +
				Buffer.byteLength(item.title ?? "") +
				Buffer.byteLength(item.kind ?? "") +
				Buffer.byteLength(item.status ?? "");
	}
	return (
		(tool.approval ? Buffer.byteLength(JSON.stringify(tool.approval)) : 0) +
		Buffer.byteLength(tool.id) +
		Buffer.byteLength(tool.name) +
		Buffer.byteLength(tool.target ?? "") +
		Buffer.byteLength(tool.intent ?? "") +
		Buffer.byteLength(tool.started ?? "") +
		(tool.todoOp?.length ?? 0) +
		handoff
	);
}

/** Only inline raster bytes cross the wire; never copy paths, URLs or provider file references. */
function boundedImage(value: unknown, remaining: number): ImageContent | undefined {
	if (!isRecord(value)) return undefined;
	const { mimeType, data } = value;
	if (typeof mimeType !== "string" || !SUPPORTED_IMAGE_MIME_TYPES.has(mimeType) || typeof data !== "string")
		return undefined;
	const padding = (4 - (data.length % 4)) % 4;
	if (data.length + padding > remaining || base64ImageDataFailureReason(data)) return undefined;
	// Only the leading bytes are needed to distinguish PNG, JPEG, GIF and WebP.
	if (parseImageMetadata(Buffer.from(data.slice(0, 16), "base64"))?.mimeType !== mimeType) return undefined;
	return { type: "image", mimeType, data: padding ? data + "=".repeat(padding) : data };
}

/** The hub checks containment and file type when it opens a project-relative image. Never open it here. */
function decisionImagePath(raw: string): string | undefined {
	if (raw.length > DECISION_PATH_BYTES || Buffer.byteLength(raw) > DECISION_PATH_BYTES) return undefined;
	const source = raw.replace(/^\.\/+/, "");
	if (!/\.(?:png|jpe?g|gif|webp)$/i.test(source)) return undefined;
	const segments = source.split("/");
	if (segments[0] === ".artifacts") segments.shift();
	if (
		!segments.length ||
		segments.some(segment => !/^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_. ()@+-]*$/u.test(segment) || /[. ]$/.test(segment))
	)
		return undefined;
	return source;
}

function decisionDataUrl(raw: string, remaining: number): string | undefined {
	if (raw.length > remaining) return undefined;
	const prefix = /^data:(image\/[a-z]+);base64,/.exec(raw);
	if (!prefix) return undefined;
	const image = boundedImage({ mimeType: prefix[1], data: raw.slice(prefix[0].length) }, remaining - prefix[0].length);
	if (image) return raw.length === prefix[0].length + image.data.length ? raw : prefix[0] + image.data;
}

function parseSubmitAttachments(imageField: unknown, fileField: unknown, token: string): InputAttachments {
	const imageItems = imageField === undefined ? [] : imageField;
	const fileItems = fileField === undefined ? [] : fileField;
	if (!Array.isArray(imageItems)) throw new Error("Send image attachments as a list.");
	if (!Array.isArray(fileItems)) throw new Error("Send file attachments as a list.");
	if (fileItems.length > COMPANION_MAX_ATTACHMENTS) throw new Error("Attach up to four files.");

	const images: ImageContent[] = [];
	const files: CompanionFile[] = [];
	let remaining = COMPANION_ATTACHMENT_BYTES;
	for (const item of imageItems) {
		const data = isRecord(item) ? item.data : undefined;
		if (typeof data === "string" && Math.ceil(data.length / 4) * 4 > remaining)
			throw new Error("Attachments exceed the 6 MiB encoded upload limit.");
		const image = boundedImage(item, remaining);
		if (!image) throw new Error("Each attachment must contain valid PNG, JPEG, WebP, or GIF image data.");
		images.push(image);
		remaining -= image.data.length;
	}
	for (const item of fileItems) {
		if (!isRecord(item)) throw new Error("Each file attachment needs a name and data.");
		const { name, data } = item;
		if (
			typeof name !== "string" ||
			name.length > SUBMIT_FILE_NAME_BYTES ||
			Buffer.byteLength(name) > SUBMIT_FILE_NAME_BYTES ||
			!name.trim() ||
			typeof data !== "string" ||
			Object.keys(item).length !== 2
		)
			throw new Error("Each file attachment needs a valid name and data.");
		if (data.length > remaining) throw new Error("Attachments exceed the 6 MiB encoded upload limit.");
		// Unlike images, files can be empty and must use standard padding.
		if (data.length > 0 && (data.length % 4 !== 0 || base64ImageDataFailureReason(data)))
			throw new Error("File attachments must use valid Base64 data.");
		files.push({ name: name.includes(token) ? "file" : name, data });
		remaining -= data.length;
	}
	return { images: images.length ? images : undefined, files: files.length ? files : undefined };
}

function transcriptCursor(cursor: unknown): Cursor | undefined {
	if (Array.isArray(cursor) && cursor.length === 2 && cursor.every(n => Number.isSafeInteger(n) && n >= 0)) {
		return [cursor[0], cursor[1]];
	}
}

function parseAction(data: unknown): Action | UploadAction | undefined {
	if (typeof data !== "string" || data.length > FRAME_BYTES || Buffer.byteLength(data) > FRAME_BYTES) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		return undefined;
	}
	if (!isRecord(value) || typeof value.id !== "string") return undefined;
	if (value.type === "installation" && typeof value.executable === "string" && typeof value.launch === "boolean")
		return {
			type: "installation",
			id: value.id,
			request: "",
			executable: value.executable,
			launch: value.launch,
			handoffs: value.handoffs === true,
		};
	if (value.type === "imagechunk") {
		const { id, branch, ticket, offset } = value;
		if (
			typeof branch === "string" &&
			typeof ticket === "string" &&
			/^omp-attachment:[0-9a-f]{64}$/.test(ticket) &&
			typeof offset === "number" &&
			Number.isSafeInteger(offset) &&
			offset >= 0 &&
			value.command === undefined
		)
			return { type: "imagechunk", id, request: "", branch, ticket, offset };
		return undefined;
	}
	if (typeof value.request !== "string") return undefined;
	const { id, request, command } = value;
	if (value.type === "owner_result" || value.type === "owner_ready") {
		const { type, run, event } = value;
		if (typeof run !== "string" || !isRecord(event) || !Array.isArray(event.items) || !Array.isArray(event.rules))
			return;
		return { type, id, request, run, event: event as unknown as OwnerEvent };
	}
	if (value.type === "receipt" && typeof command === "string") return { type: "receipt", id, request, command };
	const action = parseUploadAction(value, id, request) ?? parseFields(value, id, request);
	if (action && command !== undefined) action.command = typeof command === "string" ? command : "";
	return action;
}

function parseFields(
	value: Record<string, unknown>,
	id: string,
	request: string,
): Exclude<Action, OwnerFrame> | undefined {
	const { type, decision, choice, text, revision } = value;
	if (type === "review" && typeof decision === "string") {
		const action = parseReview(value.action);
		if (action) return { type, id, request, decision, action };
	}
	if (type === "launched")
		return {
			type,
			id,
			request,
			session: typeof value.session === "string" ? value.session : undefined,
			error: typeof value.error === "string" ? value.error : undefined,
		};
	if (
		type === "launch" &&
		typeof decision === "string" &&
		typeof text === "string" &&
		typeof choice === "number" &&
		Number.isSafeInteger(choice)
	)
		return { type, id, request, decision, text, choice, settings: value.settings };
	if (type === "agentchat") {
		const { target, version, before } = value;
		const cursor = transcriptCursor(before);
		const query =
			typeof version === "string" && version.length <= 128 && (before === undefined || cursor)
				? { version, before: cursor }
				: undefined;
		return {
			type,
			id,
			request,
			target: typeof target === "string" && target.length <= 128 ? target : undefined,
			query,
		};
	}
	if (
		type === "turns" &&
		typeof revision === "string" &&
		(value.before === undefined || isCompanionTurnId(value.before))
	) {
		return { type, id, request, revision, before: value.before };
	}
	if (type === "control" && typeof revision === "string" && isRecord(value.action)) {
		const { op, target, text: body } = value.action;
		if (op === "editTurn" && isCompanionTurnId(target) && typeof body === "string")
			return { type: "turnControl", id, request, revision, action: { op, target, text: body } };
		if ((op === "rewind" || op === "forkTurn") && isCompanionTurnId(target))
			return { type: "turnControl", id, request, revision, action: { op, target } };
		if (op === "editTurn" || op === "rewind" || op === "forkTurn")
			return { type: "turnControl", id, request, revision };
	}
	if (
		(type === "checkpoint" || type === "sleep") &&
		typeof revision === "string" &&
		typeof value.branch === "string"
	) {
		return { type, id, request, revision, branch: value.branch };
	}
	if (type === "explorer" && typeof value.branch === "string" && typeof value.project === "string") {
		const { query } = value;
		if (!isRecord(query) || query.op !== "changes") return undefined;
		const path = query.path ?? undefined;
		const record = query.record ?? undefined;
		if (path !== undefined && (typeof path !== "string" || path.length > 1024)) return undefined;
		if (record !== undefined && (typeof record !== "string" || record.length > 256 || !path)) return undefined;
		return { type, id, request, branch: value.branch, project: value.project, path, record };
	}
	if (type === "history" && typeof value.branch === "string") {
		const cursor = transcriptCursor(value.before);
		if (cursor) return { type, id, request, branch: value.branch, before: cursor };
	}
	if (type === "control" && typeof revision === "string" && isRecord(value.action)) {
		const { op, target, text: body, policy, key, x, y } = value.action;
		switch (op) {
			case "dialog":
				if (typeof target === "string" && typeof key === "string" && typeof x === "number" && typeof y === "number")
					return { type, id, request, revision, action: { op, target, key, x, y } };
				break;
			case "interrupt":
			case "recall":
			case "shutdown":
				return { type, id, request, revision, action: { op } };
			case "previewQueued":
			case "previewQueuedStream":
			case "recallQueued": {
				const { targets } = value.action;
				if (
					Array.isArray(targets) &&
					targets.length > 0 &&
					targets.length <= QUEUE_TARGET_LIMIT &&
					targets.every(id => typeof id === "string" && id.length > 0 && Buffer.byteLength(id) <= 128) &&
					new Set(targets).size === targets.length
				)
					return {
						type,
						id,
						request,
						revision,
						streamPreview: op === "previewQueuedStream" ? true : undefined,
						queuePreview:
							op === "recallQueued" && typeof value.queuePreview === "string" ? value.queuePreview : undefined,
						action: { op: op === "previewQueuedStream" ? "previewQueued" : op, targets },
					};
				break;
			}
			case "cancelQueued":
			case "editQueued":
			case "editQueuedAttached": {
				if (typeof target !== "string" || target.length === 0 || Buffer.byteLength(target) > 128) break;
				if (op === "cancelQueued") return { type, id, request, revision, action: { op, target } };
				if (typeof body !== "string" || Buffer.byteLength(body) > QUEUE_EDIT_BYTES) break;
				const { remove } = value.action;
				if (op === "editQueued") {
					if (remove === undefined) return { type, id, request, revision, action: { op, target, text: body } };
				} else if (
					Array.isArray(remove) &&
					remove.length > 0 &&
					remove.every(i => typeof i === "number" && Number.isSafeInteger(i) && i >= 0) &&
					new Set(remove).size === remove.length
				) {
					return { type, id, request, revision, action: { op, target, text: body, remove } };
				}
				break;
			}
			case "inspect":
			case "stop":
			case "revive":
				if (typeof target === "string") return { type, id, request, revision, action: { op, target } };
				break;
			case "message":
				if (typeof target === "string" && typeof body === "string")
					return { type, id, request, revision, action: { op, target, text: body } };
				break;
			case "effort":
			case "model":
				if (typeof target === "string") return { type, id, request, revision, action: { op, target } };
				break;
			case "goal": {
				const { verb } = value.action;
				if (
					typeof target === "string" &&
					target.length > 0 &&
					Buffer.byteLength(target) <= 128 &&
					Object.keys(value.action).length === 3 &&
					(verb === "set" || verb === "budget" || verb === "pause" || verb === "resume" || verb === "drop")
				) {
					return { type, id, request, revision, action: { op, target, verb } };
				}
				break;
			}
			case "reply":
				if (typeof target === "string" && target.length > 0 && target.length <= 128 && typeof body === "string")
					return { type, id, request, revision, action: { op, target, text: body } };
				break;
			case "immediate":
				if (typeof body === "string" && Object.keys(value.action).length === 2)
					return { type, id, request, revision, action: { op, text: body } };
				break;
			case "steer":
			case "followUp":
				if (typeof body === "string" && !("images" in value.action) && !("files" in value.action))
					return { type, id, request, revision, action: { op, text: body } };
				break;
			case "steerAttached":
			case "followUpAttached":
				if (typeof body === "string")
					return {
						type,
						id,
						request,
						revision,
						action: { op, text: body, images: value.action.images, files: value.action.files },
					};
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
	if (type === "models" && typeof revision === "string") {
		return { type, id, request, revision, catalog: value.catalog === true ? true : undefined };
	}
	if (typeof text === "string" && typeof revision === "string") {
		if (type === "submit") return { type, id, request, text, revision, images: value.images, files: value.files };
		if (type === "complete") return { type, id, request, text, revision };
	}
	if (
		type === "answer" &&
		typeof decision === "string" &&
		(choice === null || (typeof choice === "number" && Number.isSafeInteger(choice)))
	) {
		return { type, id, request, decision, choice, text: typeof text === "string" ? text : undefined };
	}
	return undefined;
}
