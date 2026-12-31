import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CompanionAlerts } from "../src/modes/companion-alerts";
import type { ApprovalReview } from "../src/modes/approval-review";
import type { ReviewSettings } from "../src/modes/approval-policy";
import type { ReviewPolicy } from "../src/modes/companion-reviews";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, ImageContent, Message, ProviderActivity } from "@oh-my-pi/pi-ai";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as natives from "@oh-my-pi/pi-natives";
import { type KeyEvent, signal, UiNode } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { completionsModel, deltaStream } from "../../ai/test/helpers/tai8";
import { AsyncJobManager } from "../src/async/job-manager";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { releaseShellSessions } from "../src/exec/bash-executor";
import { CompanionAgentChat, CompanionBridge, companionOptions } from "../src/modes/companion-bridge";
import { commandOutput, type CommandOutput } from "../src/modes/command-output";
import {
	type CompanionControls,
	type ControlAction,
	type ControlModel,
	type ControlState,
	outputMask,
} from "../src/modes/companion-controls";
import type { CompanionFile } from "../src/modes/companion-files";
import { type Proposal, requestSessionProposal } from "../src/modes/companion-proposals";
import { CompanionReceipts } from "../src/modes/companion-receipts";
import type { CompanionTurns } from "../src/modes/companion-turns";
import { type AttachmentOffer, UPLOAD_CHUNK } from "../src/modes/companion-uploads";
import { BtwController } from "../src/modes/controllers/btw-controller";
import { ExtensionUiController } from "../src/modes/controllers/extension-ui-controller";
import { obfuscateToolResult } from "../src/secrets/message-transform";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { companionCheckpoint } from "../src/session/companion-checkpoint";
import {
	OWNER_RESULT,
	type OwnerAction,
	type OwnerAssignment,
	type OwnerBrief,
	type OwnerEvent,
	type OwnerReceipt,
	OwnerRequestRuntime,
} from "../src/session/owner-requests";
import { PromptScheduler, SCHEDULED_PROMPTS_CUSTOM_TYPE, type SchedulerClock } from "../src/session/scheduled-prompts";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { serializeTitleSlot } from "../src/session/session-title-slot";
import { SHAKE_DELTA_TYPE } from "../src/session/shake-delta";
import { BashTool } from "../src/tools/bash";
import type { TodoPhase } from "../src/tools/details/todo";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "../src/tools/todo";
import { Shell, type OverlayProjection } from "../src/ui/shell/shell";
import { initTheme } from "../src/ui/theme/service";
import { EventBus } from "../src/utils/event-bus";
import { messageTexts, toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";

interface AirProgress {
	phase?: string;
	prefill?: string;
	decode?: string;
}

interface StateFrame {
	type: "state";
	state: {
		session: { id: string; busy: boolean; managed: boolean };
		revision: string;
		receipts?: string;
		commands: string[];
		turns?: boolean;
		branch: string;
		journalRevision?: string;
		cloneCheckpoint?: true;
		sleepCapable?: true;
		starting?: true;
		history: { before: [number, number]; positions: [number, number][] };
		decision?: {
			id: string;
			review?: ApprovalReview;
			launch?: boolean;
			proposal?: Proposal;
			title: string;
			options: string[];
			wait?: string;
			input?: { value: string; multiline: boolean };
			media?: { kind: string; label: string; source: string }[];
		};
		dialog?: { id: string; cols: number; lines: string[]; fallback?: "interactive" | "recovery" };
		notice?: string;
		compactionNotice?: string;
		compactedAt?: number;
		context?: { tokens: number; window: number };
		stream: string;
		commandPreview?: { id: string; command: string; output: string; styledOutput?: string };
		reasoning?: { id: string; text: string; summary: boolean; active: boolean }[];
		providerRows?: StateFrame["state"]["messages"];
		messages: {
			role: string;
			text: string;
			timestamp?: number;
			reasoningText?: string;
			tool?: {
				id: string;
				name: string;
				failed?: boolean;
				target?: string;
				intent?: string;
				todoOp?: string;
				started?: string;
				handoff?: { action: string; requests: { id: string; status?: string }[] };
			};
		}[];
		todos?: {
			name: string;
			tasks: (TodoPhase["tasks"][number] & {
				links?: { registered?: string; starts?: string[]; completed?: string; agents?: string[] };
			})[];
		}[];
		controls?: ControlState & { airProgress?: AirProgress };
	};
}

type Frame =
	| StateFrame
	| { type: "reviewsettings"; id: string; request: string; settings: ReviewSettings }
	| { type: "owner"; id: string; request: string; run: string; action: OwnerAction }
	| { type: "checkpoint"; id: string; request: string; journalRevision?: string }
	| { type: "receipt"; id: string; request: string; command: string; status: string }
	| { type: "history"; messages: StateFrame["state"]["messages"]; history: StateFrame["state"]["history"] }
	| { type: "imagechunk"; ticket: string; offset: number; size: number; mime: string; data: string }
	| { type: "explorer"; request: string; reply: { kind: string; truncated?: boolean } }
	| {
			type: "agentchat";
			id: string;
			request: string;
			target: string;
			version: string;
			messages?: StateFrame["state"]["messages"];
			stream?: string;
			before?: [number, number];
	  }
	| {
			type: "turns";
			id: string;
			request: string;
			items: { id: string; role: string; text: string; editable: boolean; images: number }[];
	  }
	| { type: "forked"; id: string; request: string; session: string }
	| { type: "result"; id: string; request: string; error?: string }
	| { type: "queuepreview"; id: string; request: string; images: Omit<ImageContent, "type">[]; files: CompanionFile[] }
	| { type: "queuepreviewstream"; id: string; request: string; attachments: AttachmentOffer[] }
	| { type: "queuepreviewchunk"; request: string; index: number; offset: number; data: string; error?: string }
	| { type: "uploadack"; request: string; index: number; offset: number; error?: string }
	| { type: "completions"; id: string; request: string; items: string[]; windows?: number[]; airResident?: string[] }
	| {
			type: "stream";
			id: string;
			branch: string;
			stream: string;
			activity?: string;
			airProgress?: AirProgress;
			commandPreview?: StateFrame["state"]["commandPreview"];
			reasoning?: StateFrame["state"]["reasoning"];
			providerRows?: StateFrame["state"]["messages"];
	  };

const pixel: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};

function link(
	submit: (text: string, id: string, images?: ImageContent[], files?: readonly CompanionFile[]) => Promise<void>,
	options: {
		reviews?: ReviewPolicy;
		todos?: () => TodoPhase[];
		history?: () => readonly AgentMessage[];
		receipts?: CompanionReceipts;
		activity?: () => string | undefined;
		airProgressEvents?: EventBus;
		journalRevision?: () => Promise<string | undefined>;
		checkpoint?: () => Promise<string | undefined>;
		changes?: () => Promise<{ edits: []; truncated: boolean }>;
		controls?: CompanionControls;
		mask?: (text: string) => string;
		maskOutput?: (text: string, streaming?: boolean) => string;
		context?: () => StateFrame["state"]["context"];
		compactedAt?: () => number | undefined;
		overlay?: () => OverlayProjection | undefined;
		managedDialog?: () => { owner: object; focus: object | null; projection?: OverlayProjection; cancel(): boolean };
		installation?: (executable: string) => void;
		owner?: () => OwnerRequestRuntime;
		restart?: () => void;
		turns?: CompanionTurns;
		shutdown?: (receipt: () => boolean) => void;
		sleep?: (verify: () => void, receipt: (journalRevision: string) => boolean) => Promise<void>;
		starting?: boolean;
	} = {},
) {
	const { starting, ...host } = options;
	const token = "TestCompanionBearerToken0123456789012345";
	let peer: Bun.ServerWebSocket<undefined> | undefined;
	let frames: Frame[] = [];
	const received: Frame[] = [];
	const transitionViewed = Promise.withResolvers<void>();
	let arrived = Promise.withResolvers<void>();
	const server = Bun.serve<undefined>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (
				new URL(request.url).pathname !== "/v2/bridge" ||
				request.headers.get("origin") !== null ||
				request.headers.get("authorization") !== `Bearer ${token}`
			) {
				return new Response(null, { status: 403 });
			}
			if (!server.upgrade(request)) return new Response(null, { status: 400 });
		},
		websocket: {
			open(socket) {
				peer = socket;
			},
			message(_socket, message) {
				if (typeof message !== "string") throw new Error("Bridge sent a binary frame");
				const frame = JSON.parse(message) as Frame;
				frames.push(frame);
				received.push(frame);
				arrived.resolve();
				arrived = Promise.withResolvers<void>();
			},
		},
	});
	const session = {
		id: "first",
		sessionFile: undefined as string | undefined,
		journalHead: undefined as object | undefined,
		journalPending: false,
		cloneCheckpoint: false,
		project: "/test",
		title: "First session",
		managed: false,
		busy: false,
		terminalOnly: false,
		transitioning: false,
		transcriptEpoch: 0,
		navigation: 0,
		contextUsageRevision: 0,
		contextWindow: undefined as number | undefined,
		messages: [] as AgentMessage[],
		partial: null as AgentMessage | null,
	};
	const commands = ["name"];
	const bridge = new CompanionBridge(
		{ port: server.port!, token },
		{
			view: () => {
				if (session.transitioning) transitionViewed.resolve();
				return session;
			},
			commands: () => commands,
			submit,
			mask: text => text,
			...host,
		},
	);
	bridge.start(starting);
	const next = async <T extends Frame["type"]>(type: T, where?: (frame: Extract<Frame, { type: T }>) => boolean) => {
		while (true) {
			const index = frames.findIndex(
				frame => frame.type === type && (!where || where(frame as Extract<Frame, { type: T }>)),
			);
			if (index !== -1) return frames.splice(index, 1)[0] as Extract<Frame, { type: T }>;
			await arrived.promise;
		}
	};
	return {
		bridge,
		token,
		commands,
		session,
		next,
		received,
		// A transcript update can carry the live preview in a full state instead of a delta.
		async nextPreview(output: string) {
			for (;;) {
				for (const frame of frames) {
					const preview =
						frame.type === "state"
							? frame.state.commandPreview
							: frame.type === "stream"
								? frame.commandPreview
								: undefined;
					if (preview?.output === output) return preview;
				}
				await arrived.promise;
			}
		},
		transitionViewed: transitionViewed.promise,
		send: (action: object) => peer!.send(JSON.stringify(action)),
		update: (event: Extract<AssistantMessageEvent, { partial: AssistantMessage }>) => {
			session.partial = event.partial;
			bridge.onSessionEvent({ type: "message_update", message: event.partial, assistantMessageEvent: event });
		},
		reconnect: () => {
			frames = [];
			peer!.close(1012);
		},
		close: () => {
			bridge.close();
			server.stop(true);
		},
	};
}

it("keeps reviewer discussion and reassessment separate from the one-shot decision", async () => {
	const answers: (number | null)[] = [];
	const settings: ReviewSettings = { revision: "v1", scopes: ["chat"], investigate: true, model: "", rules: [] };
	const snapshot: ApprovalReview = {
		action: "Build",
		purpose: "Verify the change",
		risk: "Unclear target",
		timedOut: true,
		command: "build PRIVATE",
		source: "Antigravity",
		reviewer: "demo/model",
		recommendation: "ask",
		inspected: [],
		instructions: [],
		suggestion: "",
		turns: [],
		busy: false,
		scopes: ["chat"],
		revision: "v1",
	};
	const proceed = Promise.withResolvers<void>();
	const connection = link(
		async () => {
			throw new Error("Unexpected submit");
		},
		{
			mask: text => text.replaceAll("PRIVATE", "masked"),
			reviews: (revision, edit) => {
				if (edit?.op === "add") {
					expect(revision).toBe("v1");
					settings.rules.push({ ...edit, id: "r", enabled: true });
					settings.revision = "v2";
				}
				return settings;
			},
		},
	);
	try {
		const id = (await connection.next("state")).state.session.id;
		const release = connection.bridge.presentDialog({
			title: "Approval requested",
			options: ["Deny", "Allow once"],
			answer: choice => {
				answers.push(choice);
			},
			review: {
				snapshot,
				async discuss(question) {
					await proceed.promise;
					return {
						...snapshot,
						revision: settings.revision,
						timedOut: false,
						recommendation: "allow",
						turns: question ? [{ question, answer: "Only local files." }] : [],
						instructions: settings.rules.map(rule => rule.text),
					};
				},
			},
		});
		const shown = (await connection.next("state", f => !!f.state.decision)).state.decision!;
		expect(shown.review?.command).not.toContain("PRIVATE");
		const frame = { type: "review", id, decision: shown.id };
		expect(shown.review?.timedOut).toBe(true);
		connection.send({ ...frame, request: "retry", action: { op: "retry" } });
		await connection.next("state", f => f.state.decision?.review?.busy === true);
		connection.send({ ...frame, type: "answer", request: "busy", choice: 1 });
		expect((await connection.next("result", f => f.request === "busy")).error).toBeTruthy();
		proceed.resolve();
		expect((await connection.next("result", f => f.request === "retry")).error).toBeUndefined();
		const retried = await connection.next("state", f => f.state.decision?.review?.timedOut === false);
		expect(retried.state.decision?.review?.turns).toEqual([]);
		expect(retried.state.decision?.review?.recommendation).toBe("allow");
		expect(answers).toEqual([]);
		connection.send({ ...frame, request: "stale", action: { op: "retry" } });
		expect((await connection.next("result", f => f.request === "stale")).error).toBeTruthy();
		connection.send({ ...frame, request: "ask", action: { op: "ask", text: "Where does it write?" } });
		expect((await connection.next("result", f => f.request === "ask")).error).toBeUndefined();
		const discussed = (await connection.next("state", f => !!f.state.decision?.review?.turns.length)).state.decision!;
		expect(discussed.id).toBe(shown.id);
		expect(discussed.review?.recommendation).toBe("allow");
		const action = { op: "save", scope: "chat", revision: "v1", text: "Only build locally." };
		connection.send({ ...frame, request: "save", action });
		expect((await connection.next("result", f => f.request === "save")).error).toBeUndefined();
		connection.send({ ...frame, request: "duplicate", action });
		expect((await connection.next("result", f => f.request === "duplicate")).error).toBeTruthy();
		connection.send({ ...frame, request: "rules", decision: "", action: { op: "settings", revision: "" } });
		expect((await connection.next("reviewsettings")).settings.rules.map(rule => rule.text)).toEqual([action.text]);
		expect(answers).toEqual([]);
		connection.send({ ...frame, type: "answer", request: "explicit", choice: 1 });
		expect((await connection.next("result", f => f.request === "explicit")).error).toBeUndefined();
		expect(answers).toEqual([1]);
		release();
	} finally {
		proceed.resolve();
		connection.close();
	}
});

it("does not deliver a pending Explorer read to another branch or start a turn", async () => {
	const reading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let submitted = false;
	let reads = 0;
	const connection = link(
		async () => {
			submitted = true;
		},
		{
			changes: async () => {
				reads++;
				reading.resolve();
				await release.promise;
				return { edits: [], truncated: false };
			},
		},
	);
	try {
		const { branch } = (await connection.next("state")).state;
		const query = {
			type: "explorer",
			id: "first",
			request: "old",
			project: "/test",
			branch,
			query: { op: "changes" },
		};
		connection.send(query);
		await reading.promise;
		connection.session.navigation++;
		release.resolve();
		expect((await connection.next("explorer")).reply.kind).toBe("error");
		connection.bridge.changed();
		const next = (await connection.next("state", f => f.state.branch !== branch)).state;
		connection.send({ ...query, request: "different", branch: next.branch, project: "/other" });
		expect((await connection.next("explorer")).reply.kind).toBe("error");
		connection.send({ ...query, request: "new", branch: next.branch });
		expect((await connection.next("explorer")).reply).toMatchObject({ kind: "changes", truncated: false });
		expect(reads).toBe(2);
		expect(submitted).toBe(false);
	} finally {
		release.resolve();
		connection.close();
	}
});

it("publishes a clone revision only for the still-idle branch whose journal was checked", async () => {
	const stale = Promise.withResolvers<string>();
	const current = Promise.withResolvers<string>();
	let check = stale;
	const connection = link(async () => {}, { journalRevision: () => check.promise });
	try {
		connection.session.sessionFile = "/test/live.jsonl";
		const first = (await connection.next("state")).state;
		expect(first.journalRevision).toBeUndefined();

		check = current;
		connection.session.navigation++;
		connection.bridge.changed();
		const changed = (await connection.next("state", f => f.state.branch !== first.branch)).state;
		expect(changed.journalRevision).toBeUndefined();

		stale.resolve("1:1:1:1:1");
		connection.bridge.notice("New branch");
		const rechecking = (await connection.next("state", f => f.state.notice === "New branch")).state;
		expect(rechecking.journalRevision).toBeUndefined();

		current.resolve("1:2:3:4:5");
		const verified = (await connection.next("state", f => f.state.journalRevision !== undefined)).state;
		expect(verified.branch).toBe(changed.branch);
		expect(verified.journalRevision).toBe("1:2:3:4:5");

		// Journal-only edits can leave the live branch and run unchanged.
		check = Promise.withResolvers<string>();
		connection.session.journalHead = {};
		connection.bridge.changed();
		const withdrawn = (await connection.next("state", f => f.state.journalRevision === undefined)).state;
		expect(withdrawn.branch).toBe(verified.branch);
		expect(withdrawn.revision).not.toBe(verified.revision);
		check.resolve("1:2:4:5:6");
		const updated = (await connection.next("state", f => f.state.journalRevision === "1:2:4:5:6")).state;
		expect(updated.revision).not.toBe(verified.revision);

		check = Promise.withResolvers<string>();
		connection.reconnect();
		expect((await connection.next("state")).state.journalRevision).toBeUndefined();
		check.resolve("1:3:4:5:6");
		const reconnected = (await connection.next("state", f => f.state.journalRevision !== undefined)).state;
		expect(reconnected.revision).not.toBe(updated.revision);

		connection.session.journalPending = true;
		connection.bridge.changed();
		const naming = (await connection.next("state", f => !f.state.journalRevision)).state;
		expect(naming.session.busy).toBe(false);
		check = Promise.withResolvers<string>();
		connection.session.journalPending = false;
		connection.bridge.changed();
		check.resolve("1:3:5:6:7");
		expect((await connection.next("state", f => !!f.state.journalRevision)).state.journalRevision).toBe("1:3:5:6:7");

		connection.session.busy = true;
		connection.bridge.changed();
		expect((await connection.next("state", f => f.state.session.busy)).state.journalRevision).toBeUndefined();
	} finally {
		connection.close();
	}
});

it("checks the saved journal on demand while submit is running and repairs unfinished calls only in the copy", async () => {
	using dir = TempDir.createSync("companion-checkpoint-");
	const cwd = fs.realpathSync(dir.path());
	const storage = new FileSessionStorage(cwd);
	const source = path.join(cwd, "source.jsonl");
	const saved = Bun.file(source);
	const timestamp = new Date(0).toISOString();
	const user = { role: "user", content: "Run the tool", timestamp: 0 };
	const assistant = {
		...assistantMessage([{ type: "toolCall", id: "pending", name: "bash", arguments: { command: "echo example" } }]),
		stopReason: "toolUse",
	};
	await Bun.write(
		source,
		[
			{ type: "session", version: CURRENT_SESSION_VERSION, id: "first", cwd, timestamp },
			{ type: "message", id: "user", parentId: null, timestamp, message: user },
			{ type: "message", id: "assistant", parentId: "user", timestamp, message: assistant },
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join(""),
	);
	const manager = await SessionManager.open(source, cwd, storage, { suppressBreadcrumb: true });
	const finish = Promise.withResolvers<void>();
	let checks = 0;
	const connection = link(
		async () => {
			connection.session.busy = true;
			connection.session.sessionFile = source;
			connection.session.journalHead = manager.getEntriesView().at(-1);
			connection.session.cloneCheckpoint = manager.canVerifyLocalJournal();
			await finish.promise;
		},
		{
			checkpoint: () => {
				checks++;
				return companionCheckpoint(manager);
			},
		},
	);
	try {
		const before = await saved.text();
		const { state: idle } = await connection.next("state");
		expect(idle.cloneCheckpoint).toBeUndefined();
		connection.send({
			type: "submit",
			id: idle.session.id,
			request: "submit",
			text: user.content,
			revision: idle.revision,
		});
		const { state: active } = await connection.next("state", frame => frame.state.session.busy);
		expect(active.cloneCheckpoint).toBe(true);
		expect(active.journalRevision).toBeUndefined();
		const partial = assistantMessage([{ type: "text", text: "Still working" }]);
		connection.update({ type: "text_delta", contentIndex: 0, delta: "Still working", partial });
		await connection.next("stream", frame => frame.stream === "Still working");
		expect(checks).toBe(0);

		connection.send({
			type: "checkpoint",
			id: active.session.id,
			request: "copy",
			revision: active.revision,
			branch: active.branch,
		});
		const { dev, ino, size } = fs.statSync(source, { bigint: true });
		expect(await connection.next("checkpoint")).toEqual({
			type: "checkpoint",
			id: active.session.id,
			request: "copy",
			journalRevision: `snapshot:${dev}:${ino}:${size}:${new Bun.CryptoHasher("sha256").update(before).digest("hex")}`,
		});
		expect(checks).toBe(1);
		expect(connection.received.some(frame => frame.type === "result" && frame.request === "submit")).toBe(false);

		connection.bridge.notice("Still active");
		const { state: refreshed } = await connection.next("state", frame => frame.state.notice === "Still active");
		expect(refreshed.revision).toBe(active.revision);
		expect(refreshed.journalRevision).toBeUndefined();

		const clone = await SessionManager.forkFrom(source, cwd, cwd, storage, {
			suppressBreadcrumb: true,
			copyArtifacts: false,
			repairInterruptedTail: true,
		});
		try {
			expect(clone.getBranch().at(-1)).toMatchObject({
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "pending",
					isError: true,
					content: [{ type: "text", text: expect.stringContaining("outcome is unknown") }],
				},
			});
		} finally {
			await clone.close();
		}
		expect(await saved.text()).toBe(before);
		finish.resolve();
		expect((await connection.next("result", frame => frame.request === "submit")).error).toBeUndefined();
	} finally {
		finish.resolve();
		connection.close();
		await manager.close();
	}
});

it("returns the requested prefix even when the journal grows and the active run ends before verification", async () => {
	using dir = TempDir.createSync("companion-checkpoint-growth-");
	const cwd = fs.realpathSync(dir.path());
	const source = path.join(cwd, "source.jsonl");
	const timestamp = new Date(0).toISOString();
	const before =
		serializeTitleSlot({ title: "Déjà vu", source: "user", updatedAt: timestamp }) +
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "first", cwd, timestamp })}\n` +
		`${JSON.stringify({
			type: "message",
			id: "user",
			parentId: null,
			timestamp,
			message: { role: "user", content: "Continue after this ✨", timestamp: 0 },
		})}\n`;
	await Bun.write(source, before);
	const manager = await SessionManager.open(source, cwd, new FileSessionStorage(cwd), { suppressBreadcrumb: true });
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const flush = manager.flush.bind(manager);
	const pendingFlush = spyOn(manager, "flush").mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		await flush();
	});
	const connection = link(async () => {}, { checkpoint: () => companionCheckpoint(manager) });
	try {
		connection.session.sessionFile = source;
		connection.session.journalHead = manager.getEntriesView().at(-1);
		connection.session.cloneCheckpoint = true;
		connection.session.busy = true;
		const { state: active } = await connection.next("state", frame => frame.state.cloneCheckpoint === true);
		connection.send({
			type: "checkpoint",
			id: active.session.id,
			request: "prefix",
			revision: active.revision,
			branch: active.branch,
		});
		await started.promise;

		manager.appendMessage({ role: "user", content: "Outside the checkpoint", timestamp: 1 });
		connection.session.journalHead = manager.getEntriesView().at(-1);
		connection.session.cloneCheckpoint = false;
		connection.session.busy = false;
		connection.bridge.onSessionEvent({ type: "agent_end", messages: [] });
		connection.bridge.changed();
		await connection.next("state", frame => frame.state.revision !== active.revision && !frame.state.session.busy);

		release.resolve();
		const { dev, ino } = fs.statSync(source, { bigint: true });
		expect(await connection.next("checkpoint")).toEqual({
			type: "checkpoint",
			id: active.session.id,
			request: "prefix",
			journalRevision: `snapshot:${dev}:${ino}:${Buffer.byteLength(before)}:${new Bun.CryptoHasher("sha256")
				.update(before)
				.digest("hex")}`,
		});
		expect(await Bun.file(source).text()).toContain("Outside the checkpoint");
	} finally {
		release.resolve();
		connection.close();
		pendingFlush.mockRestore();
		await manager.close();
	}
});

it("refuses an incomplete, mismatched, linked or replaced journal prefix", async () => {
	using dir = TempDir.createSync("companion-checkpoint-invalid-");
	const cwd = fs.realpathSync(dir.path());
	const source = path.join(cwd, "source.jsonl");
	const timestamp = new Date(0).toISOString();
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id: "first", cwd, timestamp };
	const entry = {
		type: "message",
		id: "user",
		parentId: null,
		timestamp,
		message: { role: "user", content: "The selected branch", timestamp: 0 },
	};
	const before = `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
	await Bun.write(source, before);
	const manager = await SessionManager.open(source, cwd, new FileSessionStorage(cwd), { suppressBreadcrumb: true });
	try {
		await Bun.write(source, before.slice(0, -1));
		expect(await companionCheckpoint(manager)).toBeUndefined();

		await Bun.write(source, `${JSON.stringify(header)}\n${JSON.stringify({ ...entry, parentId: "other" })}\n`);
		expect(await companionCheckpoint(manager)).toBeUndefined();

		await Bun.write(source, before);
		const alternate = path.join(cwd, "alternate.jsonl");
		await fs.promises.link(source, alternate);
		expect(await companionCheckpoint(manager)).toBeUndefined();
		await fs.promises.unlink(alternate);

		await Bun.write(alternate, before);
		const flush = manager.flush.bind(manager);
		const replaceDuringFlush = spyOn(manager, "flush").mockImplementationOnce(async () => {
			await fs.promises.rename(alternate, source);
			await flush();
		});
		try {
			expect(await companionCheckpoint(manager)).toBeUndefined();
		} finally {
			replaceDuringFlush.mockRestore();
		}
	} finally {
		await manager.close();
	}
});

it("delivers a pending scheduled prompt only on the original, not on a reopened Companion copy", async () => {
	using dir = TempDir.createSync("companion-schedule-");
	const cwd = fs.realpathSync(dir.path());
	const storage = new FileSessionStorage(cwd);
	const source = path.join(cwd, "source.jsonl");
	const destination = path.join(cwd, "copy.jsonl");
	const original = await SessionManager.open(source, cwd, storage, { initialCwd: cwd, suppressBreadcrumb: true });
	let now = 0;
	const timers = new Set<{ at: number; fire: () => void }>();
	const clock: SchedulerClock = {
		now: () => now,
		setTimer(fire, delayMs) {
			const timer = { at: now + delayMs, fire };
			timers.add(timer);
			return () => timers.delete(timer);
		},
	};
	const delivered: Array<{ session: string; text: string }> = [];
	const schedulerFor = (manager: SessionManager) =>
		new PromptScheduler({
			clock,
			entries: () => manager.getEntriesView(),
			persist: data => manager.appendCustomEntry(SCHEDULED_PROMPTS_CUSTOM_TYPE, data),
			deliver: async ({ text }) => {
				delivered.push({ session: manager.getSessionId(), text });
				return "done";
			},
		});

	const scheduled = schedulerFor(original);
	try {
		original.appendMessage({ role: "user", content: "Keep this conversation", timestamp: now });
		scheduled.add("Send only from the original", 1000);
		const leaf = original.appendMessage({ role: "user", content: "Fork through here", timestamp: now });
		scheduled.start();
		await original.ensureOnDisk();
		const saved = Bun.file(source);
		const before = await saved.text();
		const clone = await SessionManager.forkFrom(source, cwd, cwd, storage, {
			sessionFile: destination,
			copyArtifacts: false,
			suppressBreadcrumb: true,
			repairInterruptedTail: true,
			resetScheduledPrompts: true,
		});
		await clone.close();
		expect(await saved.text()).toBe(before);

		const reopened = await SessionManager.open(destination, cwd, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		const copiedSchedule = schedulerFor(reopened);
		try {
			copiedSchedule.start();
			expect(copiedSchedule.prompts).toEqual([]);
			reopened.createBranchedSession(leaf);
			copiedSchedule.reload();
			now = 1000;
			for (const timer of timers) {
				if (timer.at <= now && timers.delete(timer)) timer.fire();
			}
			expect(delivered).toEqual([{ session: original.getSessionId(), text: "Send only from the original" }]);
		} finally {
			copiedSchedule.stop();
			await reopened.close();
		}
	} finally {
		scheduled.stop();
		await original.close();
	}
});

it("refuses checkpoints for missing, changed or unverified journals without a stamp", async () => {
	let result = Promise.withResolvers<string | undefined>();
	let started = Promise.withResolvers<void>();
	let checks = 0;
	const connection = link(async () => {}, {
		checkpoint: () => {
			checks++;
			started.resolve();
			return result.promise;
		},
	});
	try {
		connection.session.busy = true;
		connection.session.cloneCheckpoint = true;
		const { state: unsaved } = await connection.next("state");
		expect(unsaved.cloneCheckpoint).toBeUndefined();
		const send = (request: string, revision: string, branch: string) =>
			connection.send({ type: "checkpoint", id: "first", request, revision, branch });
		send("unsaved", unsaved.revision, unsaved.branch);
		expect(await connection.next("checkpoint")).toEqual({ type: "checkpoint", id: "first", request: "unsaved" });

		connection.session.sessionFile = "/test/live.jsonl";
		connection.bridge.changed();
		const {
			state: { revision, branch },
		} = await connection.next("state", frame => frame.state.cloneCheckpoint === true);
		for (const [request, r, b] of [
			["stale revision", "old", branch],
			["stale branch", revision, "old"],
		]) {
			send(request, r, b);
			expect(await connection.next("checkpoint")).toEqual({ type: "checkpoint", id: "first", request });
		}
		connection.session.transitioning = true;
		send("transition", revision, branch);
		expect(await connection.next("checkpoint")).toEqual({ type: "checkpoint", id: "first", request: "transition" });
		connection.session.transitioning = false;
		expect(checks).toBe(0);

		const snapshot = `snapshot:1:2:3:${"f".repeat(64)}`;
		send("changed branch", revision, branch);
		await started.promise;
		connection.session.navigation++;
		result.resolve(snapshot);
		expect(await connection.next("checkpoint")).toEqual({
			type: "checkpoint",
			id: "first",
			request: "changed branch",
		});

		result = Promise.withResolvers<string | undefined>();
		started = Promise.withResolvers<void>();
		connection.bridge.changed();
		const { state: current } = await connection.next("state", frame => frame.state.branch !== branch);
		send("changed source", current.revision, current.branch);
		await started.promise;
		connection.session.sessionFile = "/test/other.jsonl";
		result.resolve(snapshot);
		expect(await connection.next("checkpoint")).toEqual({
			type: "checkpoint",
			id: "first",
			request: "changed source",
		});

		result = Promise.withResolvers<string | undefined>();
		started = Promise.withResolvers<void>();
		send("unverified", current.revision, current.branch);
		await started.promise;
		result.reject(new Error("private persistence failure"));
		expect(await connection.next("checkpoint")).toEqual({
			type: "checkpoint",
			id: "first",
			request: "unverified",
		});
	} finally {
		result.resolve(undefined);
		connection.close();
	}
});

it("does not send a late checkpoint result to a replacement socket", async () => {
	const started = Promise.withResolvers<void>();
	const oldProof = Promise.withResolvers<string>();
	const oldSnapshot = `snapshot:1:2:3:${"a".repeat(64)}`;
	const newSnapshot = `snapshot:1:2:4:${"b".repeat(64)}`;
	let checks = 0;
	const connection = link(async () => {}, {
		checkpoint: async () => {
			if (++checks === 1) {
				started.resolve();
				return oldProof.promise;
			}
			return newSnapshot;
		},
	});
	try {
		connection.session.busy = true;
		connection.session.cloneCheckpoint = true;
		connection.session.sessionFile = "/test/live.jsonl";
		const { state } = await connection.next("state");
		connection.send({
			type: "checkpoint",
			id: "first",
			request: "old",
			revision: state.revision,
			branch: state.branch,
		});
		await started.promise;
		connection.reconnect();
		const { state: current } = await connection.next("state");
		connection.send({
			type: "checkpoint",
			id: "first",
			request: "new",
			revision: current.revision,
			branch: current.branch,
		});
		expect(await connection.next("checkpoint")).toEqual({
			type: "checkpoint",
			id: "first",
			request: "new",
			journalRevision: newSnapshot,
		});
		oldProof.resolve(oldSnapshot);
		connection.bridge.notice("Reconnected");
		await connection.next("state", frame => frame.state.notice === "Reconnected");
		expect(connection.received.some(frame => frame.type === "checkpoint" && frame.request === "old")).toBe(false);
	} finally {
		oldProof.resolve(oldSnapshot);
		connection.close();
	}
});

it("records admission before dispatch, rejects changed input and recovers a settled upload after restart", async () => {
	using dir = TempDir.createSync("companion-receipts-");
	const receipts = new CompanionReceipts(dir.path());
	const command = `${receipts.scope}:${crypto.randomUUID()}`;
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	let calls = 0;
	const controls: CompanionControls = {
		snapshot: () => ({ running: false, queue: [], agents: [], images: true, files: true }),
		async execute() {
			calls++;
		},
		dispose() {},
	};
	const connection = link(
		async () => {
			calls++;
			started.resolve();
			await finish.promise;
		},
		{ receipts, controls },
	);
	const fields = {
		type: "submit",
		id: "first",
		text: "private synthetic input",
		command,
		images: [pixel],
		files: [{ name: "a", data: "YQ==" }],
	};
	const { revision } = (await connection.next("state")).state;
	try {
		connection.send({ ...fields, revision, request: "original" });
		await started.promise;
		const other = new CompanionReceipts(dir.path());
		try {
			expect(other.lookup(command, connection.session)).toBe("unknown");
		} finally {
			other.close();
		}
		connection.send({ type: "receipt", id: "first", command, request: "lookup" });
		expect((await connection.next("receipt")).status).toBe("admitted");
		connection.send({ ...fields, revision, request: "concurrent" });
		expect((await connection.next("result")).error).toMatch(/already received/);
		finish.resolve();
		expect((await connection.next("result", f => f.request === "original")).error).toBeUndefined();
	} finally {
		finish.resolve();
		connection.close();
	}
	const restored = link(
		async () => {
			calls++;
		},
		{ receipts: new CompanionReceipts(dir.path()), controls },
	);
	try {
		const state = (await restored.next("state")).state;
		expect(state.receipts).toBe(receipts.scope);
		restored.send({ type: "receipt", id: "first", command, request: "after" });
		expect((await restored.next("receipt")).status).toBe("settled");
		restored.send({ ...fields, revision, request: "retry" });
		expect((await restored.next("result")).error).toBeUndefined();
		for (const change of [
			{ text: "different" },
			{ images: [] },
			{ files: [{ name: "b", data: "YQ==" }] },
			{ files: [{ name: "a", data: "Yg==" }] },
			{ type: "control", action: { op: "steer", text: fields.text } },
		]) {
			restored.send({ ...fields, ...change, revision: state.revision, request: crypto.randomUUID() });
			expect((await restored.next("result")).error).toMatch(/different submission/);
		}
		restored.session.project = "/another";
		restored.send({ type: "receipt", id: "first", command, request: "another" });
		expect((await restored.next("receipt")).status).toBe("unknown");
		expect(calls).toBe(1);
	} finally {
		restored.close();
	}
});

it("never replays interrupted input, even with an empty transcript or a replacement journal", async () => {
	using dir = TempDir.createSync("companion-interrupt-");
	const owner = { id: "session", project: "/workspace", sessionFile: "/store/one" };
	const input = { op: "message", target: "worker", text: "continue" };
	const first = new CompanionReceipts(dir.path());
	const id = `${first.scope}:${crypto.randomUUID()}`;
	const admission = first.prepare(id, owner, input);
	if (typeof admission === "string") throw new Error("Expected a fresh command");
	admission.admit();
	first.close();

	const second = new CompanionReceipts(dir.path());
	const replacement = new CompanionReceipts(dir.join("replacement"));
	try {
		expect(second.lookup(id, owner)).toBe("unknown");
		expect(second.prepare(id, owner, input)).toBe("unknown");
		expect(() => second.prepare(id, owner, { ...input, target: "other" })).toThrow(/different submission/);
		expect(() => second.prepare(id, owner, { ...input, op: "followUp" })).toThrow(/different submission/);
		expect(() => second.prepare(id, { ...owner, id: "other" }, input)).toThrow(/different submission/);
		expect(second.lookup(id, { ...owner, sessionFile: "/store/two" })).toBe("unknown");
		expect(replacement.lookup(id, owner)).toBe("unknown");
		expect(() => replacement.prepare(id, owner, input)).toThrow();
	} finally {
		second.close();
		replacement.close();
	}
});

it("does not dispatch without a durable record and does not repeat failed input", async () => {
	using dir = TempDir.createSync("companion-unavailable-");
	let calls = 0;
	const send = async () => {
		calls++;
		throw new Error("synthetic refusal");
	};
	for (const root of [dir.path(), dir.join("receipts.sqlite")]) {
		const connection = link(send, { receipts: new CompanionReceipts(root) });
		try {
			const { revision, receipts } = (await connection.next("state")).state;
			const command = `${receipts}:${crypto.randomUUID()}`;
			const fields = { id: "first", command, type: "submit", text: "try", revision };
			for (const request of ["start", "repeat"]) {
				connection.send({ ...fields, request });
				expect((await connection.next("result")).error).toBeDefined();
			}
			connection.send({ id: "first", type: "receipt", command, request: "lookup" });
			expect((await connection.next("receipt")).status).toBe(root === dir.path() ? "failed" : "unknown");
			expect(calls).toBe(1);
		} finally {
			connection.close();
		}
	}
});

it("receipts an idle managed shutdown, but rejects stale, busy, and ordinary sessions", async () => {
	let closing = false;
	const connection = link(async () => {}, {
		controls: {
			snapshot: () => ({ running: false, queue: [], agents: [] }),
			async execute() {
				throw new Error("Shutdown must not dispatch an agent action");
			},
			dispose() {},
		},
		shutdown(receipt) {
			if (!receipt()) throw new Error("The receipt was not sent");
			closing = true;
			connection.bridge.close();
		},
	});
	try {
		const ordinary = (await connection.next("state")).state;
		expect(ordinary.session.managed).toBe(false);
		const shutdown = (request: string, revision: string) => {
			connection.send({ type: "control", action: { op: "shutdown" }, id: "first", request, revision });
			return connection.next("result", frame => frame.request === request);
		};
		expect((await shutdown("ordinary", ordinary.revision)).error).toMatch(/not started by Companion/i);

		connection.session.managed = true;
		connection.session.navigation++;
		connection.bridge.changed();
		const managed = (await connection.next("state", frame => frame.state.session.managed)).state;
		expect((await shutdown("stale", ordinary.revision)).error).toMatch(/session changed/i);

		// The published state is idle. The terminal starts working before it receives the click.
		connection.session.busy = true;
		expect((await shutdown("busy", managed.revision)).error).toMatch(/busy/i);
		expect(closing).toBe(false);

		connection.session.busy = false;
		expect(await shutdown("close", managed.revision)).toEqual({ type: "result", id: "first", request: "close" });
		expect(closing).toBe(true);
	} finally {
		connection.close();
	}
});

it("distinguishes managed startup from actual work in bridge state", async () => {
	const connection = link(async () => {}, { starting: true });
	try {
		expect((await connection.next("state")).state.starting).toBeUndefined();
		connection.session.managed = true;
		connection.bridge.changed();
		const starting = (await connection.next("state", frame => frame.state.session.managed)).state;
		expect(starting.session.busy).toBe(true);
		expect(starting.starting).toBe(true);

		connection.session.busy = true;
		connection.bridge.ready();
		const working = (await connection.next("state", frame => frame.state.revision !== starting.revision)).state;
		expect(working.session.busy).toBe(true);
		expect(working.starting).toBeUndefined();

		connection.session.busy = false;
		connection.bridge.changed();
		expect((await connection.next("state", frame => !frame.state.session.busy)).state.starting).toBeUndefined();
	} finally {
		connection.close();
	}
});

it("authorizes bridge-only idle suspension against the current managed session and revision", async () => {
	const preparing = Promise.withResolvers<void>();
	const checkpoint = Promise.withResolvers<void>();
	let closing = false;
	let submissions = 0;
	const connection = link(
		async () => {
			submissions++;
		},
		{
			journalRevision: async () => "verified journal",
			sleep: async (_verify, receipt) => {
				preparing.resolve();
				await checkpoint.promise;
				closing = receipt("verified journal");
			},
		},
	);
	try {
		const ordinary = (await connection.next("state")).state;
		expect(ordinary.sleepCapable).toBeUndefined();
		const sleep = (
			request: string,
			{ branch, revision }: StateFrame["state"],
			extra?: { id?: string; branch?: string; revision?: string; command?: string },
		) => {
			connection.send({ type: "sleep", id: "first", request, branch, revision, ...extra });
			return connection.next("result", frame => frame.request === request);
		};
		expect((await sleep("not-managed", ordinary)).error).toMatch(/does not support/i);

		connection.session.managed = true;
		connection.session.sessionFile = "/test/first.jsonl";
		connection.bridge.changed();
		const idle = (await connection.next("state", frame => frame.state.journalRevision === "verified journal")).state;
		expect(idle.sleepCapable).toBe(true);
		expect((await sleep("another-session", idle, { id: "second" })).error).toMatch(/session changed/i);
		expect((await sleep("another-branch", idle, { branch: "other" })).error).toMatch(/session changed/i);
		expect((await sleep("another-revision", idle, { revision: "old" })).error).toMatch(/session changed/i);
		expect((await sleep("client-command", idle, { command: "client" })).error).toBeDefined();

		connection.session.busy = true;
		expect((await sleep("busy", idle)).error).toMatch(/not idle/i);
		connection.session.busy = false;

		const racing = sleep("racing", idle);
		await preparing.promise;
		expect((await sleep("duplicate", idle)).error).toMatch(/already pending/i);
		connection.send({ type: "submit", id: "first", request: "prompt", revision: idle.revision, text: "New work" });
		expect((await connection.next("result", frame => frame.request === "prompt")).error).toBeUndefined();
		expect(submissions).toBe(1);
		checkpoint.resolve();
		expect((await racing).error).toMatch(/session changed/i);
		expect(closing).toBe(false);

		const current = (
			await connection.next(
				"state",
				frame => frame.state.revision !== idle.revision && !!frame.state.journalRevision,
			)
		).state;
		expect(await sleep("accepted", current)).toEqual({ type: "result", id: "first", request: "accepted" });
		expect(closing).toBe(true);
	} finally {
		checkpoint.resolve();
		connection.close();
	}
});

it.each(["closed", "failed"] as const)("does not suspend when the idle suspension receipt is %s", async failure => {
	const preparing = Promise.withResolvers<void>();
	const checkpoint = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	let closing = false;
	const connection = link(async () => {}, {
		journalRevision: async () => "verified journal",
		sleep: async (_verify, receipt) => {
			preparing.resolve();
			try {
				await checkpoint.promise;
				closing = receipt("verified journal");
			} finally {
				finished.resolve();
			}
		},
	});
	const send = WebSocket.prototype.send;
	const failReceipt =
		failure === "failed"
			? spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
					if (data === '{"type":"result","id":"first","request":"sleep"}') throw new Error("Link write failed");
					send.call(this, data);
				})
			: undefined;
	try {
		connection.session.managed = true;
		connection.session.sessionFile = "/test/first.jsonl";
		const { revision, branch } = (await connection.next("state", frame => !!frame.state.journalRevision)).state;
		connection.send({ type: "sleep", id: "first", request: "sleep", revision, branch });
		await preparing.promise;
		if (failure === "closed") {
			connection.reconnect();
			await connection.next("state");
		}
		checkpoint.resolve();
		await finished.promise;
		expect(closing).toBe(false);
		expect(connection.received.some(frame => frame.type === "result" && frame.request === "sleep")).toBe(false);
	} finally {
		checkpoint.resolve();
		failReceipt?.mockRestore();
		connection.close();
	}
});

function linkedTodoResult(id: string, details: unknown, toolName = "todo", isError = false) {
	return {
		role: "toolResult" as const,
		toolCallId: id,
		toolName,
		content: [{ type: "text" as const, text: "Tool output" }],
		details,
		isError,
		timestamp: 100,
	};
}

it("links root todos to committed history, including repeated explicit starts outside the latest page", async () => {
	const content = "Check MASKED_WORK";
	const phase = "Review";
	const list = (status: TodoPhase["tasks"][number]["status"]): TodoPhase[] => [
		{
			name: phase,
			tasks: [
				{ content, status },
				{ content: "Roll out", status: status === "completed" ? "in_progress" : "pending" },
			],
		},
	];
	const active = list("in_progress");
	const completed = list("completed");
	const assignment = { phase, content, agentId: "raw-child-ref" };
	const journal: SessionEntry[] = [];
	const transcript: AgentMessage[] = [];
	const add = (message: AgentMessage) => {
		journal.push({
			type: "message",
			id: `entry-${journal.length}`,
			parentId: journal.at(-1)?.id ?? null,
			timestamp: new Date(100).toISOString(),
			message,
		});
		transcript.push(message);
	};
	add(linkedTodoResult("register", { op: "init", phases: active }));
	add(linkedTodoResult("start-1", { op: "start", phases: active }));
	add(linkedTodoResult("start-2", { op: "start", phases: active }));
	add(linkedTodoResult("duplicated", { op: "start", phases: active }));
	add(linkedTodoResult("duplicated", {}, "read"));
	add(linkedTodoResult("start-failed", { op: "start", phases: active }, "todo", true));
	add(linkedTodoResult("start-refused", { op: "start", phases: active, uncommitted: "refused" }));
	add(linkedTodoResult("view", { op: "view", phases: [] }));
	add(
		linkedTodoResult(
			"assign",
			{ todoAssignments: [assignment, { ...assignment, content: "Roll", agentId: "raw-imprecise-child" }] },
			"task",
		),
	);
	add(
		linkedTodoResult(
			"assign-failed",
			{ todoAssignments: [{ ...assignment, agentId: "raw-failed-child" }] },
			"task",
			true,
		),
	);
	add(linkedTodoResult("completed", { op: "done", phases: completed, completedTasks: [{ phase, content }] }));
	for (let index = 0; index < 200; index++) {
		add({ role: "user", content: `Prompt ${index}`, timestamp: index });
	}
	let phases = completed;
	let reads = 0;
	const connection = link(async () => {}, {
		todos: () => phases,
		history: () => {
			reads++;
			return transcript;
		},
		mask: text => text.replaceAll("MASKED_WORK", "[masked]"),
		controls: {
			snapshot: () => ({
				running: false,
				queue: [],
				agents: [
					{
						id: "opaque-child",
						label: "Reviewer",
						status: "parked",
						canMessage: true,
						canStop: false,
						canRevive: true,
					},
				],
			}),
			todoBranch: () => journal,
			todoAgentIdentity: id => `opaque-${id === assignment.agentId ? "child" : "wrong"}`,
			async execute() {},
			dispose() {},
		},
	});
	try {
		connection.session.messages = [
			...transcript,
			linkedTodoResult("start-uncommitted", { op: "start", phases: active }),
		];
		const { state } = await connection.next("state");
		expect(state.todos?.[0]?.tasks).toEqual([
			{
				content: "Check [masked]",
				status: "completed",
				links: {
					registered: "register",
					starts: ["start-1", "start-2"],
					completed: "completed",
					agents: ["opaque-child"],
				},
			},
			{ content: "Roll out", status: "in_progress", links: { registered: "register" } },
		]);
		expect(JSON.stringify(state)).not.toMatch(/raw-child-ref|opaque-wrong|start-uncommitted/);
		const originalReads = reads;
		connection.session.partial = assistantMessage([{ type: "text", text: "Working" }]);
		connection.bridge.changed();
		await connection.next("stream", frame => frame.stream === "Working");
		expect(reads).toBe(originalReads);

		connection.send({
			type: "history",
			id: "first",
			request: "todo-history",
			branch: state.branch,
			before: state.history.before,
		});
		const older = await connection.next("history");
		expect(
			older.messages.flatMap(row => (row.tool?.todoOp ? [[row.tool.id, row.tool.todoOp, row.tool.started]] : [])),
		).toEqual([
			["register", "init", undefined],
			["start-1", "start", "Check [masked]"],
			["start-2", "start", "Check [masked]"],
			["duplicated", "start", "Check [masked]"],
			["completed", "done", undefined],
		]);

		// A terminal edit can remove and recreate the label without a transcript row.
		for (const next of [[], completed]) {
			journal.push({
				type: "custom",
				id: `entry-${journal.length}`,
				parentId: journal.at(-1)?.id ?? null,
				timestamp: new Date(100).toISOString(),
				customType: USER_TODO_EDIT_CUSTOM_TYPE,
				data: { phases: next },
			});
		}
		connection.bridge.changed();
		const edited = await connection.next("state");
		expect(edited.state.todos?.[0]?.tasks[0]?.links).toBeUndefined();

		phases = [...completed, { name: "New", tasks: [{ content: "New item", status: "pending" }] }];
		add(linkedTodoResult("fresh-append", { op: "append", phases }));
		connection.session.messages = [...transcript];
		connection.bridge.changed();
		const appended = await connection.next("state");
		expect(appended.state.todos?.[1]?.tasks[0]?.links).toEqual({ registered: "fresh-append" });
		add(linkedTodoResult("reset", { op: "init", phases: active }));
		phases = active;
		connection.session.messages = [...transcript];
		connection.bridge.changed();
		const replaced = await connection.next("state");
		expect(replaced.state.todos?.[0]?.tasks[0]?.links).toEqual({ registered: "reset" });
	} finally {
		connection.close();
	}
});

it("keeps successful siblings of a failed task batch and resolves nested assignments only on the parent", async () => {
	const phases: TodoPhase[] = [{ name: "Build", tasks: [{ content: "Ship", status: "in_progress" }] }];
	const messages = [
		linkedTodoResult("init", { op: "init", phases }),
		linkedTodoResult(
			"batch",
			{
				results: [
					{ id: "ok", exitCode: 0 },
					{ id: "failed", exitCode: 1 },
				],
				todoAssignments: [{ phase: "Build", content: "Ship", agentId: "ok" }],
			},
			"task",
			true,
		),
		linkedTodoResult(
			"mixed",
			{
				results: [],
				progress: [{ id: "background", status: "running" }],
				todoAssignments: [{ phase: "Build", content: "Ship", agentId: "background" }],
			},
			"task",
			true,
		),
	];
	const source = { messages, partial: null, details: { todos: phases }, mask: (s: string) => s };
	const worker = new CompanionAgentChat();
	const parent = new CompanionAgentChat();
	let active = true;
	const lookup = (id: string, time: number, call: string) =>
		active && time === 100 && ((id === "ok" && call === "batch") || (id === "background" && call === "mixed"))
			? `target-${call}`
			: undefined;
	const remote = {
		remote: async (query: { version: string }) => worker.read(query, source, undefined, true),
		mask: source.mask,
		todoAgentIdentity: lookup,
	};
	const local = new CompanionAgentChat().read({ version: "" }, { ...source, todoAgentIdentity: lookup });
	const first = await parent.readRemote({ version: "" }, remote, "token");
	active = false;
	const replaced = await parent.readRemote({ version: first.version }, remote, "token");
	for (const page of [first, local]) {
		expect(page.details?.todos?.[0]?.tasks[0]?.links?.agents).toEqual(["target-batch", "target-mixed"]);
		expect(JSON.stringify(page)).not.toContain("background");
	}
	expect(replaced.details?.todos?.[0]?.tasks[0]?.links).toEqual({ registered: "init" });
});

it("shows elapsed time only for a single recorded work interval", async () => {
	const task = { phase: "Build", content: "Ship" };
	const phases: TodoPhase[] = [{ name: "Build", tasks: [{ content: "Ship", status: "completed" }] }];
	const start = { op: "start", phases: [{ name: "Build", tasks: [{ content: "Ship", status: "in_progress" }] }] };
	const finish = { op: "done", phases, completedTasks: [task] };
	for (const resumed of [false, true]) {
		const messages = [linkedTodoResult("first", start)];
		if (resumed) messages.push(linkedTodoResult("again", start));
		messages.push({ ...linkedTodoResult("finish", finish), timestamp: 134100 });
		const source = { messages, partial: null, details: { todos: phases }, mask: (s: string) => s };
		const worker = new CompanionAgentChat();
		const result = await new CompanionAgentChat().readRemote(
			{ version: "" },
			{
				remote: async query => worker.read(query, source, undefined, true),
				mask: source.mask,
			},
			"token",
		);
		expect(result.details?.todos?.[0]?.tasks[0]?.links?.elapsedMs).toBe(resumed ? undefined : 134000);
	}
});

it("preserves child todo jumps and timeline labels on remote earlier pages with both masks", async () => {
	const phases: TodoPhase[] = [
		{ name: "Review", tasks: [{ content: "Check CHILD_SECRET PARENT_SECRET", status: "in_progress" }] },
	];
	const source = {
		messages: [
			linkedTodoResult("registration", { op: "init", phases }),
			linkedTodoResult("CHILD_SECRET-id", { op: "start", phases }),
			linkedTodoResult("PARENT_SECRET-id", { op: "start", phases }),
			linkedTodoResult("visible-start", { op: "start", phases }),
			...Array.from({ length: 200 }, (_, index): AgentMessage => ({
				role: "user",
				content: `Prompt ${index}`,
				timestamp: index,
			})),
		],
		partial: null,
		details: { todos: phases },
		mask: (text: string) => text.replaceAll("CHILD_SECRET", "[child]"),
	};
	const worker = new CompanionAgentChat();
	const parent = new CompanionAgentChat();
	const secondMask = (text: string) => text.replaceAll("PARENT_SECRET", "[parent]");
	const remote = {
		remote: async (query: { version: string }) => worker.read(query, source, undefined, true),
		mask: secondMask,
	};
	const latest = await parent.readRemote({ version: "" }, remote, "bridge-token");
	expect(latest.details?.todos?.[0]?.tasks[0]).toEqual({
		content: "Check [child] [parent]",
		status: "in_progress",
		links: { registered: "registration", starts: ["visible-start"] },
	});
	expect(latest.before).toBeDefined();
	const older = await parent.readRemote({ version: latest.version, before: latest.before }, remote, "bridge-token");
	expect(older.messages?.map(row => row.tool?.todoOp)).toEqual(["init", "start", "start", "start"]);
	expect(older.messages?.filter(row => row.tool?.started).map(row => [row.tool?.id, row.tool?.started])).toEqual([
		["", "Check [child] [parent]"],
		["", "Check [child] [parent]"],
		["visible-start", "Check [child] [parent]"],
	]);
	expect(JSON.stringify([latest, older])).not.toMatch(/CHILD_SECRET|PARENT_SECRET/);
});

it("updates child details on unchanged pages and applies worker and parent masking before display", async () => {
	const worker = new CompanionAgentChat();
	const reader = new CompanionAgentChat();
	const token = "x".repeat(48);
	const task = {
		content: `Check WORKER PARENT ${token}`,
		status: "in_progress" as const,
		notes: ["not for display"],
	};
	const source = {
		messages: [],
		partial: null,
		details: {
			model: "child/small",
			effort: "high",
			activity: "Inspect PARENT",
			context: { tokens: 120, window: 2048 },
			todos: [{ name: "Verify WORKER", tasks: [task] }],
		},
		mask: (s: string) => s.replaceAll("WORKER", "[child]"),
	};
	const remote = {
		remote: async (query: { version: string }) => worker.read(query, source, undefined, true),
		mask: (s: string) => s.replaceAll("PARENT", "[parent]"),
	};
	const first = await reader.readRemote({ version: "" }, remote, token);
	expect(first.details).toEqual({
		model: "child/small",
		effort: "high",
		activity: "Inspect [parent]",
		context: { tokens: 120, window: 2048 },
		todos: [
			{ name: "Verify [child]", tasks: [{ content: "Check [child] [parent] [redacted]", status: "in_progress" }] },
		],
	});
	source.details.model = "PARENT";
	source.details.context.tokens = 135;
	task.content = `Verify ${"a".repeat(1012)}PARENT${"b".repeat(20)}`;
	const next = await reader.readRemote({ version: first.version }, remote, token);
	expect(next.version).toBe(first.version);
	expect(next.messages).toBeUndefined();
	expect(next.details?.model).toBeUndefined();
	expect(next.details?.context?.tokens).toBe(135);
	expect(next.details?.todos?.[0]?.tasks[0]?.content).toBe("…");
	expect(JSON.stringify(next)).not.toContain("not for display");
});

it("replaces child provider rows without paging and masks live and saved rows at both boundaries", async () => {
	const worker = new CompanionAgentChat();
	const parent = new CompanionAgentChat();
	const token = "a".repeat(48);
	const content: AssistantMessage["content"] = [
		{ type: "thinking", summary: true, thinking: "Review WORKER and PARENT.", thinkingSignature: "hidden-signature" },
		{ type: "text", text: "Answer" },
	];
	const tool: ProviderActivity = {
		id: "provider-private-id",
		before: 1,
		name: "edit",
		title: "Edit PARENT",
		status: "pending",
		detail: "Waiting for WORKER",
	};
	const task = { content: `Check WORKER PARENT ${token}`, status: "pending" as const };
	const plan: ProviderActivity = {
		id: "provider-plan-id",
		before: 1,
		name: "todo",
		title: "Make a plan",
		status: "completed",
		detail: "",
		tasks: [task],
	};
	const approval: ProviderActivity = {
		id: "provider-approval-id",
		before: 1,
		name: "approval",
		title: "Permission",
		status: "completed",
		detail: '[agy approval · checker] ALLOW_ONCE "Edit PARENT"',
	};
	const source: { messages: readonly AgentMessage[]; partial: AssistantMessage | null; mask(text: string): string } = {
		messages: [],
		partial: { ...assistantMessage(content), providerActivity: [tool, plan, approval] },
		mask: (text: string) => text.replaceAll("WORKER", "[worker]"),
	};
	const remote = {
		remote: async (query: { version: string }) => worker.read(query, source, undefined, true),
		mask: (text: string) => text.replaceAll("PARENT", "[parent]"),
	};

	const first = await parent.readRemote({ version: "" }, remote, token);
	expect(first.stream).toBe("Answer");
	const receipt = {
		role: "providerApproval",
		text: "",
		reasoningText: '[agy approval · checker] ALLOW_ONCE "Edit [parent]"',
	};
	expect(first.details?.providerRows).toEqual([
		{ role: "reasoningSummary", text: "", reasoningText: "Review [worker] and [parent]." },
		{ role: "toolCall", text: "Waiting for [worker]", tool: { id: "", name: "edit", intent: "Edit [parent]" } },
		{ role: "toolResult", text: "", tool: { id: "", name: "todo", intent: "Make a plan" } },
		receipt,
	]);
	expect(first.details?.todos).toEqual([
		{ name: "Provider plan", tasks: [{ content: "Check [worker] [parent] [redacted]", status: "pending" }] },
	]);

	const failed: ProviderActivity = { ...tool, status: "failed", detail: "Blocked by PARENT" };
	const settled = { ...assistantMessage(content), providerActivity: [failed, plan, approval] };
	source.partial = settled;
	const next = await parent.readRemote({ version: first.version }, remote, token);
	expect(next.version).toBe(first.version);
	expect(next.messages).toBeUndefined();
	expect(next.stream).toBeUndefined();
	const result = {
		role: "toolResult",
		text: "Blocked by [parent]",
		tool: { id: "", name: "edit", intent: "Edit [parent]", failed: true },
	};
	expect(next.details?.providerRows).toEqual([
		{ role: "reasoningSummary", text: "", reasoningText: "Review [worker] and [parent]." },
		result,
		{ role: "toolResult", text: "", tool: { id: "", name: "todo", intent: "Make a plan" } },
		receipt,
	]);

	source.messages = [settled];
	source.partial = null;
	const last = await parent.readRemote({ version: next.version }, remote, token);
	expect(last.stream).toBe("");
	expect(last.details?.providerRows).toBeUndefined();
	expect(last.details?.todos).toEqual(first.details?.todos);
	expect(last.messages?.slice(0, 4)).toEqual(next.details?.providerRows);
	expect(last.messages?.at(-1)?.text).toBe("Answer");
	expect(JSON.stringify([first, next, last])).not.toMatch(
		/WORKER|PARENT|provider-(private|plan|approval)-id|hidden-signature/,
	);
});

it("keeps recorded send times on remote agent pages without dating legacy replies", async () => {
	const earlier = {
		...assistantMessage([{ type: "text", text: "Earlier reply" }]),
		timestamp: 1_767_225_600_123,
	};
	const legacy = assistantMessage([{ type: "text", text: "Undated reply" }]);
	Reflect.deleteProperty(legacy, "timestamp");
	const latest = {
		...assistantMessage([{ type: "text", text: "Latest reply" }]),
		timestamp: 1_767_225_600_456,
		completedAt: 1_767_225_665_456,
	};
	const worker = new CompanionAgentChat();
	const parent = new CompanionAgentChat();
	const source = {
		messages: [
			earlier,
			legacy,
			...Array.from({ length: 199 }, (_, index): AgentMessage => ({
				role: "user",
				content: `Prompt ${index}`,
				timestamp: index + 1,
			})),
			latest,
		],
		partial: null,
		mask: (text: string) => text,
	};
	const remote = {
		remote: async (query: { version: string }) => worker.read(query, source, undefined, true),
		mask: source.mask,
	};
	const page = await parent.readRemote({ version: "" }, remote, "bridge-token");
	expect(page.messages?.at(-1)).toMatchObject({
		role: "assistant",
		text: "Latest reply",
		timestamp: latest.completedAt,
	});
	expect(page.before).toBeDefined();

	const older = await parent.readRemote({ version: page.version, before: page.before }, remote, "bridge-token");
	expect(older.messages).toMatchObject([
		{ role: "assistant", text: "Earlier reply", timestamp: earlier.timestamp },
		{ role: "assistant", text: "Undated reply" },
	]);
	expect(older.messages?.[1]).not.toHaveProperty("timestamp");
	expect(older.before).toBeUndefined();
});

it("pages an agent chat without resending its transcript on stream updates", async () => {
	const target = "current-target";
	const toolId = "agent-tool";
	let messages: readonly AgentMessage[] = Array.from({ length: 205 }, (_, index): AgentMessage => ({
		role: "user",
		content: `Prompt ${index}`,
		timestamp: index,
	}));
	const partialText = { type: "text" as const, text: "**Still working**" };
	let partial: AgentMessage | null = assistantMessage([
		{ type: "thinking", summary: false, thinking: "private live reasoning" },
		{ type: "thinking", summary: true, thinking: "private live summary" },
		partialText,
	]);
	let projections = 0;
	const connection = link(
		async () => {
			throw new Error("Unexpected main prompt");
		},
		{
			controls: {
				snapshot: () => ({
					running: false,
					queue: [],
					agents: [
						{
							id: target,
							chat: "logical-chat",
							label: "Child",
							status: "running",
							canMessage: true,
							canStop: true,
							canRevive: false,
						},
					],
				}),
				async agentChat() {
					return {
						messages,
						partial,
						mask(text) {
							projections++;
							return text.replaceAll("MASKED_TEST_VALUE", "[hidden]");
						},
					};
				},
				async execute() {
					throw new Error("Unexpected control action");
				},
				dispose() {},
			},
		},
	);
	messages = [
		{ role: "compactionSummary", summary: "private earlier compaction summary", tokensBefore: 19373, timestamp: 0 },
		{ role: "branchSummary", summary: "Branch report MASKED_TEST_VALUE", fromId: "previous", timestamp: 0 },
		...messages,
		{
			role: "compactionSummary",
			summary: "private latest compaction summary",
			tokensBefore: 19373,
			tokensAfter: 4404,
			timestamp: 205,
		},
		assistantMessage([
			{ type: "text", text: `**Visible Markdown** MASKED_TEST_VALUE ${connection.token}` },
			{ type: "thinking", summary: false, thinking: "private reasoning", thinkingSignature: "private signature" },
			{ type: "thinking", summary: true, thinking: "private summary" },
			{ type: "toolCall", id: toolId, name: "read", arguments: { path: "private arguments" } },
		]),
		{
			role: "toolResult",
			toolCallId: toolId,
			toolName: "read",
			content: [{ type: "text", text: "Result MASKED_TEST_VALUE" }],
			isError: true,
			timestamp: 207,
		},
	];
	try {
		await connection.next("state");
		const send = (request: string, version: string, before?: [number, number]) =>
			connection.send({ type: "agentchat", id: "first", request, target, version, before });
		send("latest", "");
		const latest = await connection.next("agentchat");
		expect(latest).toMatchObject({ id: "first", request: "latest", target, stream: "**Still working**" });
		expect(latest.messages?.slice(-4)).toEqual([
			{ role: "compaction", text: "Compacted · 19373 → ~4404 tokens" },
			{ role: "assistant", text: "**Visible Markdown** [hidden] [redacted]", timestamp: 1 },
			{ role: "toolCall", text: "read", tool: { id: toolId, name: "read" } },
			{
				role: "toolResult",
				text: "Result [hidden]",
				timestamp: 207,
				tool: { id: toolId, name: "read", failed: true },
			},
		]);
		expect(JSON.stringify(latest)).not.toMatch(/private (?:live )?(?:reasoning|summary|signature|arguments)/);
		expect(latest.before).toBeDefined();

		const count = projections;
		send("unchanged", latest.version);
		expect(await connection.next("agentchat")).toEqual({
			type: "agentchat",
			id: "first",
			request: "unchanged",
			target,
			version: latest.version,
		});
		expect(projections).toBe(count);

		// The provider may mutate the same partial text block in place.
		partialText.text = `Finished streaming MASKED_TEST_VALUE ${connection.token.slice(0, 18)}`;
		send("stream", latest.version);
		const stream = await connection.next("agentchat");
		expect(stream.stream).toBe("Finished streaming [hidden] ");
		expect(stream.messages).toBeUndefined();
		expect(stream.before).toBeUndefined();
		expect(stream.version).not.toBe(latest.version);

		send("older", stream.version, latest.before);
		const older = await connection.next("agentchat");
		expect(older.version).toBe(stream.version);
		expect(older.stream).toBeUndefined();
		expect(older.before).toBeUndefined();
		expect(older.messages?.slice(0, 2)).toEqual([
			{ role: "compaction", text: "Compacted · 19373 tokens before" },
			{ role: "custom", text: "Branch report [hidden]" },
		]);
		expect([...older.messages!, ...latest.messages!].filter(row => row.role === "user").map(row => row.text)).toEqual(
			Array.from({ length: 205 }, (_, index) => `Prompt ${index}`),
		);

		partial = null;
		messages = [...messages, assistantMessage([{ type: "text", text: "Final answer" }])];
		send("stale", stream.version, latest.before);
		expect((await connection.next("result")).error).toMatch(/transcript changed/i);
		send("final", stream.version);
		const final = await connection.next("agentchat");
		expect(final.stream).toBe("");
		expect(final.messages?.at(-1)?.text).toBe("Final answer");

		connection.send({ type: "agentchat", id: "first", request: "malformed", target, version: "", before: [1, -1] });
		expect((await connection.next("result")).error).toMatch(/invalid/i);
	} finally {
		connection.close();
	}
});

it("publishes an idle turn page on request and publishes the new live state before acknowledging a fork", async () => {
	const target = "fixture-entry";
	const entries: SessionEntry[] = [
		{
			type: "message",
			id: target,
			parentId: null,
			timestamp: "1970-01-01T00:00:00.000Z",
			message: { role: "user", content: "An editable prompt", timestamp: 0 },
		},
	];
	// The host refuses all ordinary inputs: none of these frames may become a new prompt.
	const connection = link(
		async () => {
			throw new Error("Unexpected prompt");
		},
		{
			turns: {
				leaf: () => target,
				entries: () => entries,
				async execute(action, _target, verify) {
					verify();
					if (action.op !== "forkTurn") throw new Error("Unexpected message action");
					connection.session.id = "fork";
					return "fork";
				},
			},
		},
	);
	try {
		const { state } = await connection.next("state");
		expect(state.turns).toBe(true);
		const send = (request: string, fields: object, revision = state.revision) =>
			connection.send({ id: "first", request, revision, ...fields });
		send("page", { type: "turns" });
		expect(await connection.next("turns")).toEqual({
			type: "turns",
			id: "first",
			request: "page",
			items: [{ id: target, role: "user", text: "An editable prompt", editable: true, images: 0 }],
		});
		send("missing", { type: "control", action: { op: "editTurn", text: "Replacement" } });
		expect((await connection.next("result", f => f.request === "missing")).error).toMatch(/target/i);
		connection.session.busy = true;
		send("busy", { type: "turns" });
		expect((await connection.next("result", f => f.request === "busy")).error).toMatch(/idle/i);
		connection.session.busy = false;
		send("stale", { type: "control", action: { op: "forkTurn", target } });
		expect((await connection.next("result", f => f.request === "stale")).error).toMatch(/changed/i);
		const { state: refreshed } = await connection.next("state", f => f.state.turns === true);
		send("fork", { type: "control", action: { op: "forkTurn", target } }, refreshed.revision);
		const fork = await connection.next("forked");
		expect(fork).toEqual({ type: "forked", id: "first", request: "fork", session: "fork" });
		expect(connection.received[connection.received.indexOf(fork) - 1]).toMatchObject({
			type: "state",
			state: { session: { id: "fork" } },
		});
		expect(connection.received.some(frame => frame.type === "result" && frame.request === "fork")).toBe(false);
	} finally {
		connection.close();
	}
});

it("returns only safe, bounded model identifiers and includes residency only on opt-in", async () => {
	const expected = ["air/warm", "test/publisher/模型", ...Array.from({ length: 1021 }, (_, n) => `test/model-${n}`)];
	const windows = expected.map((_, index) => 32000 + index);
	let secretId = "";
	let modelRequests = 0;
	const connection = link(
		async () => {
			throw new Error("Model listing must not submit input.");
		},
		{
			controls: {
				snapshot: () => ({ running: false, model: secretId, queue: [], agents: [] }),
				*models(catalog): IterableIterator<ControlModel> {
					modelRequests++;
					yield { id: secretId, window: 1, resident: true };
					yield { id: "air/private-model", window: 2, resident: true };
					yield { id: "air/model?key=fixture", window: 3, resident: true };
					yield { id: `air/${"界".repeat(170)}`, window: 4, resident: true };
					yield { id: "air/warm", window: windows[0], resident: true };
					for (let index = 1; index < expected.length; index++)
						yield { id: expected[index], window: windows[index] };
					if (catalog) yield { id: "air/cold", window: Number.NaN };
					else yield { id: "test/last", window: 5 };
					yield { id: "air/beyond-limit", window: 6, resident: true };
				},
				execute: async () => {
					throw new Error("Model listing must not execute a control action.");
				},
				dispose: () => {},
			},
			mask: text => text.replaceAll("private-model", "[masked]"),
		},
	);
	secretId = `air/${connection.token}`;
	try {
		const { state } = await connection.next("state");
		expect(state.controls?.model).toBeUndefined();
		expect(modelRequests).toBe(0);
		for (const catalog of [undefined, false, "true", true]) {
			const request = `${typeof catalog}:${catalog}`;
			connection.send({ type: "models", id: "first", revision: state.revision, request, catalog });
			expect(await connection.next("completions")).toEqual({
				type: "completions",
				id: "first",
				request,
				items: [...expected, catalog === true ? "air/cold" : "test/last"],
				windows: [...windows, catalog === true ? 0 : 5],
				...(catalog === true ? { airResident: ["air/warm"] } : {}),
			});
		}
	} finally {
		connection.close();
	}
});

it("sends disabled AIR models only as masked catalog hints, never as load targets", async () => {
	const connection = link(async () => {}, {
		controls: {
			snapshot: () => ({ running: false, queue: [], agents: [] }),
			*models(): IterableIterator<ControlModel> {
				yield { id: "air/ready", window: 32768, resident: true };
				yield { id: "air/large", window: 0, unavailable: "Needs GPU 1." };
				yield { id: "air/other", window: 0, unavailable: "private-value" };
				yield { id: "air/private-value", window: 0, unavailable: "Offline" };
			},
			execute: async () => {
				throw new Error("Unexpected selection.");
			},
			dispose: () => {},
		},
		mask: text => text.replaceAll("private-value", "[masked]"),
	});
	try {
		const { state } = await connection.next("state");
		for (const catalog of [false, true]) {
			const request = `list-${catalog}`;
			connection.send({ type: "models", id: "first", revision: state.revision, request, catalog });
			expect(await connection.next("completions")).toEqual({
				type: "completions",
				id: "first",
				request,
				items: ["air/ready"],
				windows: [32768],
				...(catalog
					? {
							airResident: ["air/ready"],
							airUnavailable: {
								"air/large": "Needs GPU 1.",
								"air/other": "AIR cannot run this model with the current configuration.",
							},
						}
					: {}),
			});
		}
	} finally {
		connection.close();
	}
});

it("allows next-turn selection only after a pending submission starts running", async () => {
	const finish = Promise.withResolvers<void>();
	const state: ControlState = {
		running: false,
		runningModel: true,
		model: "test/first",
		effort: { current: "low", levels: ["low", "high"] },
		queue: [],
		agents: [],
	};
	const connection = link(() => finish.promise, {
		controls: {
			snapshot: () => ({ ...state }),
			models: () => [{ id: "test/second", window: 32000 }],
			execute: async (action, verify) => {
				verify?.();
				if (action.op === "model") state.model = action.target;
				if (action.op === "effort") state.effort = { current: action.target, levels: ["low", "high"] };
			},
			dispose: () => {},
		},
	});
	try {
		const { state: idle } = await connection.next("state");
		const id = idle.session.id;
		connection.send({ type: "submit", id, revision: idle.revision, request: "submit", text: "Keep working" });
		const { state: starting } = await connection.next("state", f => f.state.session.busy);
		connection.send({ type: "models", id, revision: starting.revision, request: "early", catalog: true });
		expect((await connection.next("result", f => f.request === "early")).error).toMatch(/busy/i);

		connection.session.busy = true;
		state.running = true;
		connection.bridge.changed();
		const { state: active } = await connection.next("state", f => !!f.state.controls?.running);
		connection.send({ type: "models", id, revision: active.revision, request: "list", catalog: true });
		expect(await connection.next("completions")).toMatchObject({ items: ["test/second"], airResident: [] });
		const select = async (revision: string, op: "model" | "effort", target: string) => {
			connection.send({ type: "control", id, revision, request: op, action: { op, target } });
			expect((await connection.next("result", f => f.request === op)).error).toBeUndefined();
		};
		await select(active.revision, "model", "test/second");
		const { state: changed } = await connection.next("state", f => f.state.controls?.model === "test/second");
		await select(changed.revision, "effort", "high");
		expect(
			(await connection.next("state", f => f.state.controls?.effort?.current === "high")).state.session.busy,
		).toBe(true);
		expect(connection.received.some(f => f.type === "result" && f.request === "submit")).toBe(false);
	} finally {
		finish.resolve();
		connection.close();
	}
});

it("keeps model controls bound to the current idle session and revision", async () => {
	let model = "test/demo";
	const connection = link(
		async () => {
			throw new Error("Model selection must not submit input.");
		},
		{
			context: () => ({ tokens: 12345, window: model === "test/demo" ? 272000 : 922000 }),
			controls: {
				snapshot: () => ({ running: false, model, queue: [], agents: [] }),
				models: () => [
					{ id: "test/demo", window: 272000 },
					{ id: "test/next", window: 922000 },
				],
				execute: async (action, verify) => {
					verify?.();
					if (action.op === "model" && action.target) model = action.target;
				},
				dispose: () => {},
			},
		},
	);
	const select = (request: string, revision: string, target = "test/next", id = "first") => {
		connection.send({ type: "control", id, revision, request, action: { op: "model", target } });
		return connection.next("result", frame => frame.request === request);
	};
	try {
		const { state: initial } = await connection.next("state");
		connection.session.busy = true;
		expect((await select("busy", initial.revision)).error).toMatch(/busy/i);
		connection.session.busy = false;
		connection.session.terminalOnly = true;
		expect((await select("terminal", initial.revision)).error).toMatch(/terminal/i);
		connection.session.terminalOnly = false;
		expect((await select("other-session", initial.revision, "test/next", "other")).error).toMatch(/another session/i);
		expect((await select("masked", initial.revision, `test/${connection.token}`)).error).toBeDefined();
		expect(model).toBe("test/demo");

		// A terminal change with the same transcript and model capabilities invalidates the old view.
		model = "test/next";
		const { state: updated } = await connection.next("state", frame => frame.state.controls?.model === "test/next");
		expect(updated.revision).not.toBe(initial.revision);
		expect(updated.context).toEqual({ tokens: 12345, window: 922000 });
		connection.send({ type: "models", id: "first", revision: initial.revision, request: "stale-list" });
		expect((await connection.next("result", frame => frame.request === "stale-list")).error).toMatch(/changed/i);
		expect((await select("stale", initial.revision, "test/demo")).error).toMatch(/changed/i);
		expect((await select("current", updated.revision, "test/demo")).error).toBeUndefined();
		const { state: selected } = await connection.next("state", frame => frame.state.controls?.model === "test/demo");
		expect(selected.context?.window).toBe(272000);
		expect(selected.messages).toEqual([]);
	} finally {
		connection.close();
	}
});

it("forwards a terminal invocation to My Tasks and links the task without exposing arguments in chat", async () => {
	const journal = SessionManager.inMemory("/test");
	const id = journal.getSessionId();
	const runtime = new OwnerRequestRuntime({
		manager: journal,
		settleJournal: () => journal.flush(),
		canResume: () => false,
		resume: async () => {},
		evidence: async () => [],
		onError: message => {
			throw new Error(message);
		},
	});
	const connection = link(async () => {}, { owner: () => runtime });
	const task = { id: "terminal-task", title: "Restart the service", kind: "work", status: "assigned" };
	const brief: OwnerBrief = {
		kind: "work",
		title: task.title,
		why: "Only the owner can authorize the restart.",
		findings: "The service is stopped.",
		instructions: "Review the exact command and start it in the private terminal.",
		blocked: "The service is unavailable.",
		terminal: { argv: ["/usr/bin/systemctl", "restart", "this service; not shell syntax"], elevated: true },
	};
	connection.session.id = id;
	connection.session.managed = true;
	connection.session.messages = [
		assistantMessage([
			{
				type: "toolCall",
				id: "terminal-create",
				name: "request_owner_terminal",
				arguments: { title: task.title, argv: brief.terminal?.argv, elevated: true },
			},
		]),
		{
			role: "toolResult",
			toolCallId: "terminal-create",
			toolName: "request_owner_terminal",
			content: [{ type: "text", text: "Waiting for the owner" }],
			details: { action: "create", requests: [task] },
			isError: false,
			timestamp: 2,
		},
		assistantMessage([{ type: "toolCall", id: "terminal-wait", name: "wait", arguments: { owner: task.id } }]),
	];
	try {
		const initial = await connection.next("state", frame => frame.state.session.id === id);
		expect(initial.state.messages.filter(row => row.tool).map(row => row.tool?.handoff)).toMatchObject([
			{ action: "create", requests: [{ title: task.title }] },
			{ action: "create", requests: [{ id: task.id }] },
			{ action: "wait", requests: [{ id: task.id }] },
		]);
		expect(JSON.stringify(initial.state.messages)).not.toContain("not shell syntax");
		connection.send({ type: "installation", id, executable: "/opt/omp", launch: false, handoffs: true });
		const hello = await connection.next("owner", frame => frame.action.op === "hello");
		const reply = (frame: Extract<Frame, { type: "owner" }>) =>
			connection.send({
				type: "owner_result",
				id,
				request: frame.request,
				run: frame.run,
				event: { items: [], rules: [] },
			});
		reply(hello);
		const pending = runtime.request("terminal-create", { op: "create", brief });
		const create = await connection.next("owner", frame => frame.request === "terminal-create");
		reply(create);
		await pending;
		expect(create.action).toMatchObject({
			op: "create",
			brief: { kind: "work", terminal: { argv: brief.terminal?.argv, elevated: true } },
		});
	} finally {
		connection.close();
		runtime.close();
		await journal.close();
	}
});

it("rejoins a saved terminal wait from a new bridge incarnation but not from a fork", async () => {
	using dir = TempDir.createSync("bridge-terminal-resume-");
	const scratch = SessionManager.inMemory(dir.path());
	scratch.appendMessage({ role: "user", content: "Check the terminal fixture", timestamp: 1 });
	const original = await scratch.persistCopy({ sessionDir: dir.path(), suppressBreadcrumb: true });
	await scratch.close();
	const file = original.getSessionFile()!;
	const empty: OwnerEvent = { items: [], rules: [] };
	const task: OwnerAssignment = {
		id: "terminal-task",
		version: 1,
		revision: 1,
		project: dir.path(),
		session: original.getSessionId(),
		requester: "Fixture",
		created: 1,
		updated: 1,
		brief: {
			kind: "work",
			title: "Check the terminal fixture",
			why: "Owner approval",
			findings: "Fixture is ready",
			instructions: "Run the fixture",
			blocked: "Fixture result",
			terminal: { argv: ["/usr/bin/true"], elevated: false },
		},
		status: "assigned",
		later: 0,
		waiting: [],
		delivery: "",
		history: [],
	};
	const deliveries: OwnerReceipt[] = [];
	async function start(journal: SessionManager) {
		const id = journal.getSessionId();
		const runtime = new OwnerRequestRuntime({
			manager: journal,
			settleJournal: () => journal.flush(),
			canResume: () => true,
			resume: async (receipt, verify) => {
				verify();
				deliveries.push(receipt);
				journal.appendCustomMessageEntry(OWNER_RESULT, "Terminal fixture result", true, receipt, "agent");
			},
			evidence: async () => [],
			onError: message => {
				throw new Error(message);
			},
		});
		const connection = link(async () => {}, { owner: () => runtime });
		connection.session.id = id;
		connection.session.project = journal.getCwd();
		connection.session.managed = true;
		const { branch } = (await connection.next("state", frame => frame.state.session.id === id)).state;
		connection.send({ type: "installation", id, executable: "/opt/omp", launch: false, handoffs: true });
		const hello = await connection.next("owner", frame => frame.action.op === "hello");
		return {
			...connection,
			branch,
			hello,
			runtime,
			result: (frame: Extract<Frame, { type: "owner" }>, event = empty) =>
				connection.send({ type: "owner_result", id, request: frame.request, run: frame.run, event }),
			close: async () => {
				connection.close();
				runtime.close();
				await journal.close();
			},
		};
	}
	const first = await start(original);
	let run: string;
	try {
		first.result(first.hello);
		const wait = first.runtime.wait(task.id, "wait-terminal");
		run = wait.run;
		const get = await first.next("owner", frame => frame.action.op === "get");
		first.result(get, { ...empty, detail: task });
		first.result(await first.next("owner", frame => frame.action.op === "wait"));
		await wait.registered;
		expect(wait.suspend()).toBe(true);
		original.appendMessage({
			role: "toolResult",
			toolCallId: "wait-terminal",
			toolName: "wait",
			content: [{ type: "text", text: "Waiting for the owner" }],
			details: { waitingOwner: { id: task.id, run, suspended: true } },
			isError: false,
			timestamp: 2,
		});
		await original.flush();
	} finally {
		await first.close();
	}

	const fork = await SessionManager.forkFrom(file, dir.path(), dir.path(), undefined, { suppressBreadcrumb: true });
	const other = await start(fork);
	try {
		expect(other.hello.action.id).toBeUndefined();
	} finally {
		await other.close();
	}

	const reopened = await SessionManager.open(file, dir.path(), undefined, { suppressBreadcrumb: true });
	const resumed = await start(reopened);
	try {
		expect(resumed.branch).not.toBe(first.branch);
		expect(resumed.hello.run).toBe(run);
		expect(resumed.hello.action).toMatchObject({ op: "hello", id: task.id, session: first.branch });
		const ready = {
			type: "owner_ready",
			id: task.session,
			request: "terminal-result",
			run,
			event: {
				...empty,
				detail: {
					...task,
					status: "completed",
					history: [{ at: 2, author: "Arbalest", op: "terminal_exit", reply: { text: "1" }, revision: 1 }],
				},
			},
		};
		resumed.send(ready);
		resumed.result(resumed.hello);
		const admit = await resumed.next("owner", frame => frame.action.op === "hello");
		expect(admit.action).toMatchObject({ id: task.id, session: first.branch });
		resumed.send(ready);
		resumed.result(admit);
		const ack = await resumed.next("owner", frame => frame.action.op === "ack");
		resumed.result(ack);
		expect(ack.action.session).toBe(ready.request);
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]).toMatchObject({ run, terminal: { status: "exited", code: 1 } });
		expect(resumed.received.filter(frame => frame.type === "owner" && frame.action.op === "wait")).toEqual([]);
	} finally {
		await resumed.close();
	}
});

it("offers only safe model settings and rejects stripped, private, or incompatible launch approvals", async () => {
	const installed = Promise.withResolvers<void>();
	const connection = link(
		async () => {
			throw new Error("Approval must not submit to the current session.");
		},
		{
			installation: () => installed.resolve(),
			controls: {
				snapshot: () => ({ running: false, model: "test/current", queue: [], agents: [] }),
				models: () => [
					{ id: "test/current", window: 128_000, current: true, efforts: [Effort.Low] },
					{ id: "test/basic", window: 16_000 },
					{ id: "air/warm", window: 64_000, resident: true, efforts: [Effort.High, Effort.Persistent] },
					{ id: "air/cold", window: 32_000 },
					{ id: "air/limited", window: 0, unavailable: "Needs more memory." },
					{ id: "air/other", window: 0, unavailable: "synthetic-private" },
					{ id: "air/synthetic-private", window: 32_000 },
				],
				execute: async () => {
					throw new Error("Proposal settings must not change the current session.");
				},
				dispose: () => {},
			},
			mask: text => text.replaceAll("synthetic-private", "[redacted]"),
		},
	);
	const id = "first";
	try {
		await connection.next("state");
		connection.send({ type: "installation", id, executable: "/opt/omp", launch: true });
		await installed.promise;
		const prompt = "Review the fixtures.";
		await expect(requestSessionProposal(id, "/test", prompt, { path: "synthetic-private" })).resolves.toMatchObject({
			status: "unavailable",
			reason: expect.stringMatching(/private/),
		});
		const pending = requestSessionProposal(id, "/test", prompt, { path: "packages/fixtures", effort: "low" });
		const { decision } = (await connection.next("state", frame => !!frame.state.decision?.proposal)).state;
		expect(decision!.proposal).toEqual({
			current: "test/current",
			settings: { path: "packages/fixtures", model: "test/current", effort: "low" },
			models: [
				{ id: "test/current", window: 128_000, levels: ["auto", "off", "low"] },
				{ id: "test/basic", window: 16_000, levels: [] },
				{ id: "air/warm", window: 64_000, resident: true, levels: ["auto", "off", "high", "persistent"] },
				{ id: "air/cold", window: 32_000, levels: [] },
				{ id: "air/limited", window: 0, levels: [], unavailable: "Needs more memory." },
				{
					id: "air/other",
					window: 0,
					levels: [],
					unavailable: "AIR cannot run this model with the current configuration.",
				},
			],
		});
		const approve = (request: string, settings?: unknown) => {
			connection.send({
				type: "launch",
				id,
				request,
				decision: decision!.id,
				choice: 2,
				text: "Review the red fixture only.",
				settings,
			});
			return connection.next("result", frame => frame.request === request);
		};
		expect((await approve("stripped")).error).toMatch(/update Companion/i);
		expect((await approve("malformed", { effort: 3 })).error).toMatch(/settings/);
		expect((await approve("unbound-effort", { effort: "low" })).error).toMatch(/choose a model/i);
		expect(await approve("private", { path: "test/synthetic-private" })).toMatchObject({
			error: expect.stringMatching(/private/),
			retryable: true,
		});
		expect((await approve("disabled", { model: "air/limited" })).error).toMatch(/available model/);
		expect((await approve("wrong-effort", { model: "air/warm", effort: "low" })).error).toMatch(/high/);
		const approval = await approve("edited", { path: "tests/red", model: "air/warm", effort: "persistent" });
		expect(approval.error).toBeUndefined();
		connection.send({ type: "launched", id, request: "edited", session: "child" });
		await expect(pending).resolves.toEqual({ status: "started", session: "child" });
	} finally {
		connection.close();
	}
});

it("accepts a legacy launch approval without settings only when its decision had no settings", async () => {
	const installed = Promise.withResolvers<void>();
	const connection = link(async () => {}, { installation: () => installed.resolve() });
	try {
		const { state } = await connection.next("state");
		const id = state.session.id;
		connection.send({ type: "installation", id, executable: "/opt/omp", launch: true });
		await installed.promise;
		const launch = Promise.withResolvers<string | undefined>();
		const release = connection.bridge.presentDialog({
			launch: true,
			title: "Review a session",
			options: ["Decline", "Approve"],
			input: { value: "Read the fixture.", multiline: true },
			answer: () => {},
			onLaunch: launch.resolve,
		});
		try {
			const { decision } = (await connection.next("state", frame => !!frame.state.decision?.launch)).state;
			const request = "legacy-approval";
			connection.send({ type: "launch", id, request, decision: decision!.id, choice: 1, text: "Read the fixture." });
			expect((await connection.next("result", frame => frame.request === request)).error).toBeUndefined();
			connection.send({ type: "launched", id, request, session: "child" });
			await expect(launch.promise).resolves.toBe("child");
		} finally {
			release();
		}
	} finally {
		connection.close();
	}
});

it("requires a dedicated approval and binds launch outcomes to one proposal on one connection", async () => {
	const installed = Promise.withResolvers<string>();
	const connection = link(async () => {}, {
		installation: installed.resolve,
		mask: text => text.replaceAll("synthetic-private", "[redacted]"),
	});
	const id = "first";
	try {
		await connection.next("state");
		connection.send({ type: "installation", id, executable: "/opt/omp", launch: true });
		expect(await installed.promise).toBe("/opt/omp");
		expect((await requestSessionProposal(id, "/test", "synthetic-private")).status).toBe("unavailable");
		for (const outcome of ["started", "failed", "uncertain"] as const) {
			const pending = requestSessionProposal(id, "/test", "Check the fixture.");
			const { decision } = (await connection.next("state", f => !!f.state.decision?.launch)).state;
			expect(decision?.input?.value).toBe("Check the fixture.");
			expect(connection.bridge.canUpgrade()).toBe(false);
			const approval = { id, decision: decision!.id, choice: 2, text: "Check only the red fixture." };
			connection.send({ type: "answer", request: "old", ...approval });
			expect((await connection.next("result", f => f.request === "old")).error).toBeDefined();
			connection.send({ type: "launch", request: outcome, ...approval, settings: {} });
			expect((await connection.next("result", f => f.request === outcome)).error).toBeUndefined();
			connection.send({ type: "launched", request: "wrong", id, session: "wrong" });
			connection.send({ type: "launch", request: "replay", ...approval, settings: {} });
			expect((await connection.next("result", f => f.request === "replay")).error).toBeDefined();
			if (outcome === "uncertain") connection.reconnect();
			else
				connection.send({
					type: "launched",
					request: outcome,
					id,
					...(outcome === "started" ? { session: "child" } : { error: "Refused" }),
				});
			expect(await pending).toEqual(
				outcome === "started"
					? { status: outcome, session: "child" }
					: outcome === "failed"
						? { status: outcome, reason: "Refused" }
						: { status: outcome },
			);
		}
	} finally {
		connection.close();
	}
});

it("publishes one terminal-owned decision, accepts only the first answer, and retains the next decision on reconnect", async () => {
	const connection = link(async () => {});
	try {
		await connection.next("state");
		const answers: (number | null)[] = [];
		const release = connection.bridge.presentDialog({
			title: "Pick one",
			options: ["First", "Second"],
			answer: index => {
				answers.push(index);
				release();
			},
		});
		const first = (await connection.next("state", frame => !!frame.state.decision)).state.decision!;
		const action = { type: "answer", id: "first", decision: first.id };
		connection.send({ ...action, request: "bad", choice: 2 });
		expect((await connection.next("result", frame => frame.request === "bad")).error).toBeDefined();
		connection.send({ ...action, request: "winner", choice: 1 });
		connection.send({ ...action, request: "loser", choice: 0 });
		expect((await connection.next("result", frame => frame.request === "winner")).error).toBeUndefined();
		expect((await connection.next("result", frame => frame.request === "loser")).error).toBeDefined();
		expect(answers).toEqual([1]);

		const settleFromTerminal = connection.bridge.presentDialog({
			title: "Confirm",
			options: ["Yes", "No"],
			answer: index => {
				answers.push(index);
			},
		});
		const second = (await connection.next("state", frame => !!frame.state.decision)).state.decision!;
		connection.reconnect();
		const replayed = (await connection.next("state")).state.decision;
		expect(replayed).toEqual(second);
		expect(second.id).not.toBe(first.id);
		settleFromTerminal();
		connection.send({ ...action, decision: second.id, request: "terminal-won", choice: null });
		expect((await connection.next("result", frame => frame.request === "terminal-won")).error).toBeDefined();
		expect(answers).toEqual([1]);
	} finally {
		connection.close();
	}
});

it("keeps an unchanged custom wait usable after rejected paste and does not reuse a delivered decision", async () => {
	initTheme();
	const connection = link(async () => {});
	const ctx = createInteractiveModeContext();
	const terminal = memoryTerminal({ columns: 50, rows: 16 });
	const abort = new AbortController();
	let view: Promise<void> | undefined;
	try {
		await ctx.shell.start({ native: false, theme: currentTheme, driver: terminal.options });
		const controller = new ExtensionUiController(ctx, () => connection.bridge);
		const control = new UiNode("editor", { text: "Fixed label" });
		const mounted = Promise.withResolvers<void>();
		view = controller.showHookCustom<void>(() => new UiNode("col", { children: [control] }), {
			overlay: true,
			humanWait: true,
			signal: abort.signal,
			onHandle: () => {
				ctx.shell.focus(control);
				mounted.resolve();
			},
		});
		await mounted.promise;
		const delivered: string[] = [];
		// A newer interceptor consumes input without changing a pixel or reaching the surface's input observer.
		ctx.shell.interceptInput(event => {
			if (event.type !== "paste") return false;
			delivered.push(event.paste.text);
			if (event.paste.text === "next") throw new Error("Already processed");
			return true;
		});
		const decision = (await connection.next("state", frame => !!frame.state.decision)).state.decision!;
		const answer = { type: "answer", id: "first", decision: decision.id, choice: decision.options.indexOf("Paste") };
		connection.send({ ...answer, request: "bad-paste", text: "\x1b[31m" });
		expect((await connection.next("result", frame => frame.request === "bad-paste")).error).toMatch(/plain text/i);
		connection.send({ ...answer, request: "valid-paste", text: "once" });
		connection.send({ ...answer, request: "duplicate-paste", text: "twice" });
		expect((await connection.next("result", frame => frame.request === "valid-paste")).error).toBeUndefined();
		expect((await connection.next("result", frame => frame.request === "duplicate-paste")).error).toBeDefined();
		expect(delivered).toEqual(["once"]);

		const next = (
			await connection.next("state", frame => !!frame.state.decision && frame.state.decision.id !== decision.id)
		).state.decision!;
		expect(next.wait).toBe(decision.id);
		connection.send({ ...answer, decision: next.id, request: "next-paste", text: "next" });
		connection.send({ ...answer, decision: next.id, request: "repeat-after-throw", text: "next" });
		expect((await connection.next("result", frame => frame.request === "next-paste")).error).toMatch(
			/already processed/i,
		);
		expect((await connection.next("result", frame => frame.request === "repeat-after-throw")).error).toMatch(
			/no longer open/i,
		);
		expect(delivered).toEqual(["once", "next"]);
	} finally {
		abort.abort();
		await view?.catch(() => undefined);
		ctx.shell.overlays.closeAll();
		await ctx.shell.stop();
		ctx.shell.surface.dispose();
		connection.close();
	}
});

it("answers the two-image settings form without overwriting edits when terminal navigation stales the field", async () => {
	initTheme();
	using dir = TempDir.createSync("companion-settings-");
	await Bun.write(`${dir.path()}/target/settings-general.png`, Buffer.from(pixel.data, "base64"));
	await Bun.write(`${dir.path()}/target/settings-appearance.png`, Buffer.from(pixel.data, "base64"));
	const connection = link(async () => {});
	const ctx = createInteractiveModeContext({ sessionManager: { getCwd: () => dir.path() } });
	const terminal = attachTerminal(ctx);
	const abort = new AbortController();
	try {
		const controller = new ExtensionUiController(ctx, () => connection.bridge);
		const result = controller.showDeclinableFormDialog(
			`<form><p>Compare the two Settings previews.</p>
			<input type="hidden" name="review" value="host-only">
			<img src="target/settings-general.png" alt="General settings">
			<label>Message<input name="message" value="local"></label>
			<p>Use a concise title.</p>
			<img src="target/settings-appearance.png" alt="Appearance settings">
			<label>Title<input name="title" value="original"></label></form>`,
			{ signal: abort.signal },
		);
		const home = (await connection.next("state", frame => !!frame.state.decision)).state.decision!;
		expect(home.title).toContain("Compare the two Settings previews.");
		expect(home.title).toMatch(/Visuals attached/i);
		expect(home.media).toEqual([
			{ kind: "image", label: "General settings", source: "target/settings-general.png" },
			{ kind: "image", label: "Appearance settings", source: "target/settings-appearance.png" },
		]);
		expect(JSON.stringify(home)).not.toContain("host-only");
		const answer = (
			decision: NonNullable<StateFrame["state"]["decision"]>,
			request: string,
			label: string,
			text?: string,
		) => {
			const choice = decision.options.findIndex(option => option.split("\n", 1)[0] === label);
			expect(choice).toBeGreaterThanOrEqual(0);
			connection.send({ type: "answer", id: "first", decision: decision.id, request, choice, text });
			return connection.next("result", frame => frame.request === request);
		};
		expect((await answer(home, "open-message", "Message")).error).toBeUndefined();
		const message = (await connection.next("state", frame => frame.state.decision?.options.length === 1)).state
			.decision!;
		expect(message.media?.map(item => item.source)).toEqual(["target/settings-general.png"]);
		terminal.press("end");
		terminal.type(" edit");
		terminal.press("tab");
		expect((await answer(message, "stale-message", "Submit", "must not be written")).error).toBeDefined();
		const recovered = (
			await connection.next(
				"state",
				frame => !!frame.state.decision?.options.some(option => option.startsWith("Title\n")),
			)
		).state.decision!;
		expect((await answer(recovered, "open-title", "Title")).error).toBeUndefined();
		const title = (await connection.next("state", frame => frame.state.decision?.title.split("\n", 1)[0] === "Title"))
			.state.decision!;
		expect(title.title).toContain("Use a concise title.");
		expect(title.media?.map(item => item.source)).toEqual(["target/settings-appearance.png"]);
		expect((await answer(title, "edit-title", "Submit", "remote")).error).toBeUndefined();
		const form = (
			await connection.next(
				"state",
				frame => !!frame.state.decision?.options.some(option => option === "Title\nremote"),
			)
		).state.decision!;
		expect((await answer(form, "submit-form", "Submit")).error).toBeUndefined();
		expect(await result).toEqual({ data: { review: "host-only", message: "local edit", title: "remote" } });
	} finally {
		abort.abort();
		connection.close();
	}
});

it("exports the terminal PNG for an inline SVG but not markup or a masked diagram", async () => {
	initTheme();
	const connection = link(async () => {}, { mask: text => text.replaceAll("synthetic-private", "[redacted]") });
	const ctx = createInteractiveModeContext();
	attachTerminal(ctx);
	const abort = new AbortController();
	try {
		const controller = new ExtensionUiController(ctx, () => connection.bridge);
		const pending = controller.showFormDialog(
			`<form>
			<svg width="16" height="16" aria-label="Patch diagram"><rect width="16" height="16" fill="red"/></svg>
			<pre class="mermaid">graph TD; A[synthetic-private] --> B</pre>
			<label>Ready<input name="ready" value="yes"></label>
			</form>`,
			{ signal: abort.signal },
		);
		const decision = (
			await connection.next(
				"state",
				frame =>
					frame.state.decision?.media?.some(item => item.source.startsWith("data:image/png;base64,")) ?? false,
			)
		).state.decision!;
		expect(decision.media?.[0]).toMatchObject({ kind: "image", label: "Patch diagram" });
		expect(decision.media?.[1]).toEqual({ kind: "unavailable", label: "Diagram", source: "" });
		expect(JSON.stringify(decision)).not.toMatch(/<svg|<rect|synthetic-private/);
		connection.send({ type: "answer", id: "first", decision: decision.id, request: "approve-svg", choice: 1 });
		expect((await connection.next("result", frame => frame.request === "approve-svg")).error).toBeUndefined();
		expect(await pending).toEqual({ data: { ready: "yes" } });
	} finally {
		abort.abort();
		connection.close();
	}
});

it("accepts the original form editor answer only once after its SVG finishes loading", async () => {
	initTheme();
	const finishRaster = Promise.withResolvers<void>();
	const rasterize = natives.rasterizeSvg;
	const delayed = spyOn(natives, "rasterizeSvg").mockImplementation(async (...args) => {
		if (new TextDecoder().decode(args[0]).includes("Late answer preview")) await finishRaster.promise;
		return rasterize(...args);
	});
	const connection = link(async () => {});
	const abort = new AbortController();
	try {
		const ctx = createInteractiveModeContext();
		attachTerminal(ctx);
		const controller = new ExtensionUiController(ctx, () => connection.bridge);
		const result = controller.showFormDialog(
			`<form>
			<svg width="16" height="16" aria-label="Late answer preview"><rect width="16" height="16" fill="red"/></svg>
			<label>Review message<textarea name="message">draft</textarea></label>
			</form>`,
			{ signal: abort.signal },
		);
		const home = (
			await connection.next(
				"state",
				frame => frame.state.decision?.options.includes("Review message\ndraft") ?? false,
			)
		).state.decision!;
		connection.send({
			type: "answer",
			id: "first",
			decision: home.id,
			choice: home.options.indexOf("Review message\ndraft"),
			request: "open-editor",
		});
		expect((await connection.next("result", frame => frame.request === "open-editor")).error).toBeUndefined();
		const before = (await connection.next("state", frame => frame.state.decision?.input?.multiline === true)).state
			.decision!;
		expect(before.media).toEqual([{ kind: "image", label: "Late answer preview", source: "" }]);

		finishRaster.resolve();
		const after = (
			await connection.next(
				"state",
				frame =>
					frame.state.decision?.input?.multiline === true &&
					(frame.state.decision.media?.[0]?.source.startsWith("data:image/png;base64,") ?? false),
			)
		).state.decision!;
		const answer = { type: "answer", id: "first", decision: before.id, choice: 0 };
		const text = "the unsent draft\nedited";
		connection.send({ ...answer, request: "type-once", text });
		connection.send({ ...answer, request: "type-twice", text: "must not overwrite" });
		expect((await connection.next("result", frame => frame.request === "type-once")).error).toBeUndefined();
		expect((await connection.next("result", frame => frame.request === "type-twice")).error).toMatch(
			/no longer open/i,
		);
		expect(after.id).toBe(before.id);
		expect(after.wait).toBe(before.wait);
		expect(after.input).toEqual(before.input);

		const updated = (
			await connection.next(
				"state",
				frame => frame.state.decision?.options.includes(`Review message\n${text}`) ?? false,
			)
		).state.decision!;
		connection.send({
			...answer,
			decision: updated.id,
			choice: updated.options.indexOf("Submit"),
			request: "submit-form",
		});
		expect((await connection.next("result", frame => frame.request === "submit-form")).error).toBeUndefined();
		expect(await result).toEqual({ data: { message: text } });
	} finally {
		abort.abort();
		finishRaster.resolve();
		delayed.mockRestore();
		connection.close();
	}
});

it("bounds decision visuals without forwarding unsafe paths, links, or false raster types", async () => {
	const connection = link(async () => {}, { mask: text => text.replaceAll("private-marker", "[redacted]") });
	try {
		// A small raster with trailing padding exercises the total wire budget without loading a large picture.
		const large = `data:image/png;base64,${pixel.data}${"A".repeat(1_100_000)}`;
		const release = connection.bridge.presentDialog({
			title: "Continue?",
			options: ["Continue"],
			answer: () => release(),
			media: [
				{ kind: "image", label: "Artifact", source: "./.artifacts/preview.png" },
				{ kind: "image", label: "Remote", source: `https://example.invalid/${connection.token}.png` },
				{ kind: "image", label: "/private-marker.png", source: "../private-marker.png" },
				{ kind: "image", label: "Masked project file", source: "target/private-marker.png" },
				{ kind: "image", label: "Wrong format", source: `data:image/jpeg;base64,${pixel.data}` },
				{ kind: "image", label: "Hidden directory", source: "target/.hidden/screenshot.png" },
				{ kind: "image", label: "Encoded path", source: "target/%2e%2e/screenshot.png" },
				{
					kind: "mermaid",
					label: "Remote diagram",
					source: 'graph TD; A --> B; click A "https://example.invalid"',
				},
				{ kind: "image", label: "First inset", source: large },
				{ kind: "image", label: "Does not fit", source: large },
				{ kind: "mermaid", label: "X".repeat(400), source: "flowchart TD; A --> B" },
				{ kind: "image", label: "Last visible", source: "target/last.png" },
				{ kind: "image", label: "Beyond the count limit", source: "target/omitted.png" },
			],
		});
		const { state } = await connection.next("state", frame => !!frame.state.decision);
		const decision = state.decision!;
		expect(decision.title).toMatch(/Visuals attached/i);
		const entries = decision.media!;
		expect(entries).toHaveLength(12);
		expect(entries[0]).toEqual({ kind: "image", label: "Artifact", source: ".artifacts/preview.png" });
		expect(entries.slice(1, 8).every(entry => entry.kind === "unavailable" && entry.source === "")).toBe(true);
		expect(entries[8]?.source.length).toBe(large.length);
		expect(entries[9]).toMatchObject({ kind: "unavailable", source: "" });
		expect(entries[10]).toMatchObject({ kind: "mermaid", source: "flowchart TD; A --> B" });
		expect(Buffer.byteLength(entries[10]!.label)).toBeLessThanOrEqual(256);
		expect(JSON.stringify(decision)).not.toMatch(/private-marker|example\.invalid|omitted\.png/);
		expect(JSON.stringify(decision)).not.toContain(connection.token);
		connection.send({ type: "answer", id: "first", decision: decision.id, request: "continue", choice: 0 });
		expect((await connection.next("result", frame => frame.request === "continue")).error).toBeUndefined();
	} finally {
		connection.close();
	}
});

it("rejects simultaneous submits and correlates old-session results without replaying accepted input", async () => {
	const pending = Promise.withResolvers<void>();
	const submitted: string[] = [];
	const connection = link(text => {
		submitted.push(text);
		return pending.promise;
	});
	try {
		const { state } = await connection.next("state");
		const submit = { type: "submit", id: "first", revision: state.revision };
		connection.send({ ...submit, request: "accepted", text: "switch here" });
		connection.send({ ...submit, request: "busy", text: "must not run" });
		expect((await connection.next("result", frame => frame.request === "busy")).error).toMatch(/busy/i);
		connection.session.id = "second";
		pending.resolve();
		expect(await connection.next("result", frame => frame.request === "accepted")).toEqual({
			type: "result",
			id: "first",
			request: "accepted",
		});
		await connection.next("state", frame => frame.state.session.id === "second");
		connection.reconnect();
		expect((await connection.next("state")).state.session.id).toBe("second");
		connection.send({ ...submit, request: "stale", text: "stale session" });
		expect((await connection.next("result", frame => frame.request === "stale")).error).toMatch(/switch/i);
		expect(submitted).toEqual(["switch here"]);
	} finally {
		connection.close();
	}
});

it("rejects malformed or over-limit attachments as a whole and accepts an image-only retry", async () => {
	const submitted: { text: string; images?: ImageContent[] }[] = [];
	const connection = link(
		async (text, _id, images) => {
			submitted.push({ text, images });
		},
		{
			controls: {
				snapshot: () => ({ running: false, queue: [], agents: [], images: true }),
				execute: async () => {},
				dispose: () => {},
			},
		},
	);
	try {
		const { state } = await connection.next("state");
		const send = (request: string, images: unknown) => {
			connection.send({ type: "submit", id: "first", request, revision: state.revision, text: "", images });
			return connection.next("result", frame => frame.request === request);
		};
		expect((await send("path", [pixel, { mimeType: pixel.mimeType, path: "/private/host.png" }])).error).toMatch(
			/image data/i,
		);
		expect((await send("wrong-mime", [{ ...pixel, mimeType: "image/gif" }])).error).toMatch(/image data/i);
		expect((await send("invalid-base64", [{ ...pixel, data: `${pixel.data}#` }])).error).toMatch(/image data/i);
		const half = { ...pixel, data: pixel.data.padEnd(3 * 1024 * 1024, "A") };
		expect((await send("too-large", [half, half, pixel])).error).toMatch(/6 MiB/i);
		expect(submitted).toHaveLength(0);
		expect(
			(
				await send("valid", [
					{ ...pixel, url: "https://private/image", path: "/private/host.png" },
					...Array(5).fill(pixel),
				])
			).error,
		).toBeUndefined();
		expect(submitted).toEqual([{ text: "", images: Array(6).fill(pixel) }]);
	} finally {
		connection.close();
	}
});

it("does not accept image input without an advertised image capability", async () => {
	const connection = link(async () => {
		throw new Error("An unsupported upload reached the host");
	});
	try {
		const { state } = await connection.next("state");
		expect(state.controls?.images).toBeUndefined();
		connection.send({
			type: "submit",
			id: "first",
			request: "upload",
			revision: state.revision,
			text: "Inspect",
			images: [pixel],
		});
		expect((await connection.next("result")).error).toMatch(/cannot accept image/i);
	} finally {
		connection.close();
	}
});

it("rejects invalid file batches without sending any part of them and accepts a mixed retry", async () => {
	const calls: { text: string; images?: ImageContent[]; files?: readonly CompanionFile[] }[] = [];
	const connection = link(
		async (text, _id, images, files) => {
			calls.push({ text, images, files });
		},
		{
			controls: {
				snapshot: () => ({ running: false, queue: [], agents: [], images: true, files: true }),
				execute: async () => {},
				dispose: () => {},
			},
		},
	);
	try {
		const { state } = await connection.next("state");
		const file = { name: "fixture.bin", data: "AP8=" };
		const empty = { name: "empty.txt", data: "" };
		const send = (request: string, files: unknown, images?: ImageContent[], text = "", revision = state.revision) => {
			connection.send({ type: "submit", id: "first", request, revision, text, images, files });
			return connection.next("result", frame => frame.request === request);
		};
		expect((await send("not-list", null)).error).toMatch(/list/i);
		expect((await send("untrusted-mime", [file, { ...empty, mimeType: "text/plain" }])).error).toMatch(
			/name and data/i,
		);
		expect((await send("no-name", [{ ...file, name: "" }])).error).toMatch(/name and data/i);
		expect((await send("bad-padding-bits", [file, { ...empty, data: "AR==" }])).error).toMatch(/base64/i);
		expect((await send("missing-padding", [{ ...file, data: "AP8" }])).error).toMatch(/base64/i);
		expect((await send("too-many", [file, empty, file, empty, file], [pixel])).error).toMatch(/up to four/i);
		const full = { ...file, data: "A".repeat(6 * 1024 * 1024) };
		expect((await send("too-large-together", [full], [pixel])).error).toMatch(/6 MiB/i);
		expect((await send("slash", [file], undefined, "  /clear")).error).toMatch(/not a command/i);
		expect(calls).toEqual([]);

		expect((await send("mixed", [file, empty], [pixel], "Compare the attachments.")).error).toBeUndefined();
		expect(calls).toEqual([{ text: "Compare the attachments.", images: [pixel], files: [file, empty] }]);

		connection.reconnect();
		const reconnected = (await connection.next("state")).state;
		expect((await send("stale-retry", [empty])).error).toMatch(/session changed/i);
		expect((await send("file-only", [empty], undefined, "", reconnected.revision)).error).toBeUndefined();
		expect(calls.slice(1)).toEqual([{ text: "", images: undefined, files: [empty] }]);
	} finally {
		connection.close();
	}
});

it("requires running upload support and binds retries to the validated attachment bytes", async () => {
	using dir = TempDir.createSync("companion-running-receipts-");
	const receipts = new CompanionReceipts(dir.path());
	const calls: ControlAction[] = [];
	let supported = false;
	let run = {};
	const connection = link(
		async () => {
			throw new Error("A running upload must not dispatch as an idle prompt");
		},
		{
			receipts,
			controls: {
				snapshot: () => ({
					running: true,
					runningInput: true,
					runningAttachments: supported ? true : undefined,
					images: true,
					files: true,
					queue: [],
					agents: [],
				}),
				inputRun: () => run,
				execute: async action => {
					calls.push(action);
				},
				dispose: () => {},
			},
		},
	);
	try {
		const { state: old } = await connection.next("state");
		const file = { name: connection.token, data: "AP8=" };
		const upload = { op: "steerAttached" as const, text: "", images: [pixel], files: [file] };
		const command = `${receipts.scope}:${crypto.randomUUID()}`;
		const send = (request: string, revision: string, action: object, id?: string) => {
			connection.send({ type: "control", id: "first", request, revision, action, command: id });
			return connection.next("result", frame => frame.request === request);
		};
		expect((await send("unsupported", old.revision, upload)).error).toMatch(/running attachments/i);
		supported = true;
		connection.bridge.changed();
		const { state: latest } = await connection.next(
			"state",
			frame => frame.state.controls?.runningAttachments === true,
		);
		expect((await send("stale", old.revision, upload)).error).toMatch(/session changed/i);
		expect((await send("invalid", latest.revision, { ...upload, files: [{ ...file, data: "AR==" }] })).error).toMatch(
			/base64/i,
		);
		expect((await send("empty", latest.revision, { op: "followUpAttached", text: "Do not send" })).error).toMatch(
			/add an attachment/i,
		);
		run = {};
		expect((await send("replaced-run", latest.revision, upload)).error).toMatch(/session changed/i);
		expect(calls).toEqual([]);

		const { state: current } = await connection.next("state", frame => frame.state.revision !== latest.revision);
		expect((await send("accepted", current.revision, upload, command)).error).toBeUndefined();
		expect((await send("retry", current.revision, upload, command)).error).toBeUndefined();
		expect(
			(await send("changed", current.revision, { ...upload, files: [{ ...file, data: "AP4=" }] }, command)).error,
		).toMatch(/different submission/i);
		expect(calls).toEqual([{ ...upload, files: [{ name: "file", data: file.data }] }]);
	} finally {
		connection.close();
	}
});

it("does not discard a file while still accepting the text when file support is absent", async () => {
	const submit = Promise.withResolvers<string>();
	const connection = link(async text => {
		submit.resolve(text);
	});
	try {
		const { state } = await connection.next("state");
		const action = { type: "submit", id: "first", revision: state.revision, text: "Inspect" };
		connection.send({ ...action, request: "file", files: [{ name: "empty.txt", data: "" }] });
		expect((await connection.next("result")).error).toMatch(/cannot accept file/i);
		connection.send({ ...action, request: "text" });
		expect((await connection.next("result")).error).toBeUndefined();
		expect(await submit.promise).toBe("Inspect");
	} finally {
		connection.close();
	}
});

it("projects image bytes in their own rows without leaking tool metadata or private images", async () => {
	const connection = link(async () => {});
	try {
		const gif: ImageContent = {
			type: "image",
			mimeType: "image/gif",
			data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
			url: "https://private/tool-output",
		};
		connection.session.messages.push(
			{ role: "user", content: [{ type: "text", text: "Look" }, pixel], timestamp: 1 },
			{ role: "user", content: [pixel], synthetic: true, timestamp: 2 },
			{ role: "user", content: [pixel], attribution: "agent", timestamp: 3 },
			{ role: "custom", customType: "hidden", content: [pixel], display: false, timestamp: 4 },
			{
				role: "toolResult",
				toolCallId: "read-id",
				toolName: "read",
				content: [{ type: "text", text: "Here are two images" }, gif, pixel],
				details: { path: "/private/host.png" },
				isError: false,
				timestamp: 5,
			},
			{
				role: "toolResult",
				toolCallId: "private-id",
				toolName: "read",
				content: [pixel],
				details: { __synthetic: true },
				isError: true,
				timestamp: 6,
			},
			assistantMessage([{ type: "text", text: "Preview" }, pixel, { type: "text", text: "Done" }]),
		);
		expect((await connection.next("state")).state.messages).toEqual([
			{ role: "user", text: "Look", timestamp: 1 },
			{ role: "image", text: `data:image/png;base64,${pixel.data}` },
			{ role: "toolResult", text: "Here are two images", timestamp: 5, tool: { id: "read-id", name: "read" } },
			{ role: "image", text: `data:image/gif;base64,${gif.data}` },
			{ role: "image", text: `data:image/png;base64,${pixel.data}` },
			{ role: "assistant", text: "Preview", timestamp: 1 },
			{ role: "image", text: `data:image/png;base64,${pixel.data}`, timestamp: 1 },
			{ role: "assistant", text: "Done", timestamp: 1 },
		]);
	} finally {
		connection.close();
	}
});

it("keeps inline images within the snapshot budget and leaves tickets for older images", async () => {
	const connection = link(async () => {});
	try {
		const newer = { ...pixel, data: pixel.data.padEnd(6 * 1024 * 1024, "B") };
		connection.session.messages.push(
			{ role: "user", content: [{ type: "text", text: "Old caption" }, pixel], timestamp: 1 },
			{ role: "user", content: [{ type: "text", text: "New caption" }, newer], timestamp: 2 },
		);
		const { state } = await connection.next("state");
		expect(state.messages).toEqual([
			{ role: "user", text: "Old caption", timestamp: 1 },
			{
				role: "image",
				text: `omp-attachment:${new Bun.CryptoHasher("sha256").update(Buffer.from(pixel.data, "base64")).digest("hex")}`,
			},
			{ role: "user", text: "New caption", timestamp: 2 },
			{ role: "image", text: `data:image/png;base64,${newer.data}` },
		]);
	} finally {
		connection.close();
	}
});

it("streams typed assistant raster bytes over five MiB without putting them in the state frame", async () => {
	const connection = link(async () => {});
	try {
		// The wire validates the format header. Trailing bytes exercise several chunks without rasterizing a large image.
		const raw = Buffer.alloc(5 * 1024 * 1024 + 9, 0x41);
		Buffer.from(pixel.data, "base64").copy(raw);
		const image = { ...pixel, data: raw.toString("base64").replace(/=+$/, ""), url: "file:///private.png" };
		connection.session.messages.push(assistantMessage([{ type: "text", text: "Preview" }, image]));
		const ticket = `omp-attachment:${new Bun.CryptoHasher("sha256").update(raw).digest("hex")}`;
		const { state } = await connection.next("state");
		expect(state.messages).toEqual([
			{ role: "assistant", text: "Preview", timestamp: 1 },
			{ role: "image", text: ticket, timestamp: 1 },
		]);
		const chunkSize = 768 * 1024;
		for (let offset = 0; offset < raw.length; offset += chunkSize) {
			connection.send({ type: "imagechunk", id: "first", branch: state.branch, ticket, offset });
			const { data, ...header } = await connection.next("imagechunk");
			expect(header).toEqual({ type: "imagechunk", ticket, offset, size: raw.length, mime: "image/png" });
			expect(Buffer.from(data, "base64").equals(raw.subarray(offset, offset + chunkSize))).toBe(true);
		}
		connection.send({ type: "imagechunk", id: "first", branch: state.branch, ticket, offset: raw.length });
		expect(await connection.next("imagechunk")).toEqual({
			type: "imagechunk",
			ticket,
			offset: raw.length,
			size: 0,
			mime: "",
			data: "",
		});
	} finally {
		connection.close();
	}
});

it("serves older history images only while their published branch is current", async () => {
	const oldImage = { ...pixel, data: pixel.data.padEnd(6 * 1024 * 1024 + 4, "A") };
	const oldBytes = Buffer.from(oldImage.data, "base64");
	const ticket = `omp-attachment:${new Bun.CryptoHasher("sha256").update(oldBytes).digest("hex")}`;
	const source: AgentMessage[] = [
		{
			role: "toolResult",
			toolCallId: "read-id",
			toolName: "read",
			content: [oldImage],
			isError: false,
			timestamp: 1,
		},
		...Array.from({ length: 200 }, (_, i): AgentMessage => ({
			role: "user",
			content: `New message ${i}`,
			timestamp: i + 2,
		})),
	];
	const connection = link(async () => {}, { history: () => source });
	try {
		const { state } = await connection.next("state");
		expect(state.messages.some(row => row.role === "image")).toBe(false);
		const action = { type: "imagechunk", id: "first", branch: state.branch, ticket, offset: oldBytes.length - 2 };
		connection.send(action);
		expect((await connection.next("imagechunk")).size).toBe(0);

		connection.send({
			type: "history",
			id: "first",
			branch: state.branch,
			request: "older",
			before: state.history.before,
		});
		const page = await connection.next("history");
		expect(page.messages.at(-1)).toEqual({ role: "image", text: ticket });
		connection.send(action);
		const tail = await connection.next("imagechunk");
		expect(tail.data).toBe(oldBytes.subarray(action.offset).toString("base64"));
		expect(tail.size).toBe(oldBytes.length);

		connection.send({ ...action, id: "another-session" });
		expect((await connection.next("imagechunk")).size).toBe(0);
		connection.session.navigation++;
		connection.send(action);
		expect((await connection.next("imagechunk")).size).toBe(0);
	} finally {
		connection.close();
	}
});

it("does not issue a ticket from a text reference, a hidden image, or masked raster bytes", async () => {
	const hidden = { ...pixel, data: pixel.data.padEnd(6 * 1024 * 1024 + 4, "A") };
	const masked = { ...pixel, data: `${hidden.data}secretRASTER` };
	const connection = link(async () => {}, { mask: text => text.replaceAll("secretRASTER", "[masked]") });
	try {
		const ticket = `omp-attachment:${new Bun.CryptoHasher("sha256").update(Buffer.from(hidden.data, "base64")).digest("hex")}`;
		const maskedTicket = `omp-attachment:${new Bun.CryptoHasher("sha256").update(Buffer.from(masked.data, "base64")).digest("hex")}`;
		connection.session.messages.push(
			{ role: "custom", customType: "hidden", content: [hidden], display: false, timestamp: 1 },
			{ role: "user", content: ticket, timestamp: 2 },
			assistantMessage([masked]),
		);
		const { state } = await connection.next("state");
		expect(state.messages).toEqual([{ role: "user", text: ticket, timestamp: 2 }]);
		for (const denied of [ticket, maskedTicket]) {
			connection.send({ type: "imagechunk", id: "first", branch: state.branch, ticket: denied, offset: 0 });
			expect((await connection.next("imagechunk")).data).toBe("");
		}
	} finally {
		connection.close();
	}
});

it("bounds the public transcript, omits hidden messages, and marks terminal-only input as busy", async () => {
	const connection = link(async () => {});
	try {
		await connection.next("state");
		for (let i = 0; i < 240; i++) {
			connection.session.messages.push({ role: "user", content: `${i}:${"界".repeat(8_200)}`, timestamp: i });
		}
		connection.session.messages.push({
			role: "custom",
			customType: "private",
			content: "hidden-hook-data",
			display: false,
			timestamp: 240,
		});
		connection.commands.push("new-extension-command");
		connection.bridge.commandsChanged();
		const finish = connection.bridge.presentDialog();
		const { state } = await connection.next("state", frame => frame.state.session.busy);
		expect(state.notice).toMatch(/terminal/i);
		expect(state.decision).toBeUndefined();
		expect(state.commands).toContain("new-extension-command");
		expect(state.messages[0]?.text).toMatch(/omitted/i);
		expect(state.messages.at(-1)?.text).toBe(`239:${"界".repeat(8_200)}`);
		expect(JSON.stringify(state.messages)).not.toContain("hidden-hook-data");
		expect(Buffer.byteLength(JSON.stringify(state.messages))).toBeLessThan(540_000);
		finish();
		await connection.next("state", frame => !frame.state.session.busy);
	} finally {
		connection.close();
	}
});

it("publishes masked todo phases and clears them without a transcript change", async () => {
	let phases: TodoPhase[] = [];
	const connection = link(async () => {}, {
		todos: () => phases,
		mask: text => text.replaceAll("secret-name", "[private]"),
	});
	try {
		const { state: initial } = await connection.next("state");
		const phase = {
			name: "Deliver secret-name",
			tasks: [
				{ content: "Draft", status: "completed", notes: ["private note"] },
				{ content: `Review ${connection.token}`, status: "in_progress", details: "private details" },
				{ content: "Publish", status: "pending" },
				{ content: "Old path", status: "abandoned" },
			] satisfies TodoPhase["tasks"],
			extra: "private phase data",
		};
		phases = [phase];
		// No message, revision change, or event announces this update.
		const { state: updated } = await connection.next("state");
		expect(updated.revision).toBe(initial.revision);
		expect(updated.messages).toEqual(initial.messages);
		expect(updated.todos).toEqual([
			{
				name: "Deliver [private]",
				tasks: [
					{ content: "Draft", status: "completed" },
					{ content: "Review [redacted]", status: "in_progress" },
					{ content: "Publish", status: "pending" },
					{ content: "Old path", status: "abandoned" },
				],
			},
		]);
		phases = [];
		const { state: cleared } = await connection.next("state");
		expect(cleared.revision).toBe(initial.revision);
		expect(cleared.todos).toEqual([]);
	} finally {
		connection.close();
	}
});

it("masks asynchronous command results and drops updates after a branch switch", async () => {
	let publish: ((output: CommandOutput) => void) | undefined;
	const connection = link(
		async () => {
			publish = commandOutput.getStore()?.publish;
		},
		{
			controls: {
				snapshot: () => ({ running: false, queue: [], agents: [] }),
				execute: async () => {},
				dispose: () => {},
			},
			mask: text => text.replaceAll("sensitive", "[masked]"),
		},
	);
	try {
		const { state } = await connection.next("state");
		connection.send({ type: "submit", id: "first", request: "cmd", revision: state.revision, text: "/demo" });
		expect((await connection.next("result")).error).toBeUndefined();
		expect(publish).toBeDefined();
		publish!({ title: "A sensitive title", text: "sensitive", status: "running" });
		const { state: first } = await connection.next("state", f => !!f.state.controls?.output);
		expect(first.controls?.output).toEqual({ title: "A [masked] title", text: "[masked]", status: "running" });
		connection.session.navigation++;
		publish!({ title: "Old", text: "wrong branch", status: "complete" });
		connection.bridge.changed();
		const { state: next } = await connection.next("state", f => f.state.revision !== first.revision);
		expect(next.controls?.output).toBeUndefined();
	} finally {
		connection.close();
	}
});

const sideSessions = useSessionHarness();

it("streams and replies to the current side answer without sending anything to the main run", async () => {
	const pending = Array.from({ length: 3 }, () =>
		Promise.withResolvers<{ stream: AssistantMessageEventStream; messages: Message[] }>(),
	);
	let turn = 0;
	const providerError = {
		...assistantMessage([]),
		stopReason: "error" as const,
		errorMessage: "Side model unavailable",
	};
	const { session, sessionManager, settings, agent } = sideSessions.create({
		config: {
			sideStreamFn: (_model, context, options) => {
				const stream = new AssistantMessageEventStream();
				options?.signal?.addEventListener(
					"abort",
					() => stream.push({ type: "error", reason: "error", error: providerError }),
					{ once: true },
				);
				pending[turn++]!.resolve({ stream, messages: context.messages });
				return stream;
			},
		},
	});
	const mainMessage = { role: "user" as const, content: "Keep working on the main task", timestamp: 1 };
	agent.replaceMessages([mainMessage]);
	const controller = new BtwController(createInteractiveModeContext({ session, sessionManager, settings }));
	let running = false;
	const connection = link(
		async text => {
			if (!(await controller.start(text.slice("/btw ".length)))) throw new Error("Side question did not start");
		},
		{
			controls: {
				snapshot: () => ({ running, queue: [], agents: [] }),
				execute: async () => {
					throw new Error("Side reply was routed to the main controls");
				},
				dispose: () => {},
			},
			mask: text => text.replaceAll("private-word", "[masked]"),
		},
	);
	const waitForOutput = async (where: (output: CommandOutput) => boolean) => {
		const { state } = await connection.next("state", frame => {
			const output = frame.state.controls?.output;
			return !!output && where(output);
		});
		return { state, output: state.controls!.output! };
	};
	const reply = (state: StateFrame["state"], request: string, target: string, text: string) => {
		connection.send({
			type: "control",
			id: "first",
			request,
			revision: state.revision,
			action: { op: "reply", target, text },
		});
		return connection.next("result", frame => frame.request === request);
	};
	try {
		const { state } = await connection.next("state");
		connection.send({ type: "submit", id: "first", request: "cmd", revision: state.revision, text: "/btw Why?" });
		expect((await connection.next("result")).error).toBeUndefined();
		const { stream: first } = await pending[0]!.promise;
		const partial = "First thought: private-word";
		first.push({
			type: "text_delta",
			contentIndex: 0,
			delta: partial,
			partial: assistantMessage([{ type: "text", text: partial }]),
		});
		const streamed = await waitForOutput(output => output.status === "running" && !!output.text);
		expect(streamed.output).toEqual({
			id: expect.any(String),
			title: "Side question: Why?",
			text: "First thought: [masked]",
			status: "running",
		});
		expect((await reply(streamed.state, "early", streamed.output.id!, "Too soon")).error).toMatch(/side answer/i);

		running = true;
		connection.session.busy = true;
		first.push({
			type: "done",
			reason: "stop",
			message: assistantMessage([{ type: "text", text: `${partial}. End of first answer.` }]),
		});
		const completed = await waitForOutput(output => output.status === "complete");
		expect(completed.state.session.busy).toBe(true);
		expect(completed.output).toEqual({
			...streamed.output,
			text: "First thought: [masked]. End of first answer.",
			status: "complete",
			replyTo: streamed.output.id,
		});

		const followed = reply(completed.state, "accepted", completed.output.replyTo!, "/new");
		const duplicate = reply(completed.state, "duplicate", completed.output.replyTo!, "Duplicate question");
		expect((await followed).error).toBeUndefined();
		expect((await duplicate).error).toBeDefined();
		const { stream: second, messages } = await pending[1]!.promise;
		const replay = messageTexts(messages).join("\n");
		expect(replay).toContain("Why?");
		expect(replay).toContain("End of first answer.");
		expect(replay).toContain("/new");
		expect(replay).not.toContain("Duplicate question");

		second.push({
			type: "done",
			reason: "stop",
			message: assistantMessage([{ type: "text", text: "Answer to the second side question only." }]),
		});
		const followUp = await waitForOutput(output => output.status === "complete" && output.id !== completed.output.id);
		expect(followUp.output).toEqual({
			id: expect.any(String),
			title: "Side question: /new",
			text: "Answer to the second side question only.",
			status: "complete",
			replyTo: followUp.output.id,
		});
		expect((await reply(followUp.state, "stale", completed.output.replyTo!, "Wrong answer")).error).toMatch(
			/side answer/i,
		);
		const refreshed = await waitForOutput(output => output.replyTo === followUp.output.replyTo);
		expect(
			(await reply(refreshed.state, "failure", followUp.output.replyTo!, "One more question")).error,
		).toBeUndefined();
		const { stream: third } = await pending[2]!.promise;
		third.push({ type: "error", reason: "error", error: providerError });
		const failed = await waitForOutput(output => output.status === "error");
		expect(failed.output.text).toBe("Side model unavailable");
		expect(failed.output.replyTo).toBeUndefined();
		expect(session.messages).toEqual([mainMessage]);
		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekFollowUpQueue()).toEqual([]);
	} finally {
		connection.close();
		await controller.dispose();
	}
});

it("refuses immediate input for a replaced run and never repeats a request at the same revision", async () => {
	let run = {};
	const submissions: string[] = [];
	const connection = link(async () => {}, {
		controls: {
			snapshot: () => ({ running: true, immediate: true, queue: [], agents: [] }),
			inputRun: () => run,
			execute: async action => {
				if (action.op === "immediate" && action.text) submissions.push(action.text);
			},
			dispose: () => {},
		},
	});
	const send = (request: string, revision: string) =>
		connection.send({
			type: "control",
			id: "first",
			request,
			revision,
			action: { op: "immediate", text: "Replacement" },
		});
	try {
		const { state: original } = await connection.next("state");
		expect(original.controls?.immediate).toBe(true);
		run = {}; // No idle snapshot between runs.
		send("old", original.revision);
		expect((await connection.next("result", frame => frame.request === "old")).error).toMatch(/session changed/i);
		const { state: current } = await connection.next("state", frame => frame.state.revision !== original.revision);
		send("current", current.revision);
		expect((await connection.next("result", frame => frame.request === "current")).error).toBeUndefined();
		send("repeat", current.revision);
		expect((await connection.next("result", frame => frame.request === "repeat")).error).toMatch(/session changed/i);
		expect(submissions).toEqual(["Replacement"]);
	} finally {
		connection.close();
	}
});

it("invalidates stale controls when text moves between the two queues", async () => {
	let steering = 1;
	const connection = link(async () => {}, {
		controls: {
			snapshot: () => ({ running: true, queue: ["Same text"], steering, agents: [] }),
			execute: async () => {
				throw new Error("Stale queue controls reached execution");
			},
			dispose: () => {},
		},
	});
	try {
		const { state: initial } = await connection.next("state");
		steering = 0;
		connection.bridge.changed();
		const { state: moved } = await connection.next("state");
		expect(moved.controls?.queue).toEqual(initial.controls?.queue);
		expect(moved.controls?.steering).toBe(0);
		connection.send({
			type: "control",
			id: "first",
			request: "recall-old-queue",
			revision: initial.revision,
			action: { op: "recall" },
		});
		expect((await connection.next("result")).error).toMatch(/session changed/i);
	} finally {
		connection.close();
	}
});

it("fences queue edits by the published target even when a replacement has the same preview", async () => {
	let target = "first-target";
	let body = "";
	let queued = true;
	let attachments = ["Image #1", "private-filename"];
	let calls = 0;
	const connection = link(async () => {}, {
		mask: text => text.replaceAll("private-filename", "[redacted]"),
		controls: {
			snapshot: () => ({
				running: true,
				agents: [],
				queue: queued ? ["Same preview"] : [],
				queueTargets: queued ? [{ id: target, text: body, attachments }] : undefined,
			}),
			execute: async action => {
				calls++;
				if (action.op === "editQueued") {
					target = "replacement-target";
					body = action.text!;
				} else if (action.op === "editQueuedAttached") {
					target = "removed-target";
					attachments = attachments.filter((_, i) => !action.remove.includes(i));
					body = action.text;
				} else if (action.op === "cancelQueued") queued = false;
			},
			dispose: () => {},
		},
	});
	try {
		const { state: initial } = await connection.next("state");
		expect(initial.controls?.queueTargets).toEqual([
			{ id: target, text: "", attachments: ["Image #1", "[redacted]"] },
		]);
		connection.send({
			type: "control",
			id: "first",
			request: "edit",
			revision: initial.revision,
			action: { op: "editQueued", target, text: "New full text\nwith second line" },
		});
		expect((await connection.next("result")).error).toBeUndefined();
		const { state: edited } = await connection.next("state");
		expect(edited.controls?.queue).toEqual(initial.controls?.queue);
		expect(edited.controls?.queueTargets).toEqual([
			{ id: target, text: body, attachments: ["Image #1", "[redacted]"] },
		]);
		connection.send({
			type: "control",
			id: "first",
			request: "old-target",
			revision: edited.revision,
			action: { op: "cancelQueued", target: "first-target" },
		});
		expect((await connection.next("result")).error).toMatch(/no longer available/i);
		const remove = (request: string, index: number) => {
			connection.send({
				type: "control",
				id: "first",
				request,
				revision: edited.revision,
				action: { op: "editQueuedAttached", target, text: "", remove: [index] },
			});
			return connection.next("result", frame => frame.request === request);
		};
		expect((await remove("invalid-index", 2)).error).toMatch(/no longer available/i);
		expect(calls).toBe(1);
		expect((await remove("remove-original-image", 0)).error).toBeUndefined();
		const { state: removed } = await connection.next("state");
		expect(removed.controls?.queueTargets).toEqual([{ id: target, text: "", attachments: ["[redacted]"] }]);

		queued = false;
		connection.bridge.changed();
		const { state: delivered } = await connection.next("state");
		expect(delivered.controls?.queueTargets).toBeUndefined();
		connection.send({
			type: "control",
			id: "first",
			request: "delivered-target",
			revision: removed.revision,
			action: { op: "cancelQueued", target },
		});
		expect((await connection.next("result")).error).toMatch(/session changed/i);
		expect(calls).toBe(2);
	} finally {
		connection.close();
	}
});

it("assembles bounded chunks into typed images only at submission", async () => {
	const original = Buffer.concat([Buffer.from(pixel.data, "base64"), Buffer.alloc(UPLOAD_CHUNK)]);
	const submitted: ImageContent[] = [];
	const connection = link(
		async (_text, _id, images) => {
			if (images) for (const image of images) submitted.push(image);
		},
		{
			controls: {
				snapshot: () => ({ running: false, agents: [], queue: [], images: true, files: true }),
				execute: async () => {},
				dispose: () => {},
			},
		},
	);
	try {
		const { state } = await connection.next("state");
		const { branch, revision } = state;
		const id = state.session.id;
		const request = "upload";
		connection.send({
			type: "uploadstart",
			id,
			branch,
			revision,
			request,
			index: 0,
			attachment: { kind: "image", mime: pixel.mimeType, size: original.length },
		});
		expect(await connection.next("uploadack")).toEqual({ type: "uploadack", request, index: 0, offset: 0 });
		for (let offset = 0; offset < original.length; offset += UPLOAD_CHUNK) {
			const end = Math.min(offset + UPLOAD_CHUNK, original.length);
			connection.send({
				type: "uploadchunk",
				id,
				request,
				index: 0,
				offset,
				data: original.subarray(offset, end).toString("base64"),
			});
			expect(await connection.next("uploadack")).toEqual({ type: "uploadack", request, index: 0, offset: end });
		}
		expect(submitted).toEqual([]);
		connection.send({ type: "uploadsubmit", id, request, revision, text: "", mode: "submit" });
		expect(await connection.next("result")).toEqual({ type: "result", id, request });
		expect(submitted).toEqual([{ ...pixel, data: original.toString("base64") }]);
	} finally {
		connection.close();
	}
});

it("does not remove a large queued draft until its entire preview is read", async () => {
	const image = { ...pixel, data: pixel.data + "AAAA".repeat(UPLOAD_CHUNK * 2) };
	const originalSize = Buffer.byteLength(image.data, "base64");
	const target = { id: "steer", text: "Review", attachments: ["Image #1"] };
	const request = "preview";
	let queued = true;
	const connection = link(async () => {}, {
		controls: {
			snapshot: () => ({
				running: true,
				agents: [],
				queue: queued ? [target.text] : [],
				queueTargets: queued ? [target] : [],
				queueOrder: queued ? [target.id] : [],
				steering: queued ? 1 : 0,
			}),
			execute: async action => {
				if (action.op === "previewQueued") return { images: [image], files: [] };
				if (action.op === "recallQueued") queued = false;
			},
			dispose: () => {},
		},
	});
	try {
		const { state } = await connection.next("state");
		const id = state.session.id;
		const revision = state.revision;
		const targets = [target.id];
		connection.send({ type: "control", id, revision, request, action: { op: "previewQueuedStream", targets } });
		expect(await connection.next("queuepreviewstream")).toEqual({
			type: "queuepreviewstream",
			id,
			request,
			attachments: [{ kind: "image", mime: pixel.mimeType, size: originalSize }],
		});
		const recall = (request: string, queuePreview: string) =>
			connection.send({
				type: "control",
				id,
				revision,
				request,
				queuePreview,
				action: { op: "recallQueued", targets },
			});
		recall("early", request);
		expect((await connection.next("result")).error).toMatch(/recover the queued attachments/i);
		for (let offset = 0; offset < originalSize; offset += UPLOAD_CHUNK) {
			connection.send({ type: "queuepreviewnext", id, request, index: 0, offset });
			const chunk = await connection.next("queuepreviewchunk");
			const start = (offset / 3) * 4;
			expect(chunk).toEqual({
				type: "queuepreviewchunk",
				request,
				index: 0,
				offset,
				data: image.data.slice(start, start + (UPLOAD_CHUNK / 3) * 4),
			});
		}
		recall("not-owner", "wrong-preview");
		expect((await connection.next("result")).error).toMatch(/recover the queued attachments/i);
		expect(queued).toBe(true);
		recall("full", request);
		expect(await connection.next("result")).toEqual({ type: "result", id, request: "full" });
		expect(queued).toBe(false);
	} finally {
		connection.close();
	}
});

it("keeps queued uploads private until a current preview, then accepts only that exact recall", async () => {
	let queue = [
		{ id: "steer", text: "Keep this text", attachments: ["Image #1", "private-filename"] },
		{ id: "earlier", text: "Other follow-up" },
		{ id: "last", text: "Latest follow-up" },
	];
	let order = ["earlier", "steer", "last"];
	const file = { name: "private-filename", data: "AP8=" };
	const connection = link(async () => {}, {
		mask: text => text.replaceAll("private-filename", "[redacted]"),
		controls: {
			snapshot: () => ({
				running: true,
				agents: [],
				queue: queue.map(item => item.text),
				queueTargets: queue,
				queueOrder: order,
				steering: queue.length ? 1 : 0,
			}),
			execute: async action => {
				if (action.op === "previewQueued") return { images: [pixel], files: [file] };
				if (action.op === "recallQueued") {
					queue = [];
					order = [];
				}
			},
			dispose: () => {},
		},
	});
	try {
		const { state } = await connection.next("state");
		expect(JSON.stringify(state)).not.toContain(pixel.data);
		expect(JSON.stringify(state)).not.toContain(file.data);
		const send = (
			op: "previewQueued" | "recallQueued",
			targets: string[],
			request: string,
			revision = state.revision,
		) => connection.send({ type: "control", id: "first", request, revision, action: { op, targets } });
		const targets = ["steer", "last"];
		send("recallQueued", targets, "without-preview");
		expect((await connection.next("result")).error).toMatch(/recover.*attachments/i);
		expect(queue.map(item => item.id)).toEqual(["steer", "earlier", "last"]);
		send("previewQueued", targets, "preview");
		expect(await connection.next("queuepreview")).toEqual({
			type: "queuepreview",
			id: "first",
			request: "preview",
			images: [{ mimeType: pixel.mimeType, data: pixel.data }],
			files: [{ name: "[redacted]", data: file.data }],
		});
		send("recallQueued", ["steer"], "not-a-suffix");
		expect((await connection.next("result")).error).toMatch(/cannot be restored/i);
		order = ["steer", "earlier", "last"];
		connection.bridge.changed();
		const { state: updated } = await connection.next(
			"state",
			frame => frame.state.controls?.queueOrder?.[0] === "steer",
		);
		expect(updated.controls?.queueTargets).toEqual(state.controls?.queueTargets);
		send("recallQueued", targets, "old-revision");
		expect((await connection.next("result")).error).toMatch(/session changed/i);
		send("recallQueued", order, "preview-no-longer-current", updated.revision);
		expect((await connection.next("result")).error).toMatch(/recover.*attachments/i);
		send("previewQueued", order, "new-preview", updated.revision);
		await connection.next("queuepreview");
		send("recallQueued", order, "confirmed", updated.revision);
		expect(await connection.next("result")).toEqual({ type: "result", request: "confirmed", id: "first" });
		expect(queue).toEqual([]);
	} finally {
		connection.close();
	}
});

it("does not post synthetic turn errors to the invoking terminal's notification directory", async () => {
	using dir = TempDir.createSync("companion-inherited-alerts-");
	const original = Bun.env.OMP_COMPANION_ALERT_DIR;
	Bun.env.OMP_COMPANION_ALERT_DIR = dir.path();
	try {
		const connection = link(async () => {});
		try {
			await connection.next("state");
			connection.bridge.onSessionEvent({
				type: "agent_end",
				messages: [{ ...assistantMessage([]), stopReason: "error" }],
			});
			expect(fs.readdirSync(dir.path())).toEqual([]);
		} finally {
			connection.close();
		}
	} finally {
		if (original === undefined) delete Bun.env.OMP_COMPANION_ALERT_DIR;
		else Bun.env.OMP_COMPANION_ALERT_DIR = original;
	}
});

it("shows one safe error after a live turn settles without dropping the partial reply", async () => {
	const connection = link(async () => {});
	try {
		const { session, bridge } = connection;
		await connection.next("state");
		const partial = assistantMessage([{ type: "text", text: "Partial answer" }]);
		const failed: AssistantMessage = {
			...partial,
			content: [...partial.content, { type: "toolCall", id: "read", name: "read", arguments: {} }],
			stopReason: "error",
			errorMessage: `connection reset: ${connection.token} [unknown credential](private.txt)`,
		};
		session.messages.push({ role: "user", content: "Prompt", timestamp: 1 }, failed);
		session.busy = true;
		bridge.onSessionEvent({ type: "message_end", message: failed });
		const busy = (await connection.next("state")).state;
		expect(busy.messages.map(row => row.role)).toEqual(["user", "assistant", "toolCall"]);
		expect(busy.messages[1]?.text).toBe("Partial answer");

		session.busy = false;
		bridge.onSessionEvent({ type: "agent_end", messages: [failed] });
		const final = (await connection.next("state")).state;
		expect(final.messages).toEqual([
			...busy.messages,
			{ role: "assistantError", text: "The connection to the provider failed." },
		]);
		expect(final.stream).toBe("");
		expect(JSON.stringify(connection.received)).not.toMatch(
			/unknown credential|private\.txt|TestCompanionBearerToken/,
		);
	} finally {
		connection.close();
	}
});

it("shows empty terminal failures in subagent chat without surfacing recovered attempts", () => {
	const chat = new CompanionAgentChat();
	const prompt: AgentMessage = { role: "user", content: "Question", timestamp: 1 };
	const attempt: AssistantMessage = {
		...assistantMessage([]),
		stopReason: "error",
		errorStatus: 429,
		errorMessage: "private provider detail",
	};
	const steer: AgentMessage = { role: "user", content: "Focus on the detail", steering: true, timestamp: 2 };
	const source = { messages: [prompt, attempt, steer], partial: null, running: true, mask: (text: string) => text };
	const open = chat.read({ version: "" }, source);
	expect(open.messages?.map(row => row.role)).toEqual(["user", "user"]);

	const recovered: AssistantMessage = {
		...attempt,
		retryRecovery: {
			kind: "auto-retry",
			status: "recovered",
			attempt: 1,
			recovery: "plain",
			note: "retried",
			recoveredAt: "2026-12-27T00:00:00Z",
		},
	};
	const later: AgentMessage = { role: "user", content: "Another question", timestamp: 2 };
	const empty: AssistantMessage = { ...assistantMessage([]), stopReason: "error" };
	const final = chat.read(
		{ version: open.version },
		{
			...source,
			running: false,
			messages: [
				prompt,
				recovered,
				steer,
				assistantMessage([{ type: "text", text: "Recovered answer" }]),
				later,
				empty,
			],
		},
	);
	expect(final.messages).toEqual([
		{ role: "user", text: "Question", timestamp: 1 },
		{ role: "user", text: "Focus on the detail", timestamp: 2 },
		{ role: "assistant", text: "Recovered answer", timestamp: 1 },
		{ role: "user", text: "Another question", timestamp: 2 },
		{ role: "assistantError", text: "The assistant could not finish the reply." },
	]);
});

it("keeps the masked IRC envelope intact even when its body spans history pages", async () => {
	const connection = link(async () => {}, { mask: text => text.replaceAll("synthetic-secret", "[masked]") });
	try {
		const header = "<irc>\nIncoming IRC message from agent `Review`:\n\n";
		const close = "\n</irc>";
		const send = (body: string) =>
			connection.session.messages.push({
				role: "custom",
				customType: "irc:incoming",
				content: header + body + close,
				display: true,
				timestamp: 1,
			});
		const first = `${"é".repeat(4100)} synthetic-secret final line`;
		send(first);
		const expected = { role: "custom", text: header + first.replace("synthetic-secret", "[masked]") + close };
		expect((await connection.next("state")).state.messages).toEqual([expected]);

		const huge = `Start ${connection.token} ${"界".repeat(190_000)} end`;
		send(huge);
		connection.bridge.changed();
		const { state } = await connection.next("state");
		connection.send({
			type: "history",
			id: "first",
			request: "irc",
			branch: state.branch,
			before: state.history.before,
		});
		const older = await connection.next("history");
		expect(older.messages[0]).toEqual(expected);
		const pages = [older.messages[1]!, state.messages.at(-1)!];
		for (const page of pages) {
			expect(page.text.startsWith(header) && page.text.endsWith(close)).toBe(true);
			expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(512 * 1024);
		}
		expect(pages.map(page => page.text.slice(header.length, -close.length)).join("")).toBe(
			huge.replace(connection.token, "[redacted]"),
		);
	} finally {
		connection.close();
	}
});

it("shows explicitly classified, masked reasoning in completed and paged transcripts", async () => {
	const connection = link(async () => {}, { mask: text => text.replaceAll("synthetic-secret", "[masked]") });
	try {
		connection.session.messages.push(
			assistantMessage([
				{ type: "thinking", thinking: "unclassified" },
				{
					type: "thinking",
					summary: false,
					thinking: "Checking synthetic-secret in [a file](./private.txt)",
					itemId: "opaque item ID",
				},
				{ type: "thinking", summary: true, thinking: `Review ${connection.token}`, thinkingSignature: "opaque" },
				{ type: "thinking", summary: false, thinking: "", thinkingSignature: "opaque only" },
				{ type: "thinking", summary: false, thinking: "... …" },
				{ type: "thinking", summary: true, thinking: " reasoning unavailable " },
				{ type: "thinking", summary: false, thinking: "Signed narration", narration: true },
				{ type: "text", text: "**Ready" },
				{ type: "redactedThinking", data: "encrypted block" },
				{ type: "text", text: "now**" },
			]),
		);
		const expected = [
			{ role: "reasoning", text: "", reasoningText: "Checking [masked] in [a file](./private.txt)" },
			{ role: "reasoningSummary", text: "", reasoningText: "Review [redacted]" },
			{ role: "assistant", text: "**Ready\nnow**", timestamp: 1 },
		];
		const { state } = await connection.next("state");
		expect(state.messages).toEqual(expected);
		expect(state.reasoning).toBeUndefined();

		for (let index = 0; index < 200; index++) {
			connection.session.messages.push({ role: "user", content: `Prompt ${index}`, timestamp: index + 2 });
		}
		connection.bridge.changed();
		const { state: latest } = await connection.next("state");
		connection.send({
			type: "history",
			id: "first",
			request: "older",
			branch: latest.branch,
			before: latest.history.before,
		});
		const older = await connection.next("history");
		expect(older.messages).toEqual(expected);
		expect(older.history.before).toEqual([0, 0]);
	} finally {
		connection.close();
	}
});

it("keeps provider reasoning, tool calls, and answers in source order across a page boundary", async () => {
	const connection = link(async () => {}, { mask: text => text.replaceAll("synthetic-secret", "[masked]") });
	try {
		const model = completionsModel({
			id: "gemini-4-neon",
			provider: "github-copilot",
			baseUrl: "https://api.githubcopilot.com",
			reasoning: true,
		});
		const call = (index: number, id: string, path: string) => ({
			tool_calls: [{ index, id, type: "function", function: { name: "read", arguments: JSON.stringify({ path }) } }],
		});
		const message = await streamOpenAICompletions(
			model,
			{ messages: [{ role: "user", content: "Read the files.", timestamp: 0 }] },
			{
				apiKey: "synthetic-key",
				fetch: async () =>
					deltaStream(
						[
							{ content: "Starting." },
							{ reasoning_text: "Check synthetic-secret first.", reasoning_opaque: "opaque state A" },
							call(0, "call_first", "a.txt"),
							{ content: "Now the second file." },
							{ reasoning_text: `Check ${connection.token} next.`, reasoning_opaque: "opaque state B" },
							call(1, "call_second", "b.txt"),
							{ content: "Finished." },
						],
						"tool_calls",
					),
			},
		).result();
		expect(message.stopReason).toBe("toolUse");
		const expected = [
			{ role: "assistant", text: "Starting.", timestamp: message.timestamp },
			{ role: "reasoning", text: "", reasoningText: "Check [masked] first." },
			{ role: "toolCall", text: "read", tool: { id: "call_first", name: "read", target: "a.txt" } },
			{ role: "assistant", text: "Now the second file.", timestamp: message.timestamp },
			{ role: "reasoning", text: "", reasoningText: "Check [redacted] next." },
			{ role: "toolCall", text: "read", tool: { id: "call_second", name: "read", target: "b.txt" } },
			{ role: "assistant", text: "Finished.", timestamp: message.timestamp },
		];

		await connection.next("state");
		connection.session.messages.push(message);
		connection.bridge.onSessionEvent({ type: "message_end", message });
		expect((await connection.next("state")).state.messages).toEqual(expected);

		for (let index = 0; index < 197; index++) {
			connection.session.messages.push({ role: "user", content: `Prompt ${index}`, timestamp: index + 2 });
		}
		connection.bridge.changed();
		const { state } = await connection.next("state");
		expect(state.history.before).toEqual([1, 3]);
		const latest = state.messages.slice(1, 4);
		expect(latest).toEqual(expected.slice(-3));
		connection.send({
			type: "history",
			id: "first",
			request: "interleaved-history",
			branch: state.branch,
			before: state.history.before,
		});
		const older = await connection.next("history");
		expect([...older.messages, ...latest]).toEqual(expected);
		expect(older.history.before).toEqual([0, 0]);
		expect(JSON.stringify(connection.received)).not.toMatch(/synthetic-secret|opaque state|TestCompanionBearerToken/);
	} finally {
		connection.close();
	}
});

it("places legacy activity before the answer across a history page boundary without duplicating its fallback", async () => {
	const connection = link(async () => {}, { mask: text => text.replaceAll("MASKED_PATH", "[path]") });
	try {
		await connection.next("state");
		connection.session.messages.push(
			{ ...assistantMessage([{ type: "text", text: "The edit is done." }]), provider: "agy" },
			{
				role: "custom",
				customType: "dev.arboreal.omp-antigravity.tool-log",
				display: true,
				content: "Separate notice",
				timestamp: 2,
			},
			{
				role: "custom",
				customType: "dev.arboreal.omp-antigravity.tool-log",
				display: true,
				content: '[agy approval · checker] ALLOW_ONCE "Read" — Read only.',
				timestamp: 3,
			},
			{
				role: "custom",
				customType: "external-agent-activity",
				display: true,
				excludeFromContext: true,
				content: "Long legacy dump",
				details: {
					provider: "agy",
					schemaVersion: 1,
					items: [
						{ kind: "tool", toolKind: "read", status: "cancelled", title: "Read", id: "private-read-id" },
						{
							kind: "tool",
							toolKind: "edit",
							status: "completed",
							title: "Edit",
							id: "private-edit-id",
							diffs: [{ path: "MASKED_PATH", oldLines: 1, newLines: 3, addedLines: 2, removedLines: 0 }],
						},
					],
				},
				timestamp: 4,
			},
			...Array.from({ length: 196 }, (_, index): AgentMessage => ({
				role: "user",
				content: `Prompt ${index}`,
				timestamp: 5 + index,
			})),
		);
		connection.bridge.changed();
		const { state } = await connection.next("state");
		expect(state.history.before).toEqual([1, 4]);
		connection.send({
			type: "history",
			id: "first",
			request: "legacy",
			branch: state.branch,
			before: state.history.before,
		});
		const earlier = await connection.next("history");
		expect([...earlier.messages, ...state.messages.slice(1, 5)]).toEqual([
			{ role: "custom", text: "Separate notice" },
			{
				role: "providerApproval",
				text: "",
				reasoningText: '[agy approval · checker] ALLOW_ONCE "Read" — Read only.',
			},
			{ role: "toolResult", text: "", tool: { id: "", name: "read", intent: "Read", failed: true } },
			{
				role: "toolResult",
				text: "diff: [path] (+2/-0, 1 → 3 lines)",
				tool: { id: "", name: "edit", intent: "Edit" },
			},
			{ role: "assistant", text: "The edit is done.", timestamp: 1 },
		]);
		expect(JSON.stringify(connection.received)).not.toMatch(/Long legacy dump|private-(read|edit)-id|MASKED_PATH/);
	} finally {
		connection.close();
	}
});

it("charges completed reasoning bodies to the page byte limit and resumes without losing rows", async () => {
	const connection = link(async () => {});
	try {
		const bodies = Array.from({ length: 65 }, (_, index) => `${String(index).padStart(4, "0")}${"é".repeat(4094)}`);
		connection.session.messages.push(
			assistantMessage(bodies.map(thinking => ({ type: "thinking", summary: false, thinking }))),
		);
		const { state } = await connection.next("state");
		expect(state.history.before).toEqual([1, 63]);
		expect(state.messages[0]?.text).toMatch(/omitted/i);
		const bytes = state.messages.reduce((sum, row) => sum + Buffer.byteLength(row.reasoningText ?? row.text), 0);
		expect(bytes).toBeLessThanOrEqual(512 * 1024);

		connection.send({
			type: "history",
			id: "first",
			request: "reasoning-budget-history",
			branch: state.branch,
			before: state.history.before,
		});
		const older = await connection.next("history");
		expect([...older.messages, ...state.messages.slice(1)].map(row => row.reasoningText)).toEqual(bodies);
		expect(older.history.before).toEqual([0, 0]);
	} finally {
		connection.close();
	}
});

it("pairs parallel calls in transcript order without serializing their payloads or synthetic results", async () => {
	const connection = link(async () => {}, { mask: text => text.replaceAll("private-path", "[private]") });
	try {
		const toolResult = (toolCallId: string, toolName: string, text: string, isError: boolean): AgentMessage => ({
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text }],
			details: { content: "private result metadata" },
			isError,
			timestamp: 2,
		});
		connection.session.messages.push(
			assistantMessage([
				{ type: "text", text: "Checking both" },
				{ type: "thinking", thinking: "private reasoning" },
				{
					type: "toolCall",
					id: "read-id",
					name: "read",
					intent: `Inspect file ${connection.token}`,
					arguments: { path: "/private-path/a", i: "ignored intent", content: "private file payload" },
				},
				{
					type: "toolCall",
					id: "bash-id",
					name: "bash",
					arguments: { command: "pwd", i: "Show working directory", env: { PASSWORD: "private env payload" } },
				},
				{
					type: "toolCall",
					id: connection.token,
					name: "search",
					arguments: { query: "界".repeat(2_000) },
				},
			]),
			toolResult("bash-id", "bash", `Failed: ${connection.token}`, true),
			toolResult("read-id", "read", "/repo/a", false),
			toolResult(connection.token, "search", "", false),
			{
				role: "toolResult",
				toolCallId: "skipped",
				toolName: "read",
				content: [{ type: "text", text: "private synthetic result" }],
				details: { __synthetic: true },
				isError: true,
				timestamp: 3,
			},
		);
		const { state } = await connection.next("state");
		const search = state.messages[3]?.tool?.target ?? "";
		expect(search).toMatch(/^界+…$/u);
		expect(Buffer.byteLength(search)).toBeLessThanOrEqual(1024);
		expect(state.messages).toEqual([
			{ role: "assistant", text: "Checking both", timestamp: 1 },
			{
				role: "toolCall",
				text: "read",
				tool: { id: "read-id", name: "read", target: "/[private]/a", intent: "Inspect file [redacted]" },
			},
			{
				role: "toolCall",
				text: "bash",
				tool: { id: "bash-id", name: "bash", target: "pwd", intent: "Show working directory" },
			},
			{ role: "toolCall", text: "search", tool: { id: "", name: "search", target: search } },
			{
				role: "toolResult",
				text: "Failed: [redacted]",
				timestamp: 2,
				tool: { id: "bash-id", name: "bash", failed: true },
			},
			{ role: "toolResult", text: "/repo/a", timestamp: 2, tool: { id: "read-id", name: "read" } },
			{ role: "toolResult", text: "", timestamp: 2, tool: { id: "", name: "search" } },
		]);
	} finally {
		connection.close();
	}
});

it("sends a masked Bash preview and keeps commands and results masked in the transcript and history", async () => {
	const secret = "known-secret";
	const obfuscator = new SecretObfuscator(
		[{ type: "plain", content: secret, mode: "replace", replacement: "密" }],
		"C".repeat(43),
	);
	obfuscator.setObfuscating(false);
	const connection = link(async () => {}, {
		maskOutput: (text, streaming) => outputMask(obfuscator, text, streaming),
	});
	try {
		const { bridge, session, token } = connection;
		const id = "bash-live";
		const historicalId = `bash-${secret}`;
		const command = `printf ${secret} ${token}`;
		const args = { command, i: `Print ${secret}`, env: { PASSWORD: "private env payload" } };
		const result = { content: [{ type: "text" as const, text: `final result ${secret} ${token}` }], details: {} };
		const toolResult = (toolCallId: string) => ({
			...result,
			role: "toolResult" as const,
			toolCallId,
			toolName: "bash",
			timestamp: 2,
			isError: false,
		});
		const older = { role: "user" as const, content: "older prompt", timestamp: 1 };
		session.busy = true;
		session.messages.push(
			older,
			assistantMessage([{ type: "toolCall", id: historicalId, name: "bash", arguments: args }]),
			toolResult(historicalId),
			assistantMessage([{ type: "toolCall", id, name: "bash", arguments: args }]),
		);
		const { state: initial } = await connection.next("state");
		expect(initial.messages.at(-1)?.tool).toEqual({
			id,
			name: "bash",
			target: "printf 密 [redacted]",
			intent: "Print 密",
		});
		expect(JSON.stringify(initial.messages)).not.toContain(secret);

		bridge.onSessionEvent({ type: "tool_execution_start", toolName: "bash", toolCallId: id, args });
		const tail = `${"界".repeat(10_921)}end `;
		const update = (text: string) =>
			bridge.onSessionEvent({
				type: "tool_execution_update",
				toolName: "bash",
				toolCallId: id,
				args,
				partialResult: {
					content: [{ type: "text", text }, pixel],
					details: { approvalInput: "terminal-only input" },
				},
			});
		update(`discarded ${secret}\x1b[31m${tail}\x1b[0m${token.slice(0, 10)}`);
		const stream = await connection.next("stream");
		expect(stream.commandPreview).toEqual({ id, command: "printf 密 [redacted]", output: tail });
		expect(Buffer.byteLength(stream.commandPreview!.output)).toBeLessThanOrEqual(32 * 1024);
		expect(JSON.stringify(stream)).not.toMatch(/known-sec|private env payload|terminal-only input|iVBORw0/);

		update("short replacement known-sec");
		const replacement = (await connection.next("stream")).commandPreview;
		expect(replacement?.output).toBe("short replacement ");
		connection.reconnect();
		const { state: reconnected } = await connection.next("state");
		expect(reconnected.commandPreview).toEqual(replacement);
		expect(reconnected.messages).toEqual(initial.messages);

		connection.send({
			type: "history",
			id: session.id,
			request: "before-live-bash",
			branch: reconnected.branch,
			before: [3, 0],
		});
		const history = await connection.next("history");
		expect(history).not.toHaveProperty("commandPreview");
		expect(history.messages).toEqual([
			{ role: "user", text: older.content, timestamp: older.timestamp },
			{
				role: "toolCall",
				text: "bash",
				tool: { id: "", name: "bash", target: "printf 密 [redacted]", intent: "Print 密" },
			},
			{
				role: "toolResult",
				text: "final result 密 [redacted]",
				timestamp: 2,
				tool: { id: "", name: "bash" },
			},
		]);

		const message = toolResult(id);
		bridge.onSessionEvent({ type: "tool_execution_end", toolName: "bash", toolCallId: id, result });
		session.messages.push(message);
		bridge.onSessionEvent({ type: "message_end", message });
		const { state: settled } = await connection.next("state");
		expect(settled.commandPreview).toBeUndefined();
		expect(settled.messages.at(-1)).toMatchObject({
			role: "toolResult",
			text: "final result 密 [redacted]",
			tool: { id },
		});
		expect(JSON.stringify(settled.messages)).not.toContain(secret);
	} finally {
		connection.close();
	}
});

it.each([false, true])(
	"streams Bash color through the live preview (managed: %s)",
	async managed => {
		const temp = TempDir.createSync("omp-companion-bash-color-");
		const manager = managed ? new AsyncJobManager({}) : undefined;
		const obfuscator = new SecretObfuscator(
			[{ type: "plain", content: "known-secret", mode: "replace", replacement: "[masked]" }],
			"C".repeat(43),
		);
		const connection = link(async () => {}, {
			maskOutput: (text, streaming) => outputMask(obfuscator, text, streaming),
		});
		const id = "colored-bash";
		const command = [
			"printf '\\033]0;untrusted title\\007\\033[1;38;2;8;127;254mhello\\033[8m\\n'",
			"until test -f next; do sleep 0.02; done",
			"printf 'world\\033[0m\\n'",
			"until test -f reveal; do sleep 0.02; done",
			"printf 'known-\\033[95msecret\\033[0m\\n'",
			"until test -f finish; do sleep 0.02; done",
		].join("; ");
		resetSettingsForTest();
		try {
			await Settings.init({ inMemory: true, cwd: temp.path() });
			const bash = new BashTool({
				cwd: temp.path(),
				getSessionId: () => temp.path(),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				hasUI: false,
				settings: Settings.isolated(),
				timedPromotion: false,
				asyncJobManager: manager,
			});
			const { session } = sideSessions.create({
				tools: [bash as unknown as AgentTool],
				mock: { responses: [toolCallResponse("bash", { command, timeout: 8 }, id), { content: ["done"] }] },
				agent: {
					transformToolResult: result =>
						obfuscator.withOutputRedaction(() => obfuscateToolResult(obfuscator, result)),
				},
			});
			const detach = session.subscribe(event => {
				connection.session.messages = [...session.messages];
				connection.bridge.onSessionEvent(event);
			});
			connection.session.busy = true;
			await connection.next("state");
			const pending = session.prompt("Show the colored command output.");
			try {
				const first = await connection.nextPreview("hello\n");
				expect(first.styledOutput).toBe("\x1b[1;38;2;8;127;254mhello\n");

				await Bun.write(temp.join("next"), "");
				const next = await connection.nextPreview("hello\nworld\n");
				expect(next.styledOutput).toBe("\x1b[1;38;2;8;127;254mhello\nworld\x1b[0m\n");
				connection.reconnect();
				expect((await connection.next("state")).state.commandPreview).toEqual(next);

				await Bun.write(temp.join("reveal"), "");
				const redacted = await connection.nextPreview("hello\nworld\n[masked]\n");
				expect(redacted).not.toHaveProperty("styledOutput");
				expect(JSON.stringify(redacted)).not.toContain("known-secret");
				await Bun.write(temp.join("finish"), "");
				await pending;

				const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === id);
				expect(JSON.stringify(result)).not.toMatch(/known-secret|styledOutput|\\u001b/);
				expect(result).toMatchObject({
					content: [{ type: "text", text: expect.stringContaining("world\n[masked]") }],
				});
			} finally {
				await Promise.all(["next", "reveal", "finish"].map(file => Bun.write(temp.join(file), "")));
				await pending;
				detach();
			}
		} finally {
			connection.close();
			await manager?.dispose();
			releaseShellSessions(temp.path());
			resetSettingsForTest();
			await temp.remove();
		}
	},
	12_000,
);

it("keeps parallel Bash previews independent and clears them when leaving the branch", async () => {
	const connection = link(async () => {});
	try {
		const { bridge, session } = connection;
		session.busy = true;
		const { state: initial } = await connection.next("state");
		const start = (id: string, toolName = "bash") =>
			bridge.onSessionEvent({ type: "tool_execution_start", toolName, toolCallId: id, args: { command: id } });
		const update = (id: string, text: string) =>
			bridge.onSessionEvent({
				type: "tool_execution_update",
				toolName: "bash",
				toolCallId: id,
				args: { command: id },
				partialResult: { content: [{ type: "text", text }], details: {} },
			});
		const end = (id: string) =>
			bridge.onSessionEvent({
				type: "tool_execution_end",
				toolName: "bash",
				toolCallId: id,
				result: { content: [{ type: "text", text: "completed text" }], details: {} },
			});

		start("earlier");
		expect((await connection.next("stream")).commandPreview).toEqual({
			id: "earlier",
			command: "earlier",
			output: "",
		});
		update("earlier", "earlier output");
		start("later");
		update("later", "later output");
		expect((await connection.next("stream")).commandPreview).toMatchObject({ id: "later", output: "later output" });

		end("earlier");
		update("later", "still running");
		update("earlier", "late update");
		start("not-bash", "read");
		start(connection.token);
		update(connection.token, "output for an unsafe call ID");
		expect((await connection.next("stream")).commandPreview).toMatchObject({ id: "later", output: "still running" });

		start("newest");
		update("newest", "newest output");
		expect((await connection.next("stream")).commandPreview?.id).toBe("newest");
		end("newest");
		expect((await connection.next("stream")).commandPreview).toMatchObject({ id: "later", output: "still running" });

		session.transitioning = true;
		bridge.changed();
		const cleared = await connection.next("stream");
		expect(cleared.branch).toBe(initial.branch);
		expect(cleared.commandPreview).toBeUndefined();
		session.navigation++;
		session.transitioning = false;
		update("later", "old branch output");
		const { state: next } = await connection.next("state");
		expect(next.branch).not.toBe(initial.branch);
		expect(next.commandPreview).toBeUndefined();

		start("current");
		update("current", "new branch output");
		end("later");
		expect((await connection.next("stream")).commandPreview).toMatchObject({
			id: "current",
			output: "new branch output",
		});
		end("current");
		expect((await connection.next("stream")).commandPreview).toBeUndefined();
	} finally {
		connection.close();
	}
});

it("counts tool metadata against the live transcript budget", async () => {
	const connection = link(async () => {});
	try {
		const name = "n".repeat(128);
		for (let i = 0; i < 66; i++) {
			connection.session.messages.push({
				role: "toolResult",
				toolCallId: `${i}`.padStart(256, "0"),
				toolName: name,
				content: [{ type: "text", text: "x".repeat(8 * 1024 - 384) }],
				isError: false,
				timestamp: i,
			});
		}
		const { state } = await connection.next("state");
		expect(state.messages[0]?.text).toMatch(/omitted/i);
		expect(state.messages.at(-1)?.tool?.id).toBe("65".padStart(256, "0"));
		const bytes = state.messages.reduce(
			(sum, row) => sum + Buffer.byteLength(row.text + (row.tool?.id ?? "") + (row.tool?.name ?? "")),
			0,
		);
		expect(bytes).toBeLessThanOrEqual(512 * 1024);
	} finally {
		connection.close();
	}
});

it("mirrors human steering but not synthetic or agent steering", async () => {
	const connection = link(async () => {});
	try {
		connection.session.messages.push(
			{ role: "user", content: "human steering text", timestamp: 1, steering: true, attribution: "user" },
			{ role: "user", content: "agent steering text", timestamp: 2, steering: true, attribution: "agent" },
			{ role: "user", content: "synthetic steering text", timestamp: 3, synthetic: true },
		);
		expect((await connection.next("state")).state.messages).toEqual([
			{ role: "user", text: "human steering text", timestamp: 1 },
		]);
	} finally {
		connection.close();
	}
});

it("clears outgoing reasoning without replacing the archived transcript or reviving it on reconnect", async () => {
	const connection = link(async () => {});
	try {
		connection.session.messages.push({ role: "user", content: "outgoing transcript", timestamp: 1 });
		await connection.next("state");
		const stale = assistantMessage([{ type: "thinking", summary: false, thinking: "outgoing reasoning" }]);
		connection.update({ type: "thinking_delta", contentIndex: 0, delta: "outgoing reasoning", partial: stale });
		expect((await connection.next("stream")).reasoning).toEqual([
			expect.objectContaining({ text: "outgoing reasoning", summary: false, active: true }),
		]);

		connection.session.transitioning = true;
		connection.session.messages = [];
		connection.bridge.changed();
		await connection.transitionViewed;
		expect((await connection.next("stream")).reasoning).toBeUndefined();
		connection.session.id = "next";
		connection.session.transitioning = false;
		connection.bridge.changed();
		const { state: next } = await connection.next("state", frame => frame.state.session.id === "next");
		expect(next.reasoning).toBeUndefined();
		connection.reconnect();
		expect((await connection.next("state")).state.reasoning).toBeUndefined();
		expect(connection.received.filter(frame => frame.type === "state" && frame.state.session.id === "first")).toEqual(
			[
				expect.objectContaining({
					state: expect.objectContaining({
						messages: [{ role: "user", text: "outgoing transcript", timestamp: 1 }],
					}),
				}),
			],
		);
	} finally {
		connection.close();
	}
});

it("leaves a user-owned terminal picker unanswerable remotely", async () => {
	initTheme();
	const connection = link(async () => {});
	const ctx = createInteractiveModeContext();
	const terminal = attachTerminal(ctx);
	try {
		await connection.next("state");
		const controller = new ExtensionUiController(ctx, () => connection.bridge);
		const selected = controller.showHookSelector("Unsaved terminal input", ["Keep", "Discard"], undefined, {
			kind: "user",
		});
		const { state } = await connection.next("state", frame => frame.state.session.busy);
		terminal.press("enter");
		expect(await selected).toBe("Keep");
		expect(state.decision).toBeUndefined();
		expect(state.notice).toMatch(/terminal/i);
	} finally {
		connection.close();
	}
});

it("can submit after a custom overlay is closed even before the extension calls done", async () => {
	initTheme();
	const accepted: string[] = [];
	const connection = link(async text => {
		accepted.push(text);
	});
	const ctx = createInteractiveModeContext();
	attachTerminal(ctx);
	const controller = new ExtensionUiController(ctx, () => connection.bridge);
	const mounted = Promise.withResolvers<() => void>();
	let done: (() => void) | undefined;
	const result = controller.showHookCustom<void>(
		(_ui, _theme, _keys, settle) => {
			done = settle;
			return new UiNode("text", { text: "Extension overlay" });
		},
		{ overlay: true, onHandle: handle => mounted.resolve(() => handle.close()) },
	);
	try {
		const close = await mounted.promise;
		const { state: open } = await connection.next("state", frame => frame.state.session.busy);
		close();
		connection.send({
			type: "submit",
			id: "first",
			revision: open.revision,
			request: "stale-overlay",
			text: "old prompt",
		});
		expect((await connection.next("result", frame => frame.request === "stale-overlay")).error).toMatch(/changed/);
		const { state } = await connection.next(
			"state",
			frame => !frame.state.session.busy && frame.state.revision !== open.revision,
		);
		connection.send({
			type: "submit",
			id: "first",
			revision: state.revision,
			request: "after-close",
			text: "next prompt",
		});
		expect((await connection.next("result", frame => frame.request === "after-close")).error).toBeUndefined();
		expect(accepted).toEqual(["next prompt"]);
	} finally {
		done?.();
		await result;
		connection.close();
	}
});

it("publishes context and compaction time independently without invalidating controls", async () => {
	let context: StateFrame["state"]["context"] = { tokens: 900, window: 1024 };
	let compactedAt: number | undefined;
	let reads = 0;
	const connection = link(async () => {}, {
		context: () => {
			reads++;
			return context;
		},
		compactedAt: () => compactedAt,
	});
	try {
		const { state: initial } = await connection.next("state");
		expect(initial.context).toEqual({ tokens: 900, window: 1024 });
		expect(initial.compactedAt).toBeUndefined();

		compactedAt = 100;
		connection.bridge.changed();
		const { state: compacted } = await connection.next("state");
		expect(compacted.compactedAt).toBe(100);
		expect(compacted.context).toEqual(initial.context);
		expect(compacted.revision).toBe(initial.revision);

		context = { tokens: 0, window: 2048 };
		connection.session.contextWindow = 2048;
		connection.bridge.changed();
		const { state: refreshed } = await connection.next("state");
		expect(refreshed.context).toEqual({ tokens: 0, window: 2048 });
		expect(refreshed.compactedAt).toBe(100);
		expect(refreshed.revision).toBe(initial.revision);

		const readsBeforeDeltas = reads;
		const text = { type: "text" as const, text: "" };
		const message = assistantMessage([text]);
		connection.session.partial = message;
		for (const delta of ["reply ", "in progress"]) {
			text.text += delta;
			connection.bridge.onSessionEvent({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
			});
			expect((await connection.next("stream")).stream).toBe(text.text);
		}
		expect(reads).toBe(readsBeforeDeltas);

		context = undefined;
		connection.session.contextWindow = undefined;
		connection.session.contextUsageRevision++;
		connection.bridge.changed();
		const { state: unavailable } = await connection.next("state");
		expect(unavailable.context).toBeUndefined();
		expect(unavailable.revision).toBe(initial.revision);
	} finally {
		connection.close();
	}
});

it("keeps one dismissal identity per compaction notice through reconnects and clears it on send", async () => {
	const connection = link(async () => {}, { compactedAt: () => 100 });
	const text = "Context compacted";
	const publish = () => connection.bridge.notice(text, undefined, true);
	try {
		const { state: initial } = await connection.next("state");
		expect(initial.compactedAt).toBe(100);
		expect(initial.compactionNotice).toBeUndefined();

		publish();
		const { state: first } = await connection.next("state");
		expect(first.notice).toBe(text);
		expect(first.compactionNotice).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
		expect(first.revision).toBe(initial.revision);

		connection.reconnect();
		const { state: reconnected } = await connection.next("state");
		expect(reconnected.compactionNotice).toBe(first.compactionNotice);

		publish();
		const { state: second } = await connection.next("state");
		expect(second.notice).toBe(text);
		expect(second.compactionNotice).toEqual(expect.any(String));
		expect(second.compactionNotice).not.toBe(first.compactionNotice);
		expect(second.revision).toBe(first.revision);

		connection.session.terminalOnly = true;
		connection.bridge.changed();
		const { state: blocked } = await connection.next("state");
		expect(blocked.notice).toMatch(/terminal/i);
		expect(blocked.compactionNotice).toBeUndefined();

		connection.session.terminalOnly = false;
		connection.bridge.changed();
		const { state: unblocked } = await connection.next("state");
		expect(unblocked.compactionNotice).toBe(second.compactionNotice);

		connection.bridge.notice(text);
		const { state: ordinary } = await connection.next("state");
		expect(ordinary.notice).toBe(text);
		expect(ordinary.compactionNotice).toBeUndefined();

		publish();
		const { state: ready } = await connection.next("state");
		connection.send({ type: "submit", id: "first", revision: ready.revision, request: "send", text: "Continue" });
		expect((await connection.next("result", frame => frame.request === "send")).error).toBeUndefined();
		const { state: cleared } = await connection.next("state", frame => frame.state.notice === undefined);
		expect(cleared.compactionNotice).toBeUndefined();
		expect(cleared.compactedAt).toBe(100);
	} finally {
		connection.close();
	}
});

it("adds committed manual and automatic compactions to live history and keeps them in earlier pages after reconnect", async () => {
	const manager = SessionManager.inMemory("/test");
	const history = () => manager.buildSessionContext({ transcript: true }).messages;
	const firstKeptEntryId = manager.appendMessage({ role: "user", content: "Prompt", timestamp: 0 });
	const connection = link(async () => {}, { history });
	const manual = { summary: "Private manual summary", firstKeptEntryId, tokensBefore: 19373 };
	const automatic = { summary: "Private automatic summary", firstKeptEntryId, tokensBefore: 21000 };
	const manualRow = { role: "compaction", text: "Compacted · 19373 → ~4404 tokens" };
	const automaticRow = { role: "compaction", text: "Compacted · 21000 tokens before" };
	try {
		const { state: initial } = await connection.next("state");
		manager.appendCompaction(manual.summary, "Private short summary", firstKeptEntryId, manual.tokensBefore, {
			tokensAfter: 4404,
		});
		connection.bridge.onSessionEvent({ type: "manual_compaction_end", result: manual, aborted: false });
		const { state: compacted } = await connection.next("state");
		expect(compacted.messages).toEqual([...initial.messages, manualRow]);

		manager.appendCompaction(automatic.summary, undefined, firstKeptEntryId, automatic.tokensBefore);
		connection.bridge.onSessionEvent({
			type: "auto_compaction_end",
			action: "context-full",
			result: automatic,
			aborted: false,
			willRetry: false,
		});
		const { state: compactedAgain } = await connection.next("state");
		expect(compactedAgain.messages).toEqual([...initial.messages, manualRow, automaticRow]);

		for (let i = 0; i < 200; i++) {
			manager.appendMessage({ role: "user", content: `Later prompt ${i}`, timestamp: i + 1 });
		}
		connection.reconnect();
		const { state: reconnected } = await connection.next("state");
		expect(reconnected.messages.some(row => row.role === "compaction")).toBe(false);
		connection.send({
			type: "history",
			id: "first",
			request: "older-compactions",
			branch: reconnected.branch,
			before: reconnected.history.before,
		});
		expect((await connection.next("history")).messages).toEqual([...initial.messages, manualRow, automaticRow]);
	} finally {
		connection.close();
		await manager.close();
	}
});

it("reports the latest persisted compaction on the active branch without replaying its notice on restart", async () => {
	using dir = TempDir.createSync("companion-compaction-");
	const file = dir.join("session.jsonl");
	const timestamp = (ms: number) => new Date(ms).toISOString();
	const entries = [
		{
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "fixture-session",
			timestamp: timestamp(0),
			cwd: dir.path(),
		},
		{
			type: "message",
			id: "root",
			parentId: null,
			timestamp: timestamp(0),
			message: { role: "user", content: "Prompt", timestamp: 0 },
		},
		{
			type: "message",
			id: "reply",
			parentId: "root",
			timestamp: timestamp(0),
			message: assistantMessage([
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "Reply" },
			]),
		},
		{
			type: "compaction",
			id: "other-branch",
			parentId: "reply",
			timestamp: timestamp(3000),
			summary: "Later wall time, different branch.",
			firstKeptEntryId: "root",
			tokensBefore: 0,
		},
		{
			type: "compaction",
			id: "summary",
			parentId: "reply",
			timestamp: timestamp(0),
			summary: "Earlier compaction on the active branch.",
			firstKeptEntryId: "root",
			tokensBefore: 110,
		},
		{
			type: "custom",
			id: "shake",
			parentId: "summary",
			timestamp: timestamp(2000),
			customType: SHAKE_DELTA_TYPE,
			data: {
				at: 2000,
				ops: [{ kind: "thinking", entryId: "reply" }],
				marker: { method: "shake", trigger: "shake", tokensBefore: 100, tokensFreed: 10 },
			},
		},
	];
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const manager = await SessionManager.open(file, dir.path(), undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	const connection = link(async () => {}, {
		history: () => manager.buildSessionContext({ transcript: true }).messages,
		compactedAt: () => manager.getLatestCompactionTime(),
	});
	const select = async (id: string) => {
		manager.branch(id);
		connection.session.navigation = manager.branchNavigationRevision;
		connection.bridge.changed();
		return (await connection.next("state")).state;
	};
	try {
		const { state: resumed } = await connection.next("state");
		expect(resumed.compactedAt).toBe(2000);
		expect(resumed.notice).toBeUndefined();
		expect(resumed.compactionNotice).toBeUndefined();
		expect(resumed.messages.filter(row => row.role === "compaction")).toEqual([
			{ role: "compaction", text: "Compacted · 110 tokens before" },
			{ role: "compaction", text: "Shaken · 10 tokens freed" },
		]);
		expect((await select("summary")).compactedAt).toBe(0);
		const root = await select("root");
		expect(root.compactedAt).toBeUndefined();
		expect(root.messages).toEqual([{ role: "user", text: "Prompt" }]);
		const otherBranch = await select("other-branch");
		expect(otherBranch.compactedAt).toBe(3000);
		expect(otherBranch.messages.at(-1)).toEqual({ role: "compaction", text: "Compacted" });
	} finally {
		connection.close();
		await manager.close();
	}
});

it("sends coalesced absolute text without private thinking and clears partial text in the completed state", async () => {
	const connection = link(async () => {});
	try {
		const { state: initial } = await connection.next("state");
		const message = assistantMessage([{ type: "thinking", thinking: "private reasoning" }]);
		connection.session.partial = message;
		const text = { type: "text" as const, text: "" };
		message.content.push(text);
		for (const delta of ["the ", "answer ", "is here"]) {
			text.text += delta;
			connection.bridge.onSessionEvent({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta, partial: message },
			});
		}
		expect(await connection.next("stream")).toEqual({
			type: "stream",
			id: "first",
			branch: initial.branch,
			stream: "the answer is here",
		});
		connection.session.partial = null;
		connection.session.messages.push(message);
		connection.bridge.onSessionEvent({ type: "message_end", message });
		const { state } = await connection.next("state");
		expect(state.stream).toBe("");
		expect(state.messages).toEqual([{ role: "assistant", text: "the answer is here", timestamp: message.timestamp }]);
	} finally {
		connection.close();
	}
});

it("moves provider activity, prose, and completed thoughts through live rows into one settled turn", async () => {
	const realTodos: TodoPhase[] = [{ name: "OMP work", tasks: [{ content: "Lint", status: "pending" }] }];
	let phases: TodoPhase[] = [];
	const connection = link(async () => {}, {
		todos: () => phases,
		mask: text => text.replaceAll("PRIVATE_WORD", "[masked]"),
	});
	try {
		await connection.next("state");
		const initial = {
			...assistantMessage([
				{ type: "thinking", summary: true, thinking: "Inspect PRIVATE_WORD", thinkingSignature: "opaque-state" },
			]),
			providerActivity: [] as readonly ProviderActivity[],
		};
		connection.update({ type: "thinking_delta", contentIndex: 0, delta: "Inspect PRIVATE_WORD", partial: initial });
		const thinking = await connection.next("stream");
		expect(thinking.reasoning).toMatchObject([{ text: "Inspect [masked]", active: true }]);
		expect(thinking.providerRows).toBeUndefined();

		const lookup: ProviderActivity = {
			id: "private-provider-id",
			before: 2,
			name: "read",
			title: "Read PRIVATE_WORD",
			detail: `Result ${connection.token}`,
			status: "in_progress",
		};
		const content: AssistantMessage["content"] = [...initial.content, { type: "text", text: "Checking." }];
		const partial = { ...initial, content, providerActivity: [lookup] };
		connection.update({ type: "thinking_end", contentIndex: 0, content: "Inspect PRIVATE_WORD", partial });
		connection.update({ type: "text_end", contentIndex: 1, content: "Checking.", partial });
		connection.update({ type: "provider_activity", partial });
		const pending = await connection.next("stream");
		expect(pending.stream).toBe("");
		expect(pending.reasoning).toBeUndefined();
		expect(pending.providerRows).toEqual([
			{ role: "reasoningSummary", text: "", reasoningText: "Inspect [masked]" },
			{ role: "assistant", text: "Checking." },
			{ role: "toolCall", text: "Result [redacted]", tool: { id: "", name: "read", intent: "Read [masked]" } },
		]);

		const task = { content: "Finish PRIVATE_WORD", status: "completed" as const, links: { completed: "fake-jump" } };
		const final = {
			...partial,
			content: [...content, { type: "text" as const, text: "Done." }],
			providerActivity: [
				{ ...lookup, status: "completed" },
				{ id: "plan", before: 2, name: "todo", title: "Plan", detail: "Done", status: "completed", tasks: [task] },
				{
					id: "approval",
					before: 2,
					name: "approval",
					title: "Permission",
					detail: "[agy approval PRIVATE_WORD]",
					status: "completed",
				},
			] satisfies ProviderActivity[],
		};
		connection.update({ type: "provider_activity", partial: final });
		connection.update({ type: "text_delta", contentIndex: 2, delta: "Done.", partial: final });
		const { state: live } = await connection.next("state");
		expect(live.stream).toBe("Done.");
		expect(live.reasoning).toBeUndefined();
		expect(live.providerRows).toEqual([
			{ role: "reasoningSummary", text: "", reasoningText: "Inspect [masked]" },
			{ role: "assistant", text: "Checking." },
			{ role: "toolResult", text: "Result [redacted]", tool: { id: "", name: "read", intent: "Read [masked]" } },
			{ role: "toolResult", text: "Done", tool: { id: "", name: "todo", intent: "Plan" } },
			{ role: "providerApproval", text: "", reasoningText: "[agy approval [masked]]" },
		]);
		expect(live.todos).toEqual([
			{ name: "Provider plan", tasks: [{ content: "Finish [masked]", status: "completed" }] },
		]);

		connection.session.partial = null;
		connection.session.messages.push(final);
		connection.bridge.onSessionEvent({ type: "message_end", message: final });
		const { state: settled } = await connection.next("state");
		expect(settled.stream).toBe("");
		expect(settled.providerRows).toBeUndefined();
		expect(settled.messages.map(({ timestamp: _, ...row }) => row)).toEqual([
			...live.providerRows!,
			{ role: "assistant", text: "Done." },
		]);
		expect(settled.todos).toEqual(live.todos);

		// Creating a native list supersedes the provider plan even before the next prompt.
		phases = realTodos;
		expect((await connection.next("state")).state.todos).toEqual(realTodos);
		const user: AgentMessage = { role: "user", content: "Next turn", timestamp: 2 };
		connection.session.messages.push(user);
		connection.bridge.onSessionEvent({ type: "message_end", message: user });
		expect((await connection.next("state")).state.todos).toEqual(realTodos);
		expect(JSON.stringify(connection.received)).not.toMatch(
			/opaque-state|private-provider-id|PRIVATE_WORD|fake-jump|TestCompanionBearerToken/,
		);
	} finally {
		connection.close();
	}
});

it("coalesces classified reasoning separately from the answer and collapses it at block boundaries", async () => {
	const connection = link(async () => {}, { mask: text => text.replaceAll("synthetic-secret", "[masked]") });
	try {
		const { state: initial } = await connection.next("state");
		const prefix: AssistantMessage["content"] = [
			{ type: "thinking", thinking: "unclassified display text" },
			{ type: "redactedThinking", data: "encrypted block" },
			{ type: "thinking", summary: false, thinking: "", thinkingSignature: "opaque only" },
			{ type: "thinking", summary: true, thinking: "Earlier summary" },
			{ type: "thinking", summary: true, thinking: "reasoning unavailable" },
			{ type: "thinking", summary: false, thinking: "Signed narration", narration: true },
		];
		const index = prefix.length;
		const message = (thinking: string, summary = false) =>
			assistantMessage([
				...prefix,
				{ type: "thinking", thinking, summary, itemId: `opaque item ${thinking.length}` },
			]);
		const start = message("");
		connection.session.partial = start;
		connection.bridge.onSessionEvent({ type: "message_start", message: start });
		const incomplete = connection.token.slice(0, 18);
		let thinking = "Check ";
		connection.update({ type: "thinking_delta", contentIndex: index, delta: thinking, partial: message(thinking) });
		const first = (await connection.next("stream")).reasoning!;
		const earlierId = first[0]!.id;
		const currentId = first[1]!.id;
		expect(first).toEqual([
			{ id: expect.any(String), text: "Earlier summary", summary: true, active: false },
			{ id: expect.any(String), text: "Check ", summary: false, active: true },
		]);
		expect(currentId).not.toBe(earlierId);
		for (const delta of ["synthetic-secret ", incomplete]) {
			thinking += delta;
			connection.update({ type: "thinking_delta", contentIndex: index, delta, partial: message(thinking) });
		}
		const open = [
			{ id: earlierId, text: "Earlier summary", summary: true, active: false },
			{ id: currentId, text: "Check [masked] ", summary: false, active: true },
		];
		expect(await connection.next("stream")).toEqual({
			type: "stream",
			id: "first",
			branch: initial.branch,
			stream: "",
			reasoning: open,
		});
		connection.reconnect();
		const { state: reconnected } = await connection.next("state");
		expect(reconnected.revision).toBe(initial.revision);
		expect(reconnected.reasoning).toEqual(open);

		const corrected = message(`Corrected ${connection.token}`, true);
		connection.update({
			type: "thinking_end",
			contentIndex: index,
			content: `Corrected ${connection.token}`,
			partial: corrected,
		});
		const closed = [
			{ id: earlierId, text: "Earlier summary", summary: true, active: false },
			{ id: currentId, text: "Corrected [redacted]", summary: true, active: false },
		];
		expect(await connection.next("stream")).toEqual({
			type: "stream",
			id: "first",
			branch: initial.branch,
			stream: "",
			reasoning: closed,
		});

		const answer = assistantMessage([...corrected.content, { type: "text", text: "The answer" }]);
		connection.update({ type: "text_delta", contentIndex: index + 1, delta: "The answer", partial: answer });
		expect(await connection.next("stream")).toEqual({
			type: "stream",
			id: "first",
			branch: initial.branch,
			stream: "The answer",
			reasoning: closed,
		});
		connection.session.partial = null;
		connection.session.messages.push(answer);
		connection.bridge.onSessionEvent({ type: "message_end", message: answer });
		const { state: final } = await connection.next("state");
		expect(final.revision).toBe(initial.revision);
		expect(final.reasoning).toBeUndefined();
		expect(final.stream).toBe("");
		expect(final.messages).toEqual([
			{ role: "reasoningSummary", text: "", reasoningText: "Earlier summary" },
			{ role: "reasoningSummary", text: "", reasoningText: "Corrected [redacted]" },
			{ role: "assistant", text: "The answer", timestamp: answer.timestamp },
		]);
		expect(JSON.stringify(connection.received)).not.toMatch(/opaque|unclassified|encrypted|synthetic-secret/);
		expect(JSON.stringify(connection.received)).not.toContain(incomplete);
	} finally {
		connection.close();
	}
});

it("gives fresh reasoning identities to provider retries, new turns, and new bridge instances", async () => {
	const connection = link(async () => {});
	const block = { type: "thinking" as const, summary: false, thinking: "Checking", itemId: "reused-provider-id" };
	const start = (bridgeLink: typeof connection) => {
		const message = assistantMessage([]);
		bridgeLink.session.partial = message;
		bridgeLink.bridge.onSessionEvent({ type: "message_start", message });
	};
	const open = async (bridgeLink: typeof connection) => {
		bridgeLink.update({
			type: "thinking_delta",
			contentIndex: 0,
			delta: block.thinking,
			partial: assistantMessage([block]),
		});
		const reasoning = (await bridgeLink.next("stream")).reasoning!;
		expect(reasoning).toEqual([{ id: expect.any(String), text: block.thinking, summary: false, active: true }]);
		return reasoning[0]!.id;
	};
	try {
		const { state: initial } = await connection.next("state");
		start(connection);
		const first = await open(connection);

		connection.update({ type: "start", partial: assistantMessage([]) });
		expect((await connection.next("stream")).reasoning).toBeUndefined();
		connection.reconnect();
		const { state: restarted } = await connection.next("state");
		expect(restarted.revision).toBe(initial.revision);
		expect(restarted.reasoning).toBeUndefined();

		const retried = await open(connection);
		const tool = { type: "toolCall" as const, id: "test", name: "read", arguments: {} };
		const answer = assistantMessage([block, tool]);
		connection.update({ type: "toolcall_start", contentIndex: 1, partial: answer });
		expect((await connection.next("stream")).reasoning).toEqual([
			{ id: retried, text: block.thinking, summary: false, active: false },
		]);
		connection.session.partial = null;
		connection.session.messages.push(answer);
		connection.bridge.onSessionEvent({ type: "message_end", message: answer });
		expect((await connection.next("state")).state.reasoning).toBeUndefined();

		start(connection);
		const next = await open(connection);
		const replacement = link(async () => {});
		try {
			await replacement.next("state");
			start(replacement);
			const other = await open(replacement);
			expect(new Set([first, retried, next, other]).size).toBe(4);
		} finally {
			replacement.close();
		}
		expect(JSON.stringify(connection.received)).not.toContain(block.itemId);
	} finally {
		connection.close();
	}
});

it("bounds live reasoning by bytes and block count without dropping an interleaved active block", async () => {
	const connection = link(async () => {});
	try {
		await connection.next("state");
		const active = { type: "thinking" as const, summary: false, thinking: "Current reasoning" };
		const content = [
			active,
			...Array.from({ length: 80 }, (_, index) => ({
				type: "thinking" as const,
				summary: true,
				thinking: `Earlier ${index}`,
			})),
		];
		connection.update({
			type: "thinking_delta",
			contentIndex: 0,
			delta: active.thinking,
			partial: assistantMessage(content),
		});
		const first = (await connection.next("stream")).reasoning!;
		expect(first.length).toBeLessThanOrEqual(32);
		expect(first[0]).toEqual(expect.objectContaining({ text: active.thinking, summary: false, active: true }));
		expect(first.at(-1)).toEqual(expect.objectContaining({ text: "Earlier 79", summary: true, active: false }));

		const huge = `${"界".repeat(10_000)} ${connection.token}`;
		const long = content.map(block => ({ ...block, thinking: huge }));
		connection.update({ type: "thinking_delta", contentIndex: 0, delta: huge, partial: assistantMessage(long) });
		const second = (await connection.next("stream")).reasoning!;
		expect(second.reduce((bytes, block) => bytes + Buffer.byteLength(block.text), 0)).toBeLessThanOrEqual(512 * 1024);
		expect(second.every(block => block.text === huge.replace(connection.token, "[redacted]"))).toBe(true);
		expect(second.filter(block => block.active)).toEqual([second[0]!]);
		expect(JSON.stringify(second)).not.toContain(connection.token);
	} finally {
		connection.close();
	}
});

it("streams the latest reasoning and pages the complete masked block without making it Markdown", async () => {
	const connection = link(async () => {});
	try {
		await connection.next("state");
		const start = `Start ${connection.token} ${"é".repeat(140_000)}`;
		const end = `${"界".repeat(95_000)} last line`;
		const message = (thinking: string) =>
			assistantMessage([{ type: "thinking", thinking, summary: false, thinkingSignature: "not for display" }]);
		connection.update({ type: "thinking_delta", contentIndex: 0, delta: start, partial: message(start) });
		const masked = start.replace(connection.token, "[redacted]");
		expect((await connection.next("stream")).reasoning?.[0]?.text).toBe(masked);
		const final = message(start + end);
		connection.update({ type: "thinking_delta", contentIndex: 0, delta: end, partial: final });
		const live = (await connection.next("stream")).reasoning![0]!;
		expect(live.text.endsWith(end)).toBe(true);
		expect(Buffer.byteLength(live.text)).toBeLessThanOrEqual(512 * 1024);

		connection.session.partial = null;
		connection.session.messages.push(final);
		connection.bridge.onSessionEvent({ type: "message_end", message: final });
		const { state } = await connection.next("state");
		connection.send({
			type: "history",
			id: "first",
			request: "long",
			branch: state.branch,
			before: state.history.before,
		});
		const older = await connection.next("history");
		const rows = [...older.messages, ...state.messages.slice(1)];
		expect(rows.every(row => row.role === "reasoning" && row.text === "")).toBe(true);
		expect(rows.map(row => row.reasoningText).join("")).toBe(masked + end);
		expect(older.history.before).toEqual([0, 0]);
	} finally {
		connection.close();
	}
});

it("keeps section five and later sections intact while streaming, on completion and in history", async () => {
	const connection = link(async () => {}, { mask: text => text.replaceAll("sensitive", "[masked]") });
	try {
		await connection.next("state");
		const raw = `${"a".repeat(7976)}\n## 5. Details\n${"界".repeat(425)}\n## 6. Next\n${"b".repeat(40_000)} sensitive`;
		const expected = raw.replace("sensitive", "[masked]");
		const message = assistantMessage([{ type: "text", text: raw }]);
		connection.session.partial = message;
		connection.bridge.onSessionEvent({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: raw, partial: message },
		});
		expect((await connection.next("stream")).stream).toBe(expected);
		connection.session.partial = null;
		connection.session.messages.push(message);
		connection.bridge.onSessionEvent({ type: "message_end", message });
		expect((await connection.next("state")).state.messages).toEqual([
			{ role: "assistant", text: expected, timestamp: message.timestamp },
		]);

		const huge = "界".repeat(190_000) + "END";
		const next = assistantMessage([{ type: "text", text: huge }]);
		connection.session.messages.push(next);
		connection.bridge.onSessionEvent({ type: "message_end", message: next });
		const { state } = await connection.next("state");
		const { text: tail, timestamp } = state.messages.at(-1)!;
		expect(tail.endsWith("END")).toBe(true);
		expect(timestamp).toBe(next.timestamp);
		expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(512 * 1024);
		connection.send({
			type: "history",
			id: "first",
			request: "prior",
			branch: state.branch,
			before: state.history.before,
		});
		const older = await connection.next("history");
		expect(older.messages[0]?.text).toBe(expected);
		expect(older.messages[1]?.text + tail).toBe(huge);
		expect(older.messages[1]?.timestamp).toBe(next.timestamp);
		expect(older.history.before).toEqual([0, 0]);
	} finally {
		connection.close();
	}
});

it("marks a transcript truncated even when only part of the oldest message fits", async () => {
	const connection = link(async () => {});
	try {
		connection.session.messages.push(
			assistantMessage([
				{ type: "text", text: "oldest assistant text" },
				{ type: "toolCall", id: "test", name: "read", arguments: {} },
			]),
		);
		for (let i = 0; i < 199; i++) {
			connection.session.messages.push({ role: "user", content: `message ${i}`, timestamp: i });
		}
		const { state } = await connection.next("state");
		expect(state.messages[0]?.text).toMatch(/omitted/i);
		expect(state.messages.at(-1)?.text).toBe("message 198");
		const page = {
			type: "history",
			id: "first",
			request: "older",
			branch: state.branch,
			before: state.history.before,
		};
		connection.send(page);
		const older = await connection.next("history");
		expect(older.messages).toEqual([{ role: "assistant", text: "oldest assistant text", timestamp: 1 }]);
		expect(older.history.before).toEqual([0, 0]);
		connection.session.navigation++;
		connection.send({ ...page, request: "stale" });
		expect((await connection.next("result", frame => frame.request === "stale")).error).toContain("history changed");
	} finally {
		connection.close();
	}
});

it("updates phase without streaming private reasoning or changing the command revision", async () => {
	let running = true;
	let phase: string | undefined = "Reading Context (35.5%)";
	const connection = link(async () => {}, {
		activity: () => phase,
		mask: text => text.replaceAll("private-word", "[masked]"),
		controls: {
			snapshot: () => ({ running, queue: [], agents: [] }),
			async execute() {},
			dispose() {},
		},
	});
	try {
		const { state } = await connection.next("state");
		expect(state.controls?.activity).toBe(phase);
		connection.session.partial = assistantMessage([{ type: "thinking", thinking: "private-word" }]);
		for (const [label, expected] of [
			["Reading Context (92.0%)", "Reading Context (92.0%)"],
			["private-word", "Reasoning"],
			[undefined, "Reasoning"],
			["Preparing Tool", "Preparing Tool"],
			["Executing Tool", "Executing Tool"],
		] as const) {
			phase = label;
			connection.bridge.changed();
			if (label !== undefined) expect((await connection.next("stream")).activity).toBe(expected);
		}
		connection.bridge.notice("Check");
		expect((await connection.next("state")).state.revision).toBe(state.revision);
		running = false;
		connection.session.partial = null;
		connection.bridge.changed();
		expect((await connection.next("state")).state.controls?.activity).toBeUndefined();
		expect(JSON.stringify(connection.received)).not.toContain("private-word");
	} finally {
		connection.close();
	}
});

it("streams AIR phase and rates without replacing controls or retaining rates from another request", async () => {
	const events = new EventBus();
	const connection = link(async () => {}, {
		airProgressEvents: events,
		activity: () => "Working",
		controls: {
			snapshot: () => ({ running: true, queue: [], agents: [] }),
			async execute() {},
			dispose() {},
		},
	});
	const emit = (request: string, kind: string, progress?: object, sessionId = "first") =>
		events.emit("air:progress:v1", { sessionId, request, kind, progress });
	try {
		const initial = (await connection.next("state")).state;
		expect(initial.controls?.airProgress).toBeUndefined();

		const prefill = { phase: "Reading Context (35.5%)", prefill: "1325.5 tok/s" };
		emit("first-call", "start", prefill);
		const first = await connection.next("stream");
		expect(first.airProgress).toEqual(prefill);
		expect(first.activity).toBe("Working");

		const decoding = { phase: "Reasoning", prefill: "1325.5 tok/s", decode: "~17.2 tok/s" };
		emit("first-call", "update", decoding);
		expect((await connection.next("stream")).airProgress).toEqual(decoding);

		connection.bridge.notice("Check");
		const snapshot = (await connection.next("state")).state;
		expect(snapshot.controls?.airProgress).toEqual(decoding);
		expect(snapshot.revision).toBe(initial.revision);

		emit("second-call", "start", { phase: "Submitting" });
		emit("first-call", "update", { phase: "Responding", decode: "999.0 tok/s" });
		emit("first-call", "clear");
		emit("second-call", "update", { phase: "Responding" }, "foreign-session");
		expect((await connection.next("stream")).airProgress).toEqual({ phase: "Submitting" });

		emit("second-call", "update", {
			phase: "raw AIR diagnostic",
			prefill: "0.0 tok/s",
			decode: "42.1 tok/s",
			diagnostic: "do not send this",
		});
		expect((await connection.next("stream")).airProgress).toEqual({ decode: "42.1 tok/s" });

		emit("second-call", "update", { phase: "Reading Context (100.0%)\n", decode: "42.1 tok/s\n" });
		expect((await connection.next("stream")).airProgress).toBeUndefined();
		expect(JSON.stringify(connection.received)).not.toMatch(/diagnostic|999\.0|first-call|second-call/);
	} finally {
		connection.close();
	}
});

it("clears AIR progress on request end and branch transitions even while controls remain running", async () => {
	const events = new EventBus();
	const connection = link(async () => {}, {
		airProgressEvents: events,
		controls: {
			snapshot: () => ({ running: true, queue: [], agents: [] }),
			async execute() {},
			dispose() {},
		},
	});
	const emit = (request: string, kind: string, progress?: object) =>
		events.emit("air:progress:v1", { sessionId: connection.session.id, request, kind, progress });
	try {
		const first = (await connection.next("state")).state;
		const working = { phase: "Responding", decode: "30.0 tok/s" };
		emit("finished", "start", working);
		expect((await connection.next("stream")).airProgress).toEqual(working);
		emit("finished", "clear");
		emit("finished", "update", working);
		expect((await connection.next("stream")).airProgress).toBeUndefined();

		emit("old-branch", "start", working);
		expect((await connection.next("stream")).airProgress).toEqual(working);
		connection.session.transitioning = true;
		connection.bridge.changed();
		const clear = await connection.next("stream");
		expect(clear.branch).toBe(first.branch);
		expect(clear.airProgress).toBeUndefined();

		connection.session.navigation++;
		connection.session.transitioning = false;
		emit("old-branch", "update", working);
		connection.bridge.changed();
		const replacement = (await connection.next("state")).state;
		expect(replacement.controls?.airProgress).toBeUndefined();
		expect(replacement.branch).not.toBe(first.branch);

		emit("new-branch", "start", { phase: "Queued" });
		const queued = await connection.next("stream");
		expect(queued.branch).toBe(replacement.branch);
		expect(queued.airProgress).toEqual({ phase: "Queued" });
	} finally {
		connection.close();
	}
});

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

it("refuses a delayed prompt after navigation even before the next published snapshot", async () => {
	const submitted: string[] = [];
	const connection = link(async text => {
		submitted.push(text);
	});
	try {
		const { state } = await connection.next("state");
		connection.session.navigation++;
		connection.send({ type: "submit", id: "first", request: "old", text: "stale", revision: state.revision });
		expect((await connection.next("result")).error).toMatch(/changed/i);
		const fresh = await connection.next("state", frame => frame.state.revision !== state.revision);
		connection.send({ type: "submit", id: "first", request: "new", text: "ok", revision: fresh.state.revision });
		expect((await connection.next("result")).error).toBeUndefined();
		expect(submitted).toEqual(["ok"]);
	} finally {
		connection.close();
	}
});

it("persists only final errors and qualifying completions, including time before a retry", () => {
	using dir = TempDir.createSync("companion-alerts-");
	const errors: string[] = [];
	const alerts = new CompanionAlerts(message => errors.push(message), dir.path());
	const records = () => fs.readdirSync(dir.path()).map(file => JSON.parse(fs.readFileSync(dir.join(file), "utf8")));
	const end = (stopReason: AssistantMessage["stopReason"], at: number) =>
		alerts.onEvent("main", { type: "agent_end", messages: [{ ...assistantMessage([]), stopReason }] }, at);
	alerts.begin("main", 0);
	end("stop", 14_999);
	alerts.begin("main", 15_000);
	end("aborted", 45_000);
	expect(records()).toEqual([]);
	alerts.begin("main", 50_000);
	alerts.onEvent("main", { type: "agent_start" }, 62_000);
	end("stop", 65_000);
	end("error", 65_001);
	expect(
		records()
			.map(record => record.kind)
			.sort(),
	).toEqual(["done", "error"]);
	const id = crypto.randomUUID();
	alerts.present("main", id);
	expect(records().find(record => record.id === id)).toMatchObject({ session: "main", kind: "wait" });
	alerts.resolve(id);
	expect(records().some(record => record.id === id)).toBe(false);
	expect(errors).toEqual([]);
});

it("binds managed recovery to the current dialog, never exposes masked rows or overrides decisions", async () => {
	let owner = {};
	let restarts = 0;
	let cancelled = 0;
	const events: string[] = [];
	const projection: OverlayProjection = {
		columns: 32,
		rows: 1,
		lines: ["Private material"],
		dispatch(event) {
			if (event.type === "key") events.push(event.key.raw);
			return true;
		},
	};
	const connection = link(async () => {}, {
		controls: {
			snapshot: () => ({ running: false, queue: [], agents: [] }),
			async execute() {
				throw new Error("Unexpected session action");
			},
			dispose() {},
		},
		managedDialog: () => ({
			owner,
			focus: null,
			projection,
			cancel() {
				cancelled++;
				return true;
			},
		}),
		mask: text => text.replaceAll("Private", "***"),
		restart: () => {
			restarts++;
		},
	});
	const { session, bridge, next } = connection;
	async function key(state: StateFrame["state"], key: string) {
		const request = crypto.randomUUID();
		connection.send({
			type: "control",
			id: session.id,
			revision: state.revision,
			request,
			action: { op: "dialog", target: state.dialog!.id, key, x: 0, y: 0 },
		});
		return (await next("result", result => result.request === request)).error;
	}
	try {
		session.terminalOnly = true;
		expect((await next("state")).state.dialog).toBeUndefined();
		session.managed = true;
		bridge.changed();
		const first = (await next("state", f => f.state.dialog?.fallback === "recovery")).state;
		expect(JSON.stringify(first)).not.toContain("material");
		expect(await key(first, "enter")).toBeDefined();
		expect(await key(first, "text:hello")).toBeDefined();
		owner = {};
		expect(await key(first, "restart")).toBeDefined();
		expect(await key(first, "escape")).toBeDefined();
		expect(restarts).toBe(0);
		expect(cancelled).toBe(0);
		const second = (await next("state", f => !!f.state.dialog && f.state.dialog.id !== first.dialog!.id)).state;
		expect(await key(second, "escape")).toBeUndefined();
		expect(cancelled).toBe(1);
		const release = bridge.presentDialog({ title: "Permission", options: ["Deny"], answer() {} });
		const question = (await next("state", f => !!f.state.decision)).state;
		expect(question.dialog).toBeUndefined();
		expect(await key(second, "restart")).toBeDefined();
		release();
		const current = (await next("state", f => !!f.state.dialog && f.state.dialog.id !== second.dialog!.id)).state;
		expect(await key(current, "restart")).toBeUndefined();
		expect(restarts).toBe(1);
		expect(events).toEqual([]);
	} finally {
		connection.close();
	}
});

it("forwards only current overlay cells and scoped input while a submit is pending", async () => {
	initTheme();
	const shell = new Shell();
	const terminal = memoryTerminal({ columns: 64, rows: 16 });
	const pending = Promise.withResolvers<void>();
	const screen = signal("Ready");
	const global: string[] = [];
	const tokenRow = 1;
	function open(): void {
		const navigation = connection.session.navigation;
		const overlay = shell.overlays.show(
			() =>
				new UiNode("overlay", {
					size: "full",
					role: "omp.app.screen",
					children: new UiNode("canvas", {
						paint: () => [`  界  \x1b[1m${screen()}\x1b[0m`, connection.token],
						onMouse: (mouse: MouseEvent) => {
							if (mouse.button === "wheel-down") screen.set("Scrolled");
							else if (mouse.button === "left" && mouse.col === 6 && mouse.row === 0) screen.set("Clicked");
							else return false;
							return true;
						},
					}),
					onKey: (key: KeyEvent) => {
						if (key.id !== "escape") return false;
						overlay.close();
						connection.session.terminalOnly = false;
						return true;
					},
				}),
			{ companion: () => navigation === connection.session.navigation },
		);
		connection.session.terminalOnly = true;
	}
	const connection = link(
		async () => {
			open();
			await pending.promise;
		},
		{
			controls: {
				snapshot: () => ({ running: false, queue: [], agents: [] }),
				execute: async () => {
					throw new Error("Overlay input must not run session controls");
				},
				dispose: () => {},
			},
			overlay: () => shell.projectOverlay(320, 160),
		},
	);
	try {
		await shell.start({
			native: false,
			theme: currentTheme,
			driver: terminal.options,
			onKey: key => {
				global.push(key.id);
				return true;
			},
		});
		shell.transcript.append(() => new UiNode("text", { text: "The transcript must stay out of the overlay" }));
		const initial = (await connection.next("state")).state;
		expect(initial.dialog).toBeUndefined();
		connection.send({ type: "submit", id: "first", request: "open", revision: initial.revision, text: "/example" });
		const opened = (await connection.next("state", frame => !!frame.state.dialog)).state;
		const dialog = opened.dialog!;
		expect(opened.session.busy).toBe(true);
		expect(opened.controls?.queue).toEqual([]);
		expect(opened.notice).toBeUndefined();
		expect(dialog.cols).toBe(64);
		expect(dialog.lines).toHaveLength(16);
		expect(dialog.lines[0]).toBe(`  界  Ready${" ".repeat(53)}`);
		expect(dialog.lines[tokenRow]).toBe(" ".repeat(64));
		expect(dialog.lines.join("\n")).not.toContain("transcript");
		expect(dialog.lines.join("\n")).not.toContain("\x1b");

		// The terminal's startup cursor-position reply may parse as F3.
		const beforeInput = global.slice();
		const send = (state: StateFrame["state"], request: string, key: string, x = 0, y = 0, id = "first") => {
			connection.send({
				type: "control",
				id,
				request,
				revision: state.revision,
				action: { op: "dialog", target: state.dialog!.id, key, x, y },
			});
			return connection.next("result", frame => frame.request === request);
		};
		expect((await send(opened, "out-of-range", "click", dialog.cols)).error).toBeDefined();
		expect((await send(opened, "other-session", "escape", 0, 0, "second")).error).toMatch(/session/);
		expect((await send(opened, "redacted", "click", 0, tokenRow)).error).toBeDefined();
		expect((await send(opened, "not-navigation", "ctrl+c")).error).toBeDefined();
		expect((await send(opened, "unhandled", "left")).error).toBeUndefined();
		expect(global).toEqual(beforeInput);

		expect((await send(opened, "click", "click", 6)).error).toBeUndefined();
		const clicked = (await connection.next("state", frame => !!frame.state.dialog?.lines[0]?.includes("Clicked")))
			.state;
		expect((await send(opened, "old-cells", "wheelDown")).error).toBeDefined();
		expect((await send(clicked, "wheel", "wheelDown")).error).toBeUndefined();
		const scrolled = (await connection.next("state", frame => !!frame.state.dialog?.lines[0]?.includes("Scrolled")))
			.state;

		const covered = shell.overlays.show(
			() => new UiNode("overlay", { size: "full", children: new UiNode("editor", { text: "Private draft" }) }),
			{ companion: () => true },
		);
		expect((await send(scrolled, "covered", "escape")).error).toBeDefined();
		const privateState = (await connection.next("state", frame => frame.state.notice?.includes("terminal") === true))
			.state;
		expect(privateState.dialog).toBeUndefined();
		expect(JSON.stringify(privateState)).not.toContain("Private draft");
		covered.close();
		const revealed = (
			await connection.next("state", frame => !!frame.state.dialog && frame.state.dialog.id !== scrolled.dialog!.id)
		).state;
		expect((await send(revealed, "escape", "escape")).error).toBeUndefined();
		expect(shell.overlays.open()).toBe(false);
		expect(connection.received.some(frame => frame.type === "result" && frame.request === "open")).toBe(false);
		pending.resolve();
		expect((await connection.next("result", frame => frame.request === "open")).error).toBeUndefined();
	} finally {
		pending.resolve();
		connection.close();
		shell.overlays.closeAll();
		await shell.stop();
	}
});

it("opts in only with a supported port and a separate high-entropy token shape", () => {
	expect(companionOptions(undefined, "invalid")).toBeUndefined();
	expect(() => companionOptions("A".repeat(257), undefined)).toThrow("OMP_BRIDGE_TOKEN");
	expect(() => companionOptions("A".repeat(32), "0")).toThrow("OMP_HUB_PORT");
});
