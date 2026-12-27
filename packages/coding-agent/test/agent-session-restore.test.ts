import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as sessionProcesses from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import * as natives from "@oh-my-pi/pi-natives";
import { postmortem } from "@oh-my-pi/pi-utils";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";

const model = sonnet();
const user = (content: string): Message => ({ role: "user", content, timestamp: Date.now() });
const call = (id: string, name: string, args: Record<string, unknown>) =>
	assistantMessage(model, [{ type: "toolCall", id, name, arguments: args }]);
const abort = (overrides: Partial<AssistantMessage> = {}) =>
	assistantMessage(model, [], { stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR, ...overrides });
const userAbort = (overrides: Partial<AssistantMessage> = {}) =>
	abort({ errorMessage: "Interrupted by user", ...overrides });
const toolResult = (id: string, toolName: string, text: string, extra?: Partial<ToolResultMessage>): Message => ({
	role: "toolResult",
	toolCallId: id,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: Date.now(),
	...extra,
});
const backgrounded = (toolCallId: string, jobId: string) =>
	toolResult(toolCallId, "bash", `Backgrounded as job ${jobId}`, {
		details: { async: { state: "running", jobId, type: "bash" } },
	});
const reply = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });
const probeBatch: MockResponse = {
	content: [
		{ type: "toolCall", id: "call_first", name: "probe", arguments: { value: "first" } },
		{ type: "toolCall", id: "call_second", name: "probe", arguments: { value: "second" } },
	],
};

/** A transcript step: a message to append, or a direct write to the manager. */
type Step = Message | ((manager: SessionManager) => void);

const signalExit = { reason: "sighup", kind: "signal", recordedAt: new Date().toISOString() };
const exit: Step = m => void m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, signalExit);
/** The marker a session persists as a tool call starts running. */
const startMarker =
	(toolCallId: string, toolName: string): Step =>
	m =>
		void m.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId,
			toolName,
			startedAt: new Date().toISOString(),
		});
const quit: Step = m =>
	void m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { ...signalExit, reason: "quit", kind: "normal" });
/** An eval state snapshot persisted as a custom message. */
const snapshot: Step = m =>
	void m.appendMessage({
		role: "custom",
		customType: EVAL_STATE_CONTEXT_TYPE,
		content: "<system-reminder>eval</system-reminder>",
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	});
/** An eval state snapshot persisted as a custom message entry. */
const snapshotEntry: Step = m =>
	void m.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "<system-reminder>eval</system-reminder>", false);
const extensionPrompt: Step = m => void m.appendCustomMessageEntry("extension-prompt", "check the build", true);
/** The records resume-time exit recovery (sdk.ts) closes a cut-off turn with. */
const recover: Step = m => {
	const branch = m.getBranch();
	const closing = createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true });
	if (!closing) throw new Error("Expected an unfinished turn to close");
	for (const result of createInterruptedToolResults(branch)) m.appendMessage(result);
	m.appendMessage(closing);
};
const answered: Step[] = [user("say hi"), assistantMessage(model, [{ type: "text", text: "hi" }])];

function transcript(...steps: Step[]): SessionManager {
	const manager = SessionManager.inMemory();
	for (const step of steps) {
		if (typeof step === "function") step(manager);
		else manager.appendMessage(step);
	}
	return manager;
}

const probeSchema = type({ value: "string" });

/** A `probe` tool handing each run's `value` to `run`. */
function probeTool(run: (value: string, signal?: AbortSignal) => unknown): AgentTool {
	const tool: AgentTool<typeof probeSchema, { value: string }> = {
		name: "probe",
		label: "Probe",
		description: "Probe tool",
		parameters: probeSchema,
		async execute(_toolCallId, params, signal) {
			await run(params.value, signal);
			return { content: [{ type: "text", text: `ok:${params.value}` }], details: params };
		},
	};
	return tool as AgentTool;
}

function asyncResultText(session: AgentSession): string | undefined {
	const msg = session.agent.state.messages.find(m => m.role === "custom" && m.customType === "async-result");
	return msg?.role === "custom" ? String(msg.content) : undefined;
}

async function restoreAndSettle(session: AgentSession) {
	await expect(session.restoreInterruptedTurn()).resolves.toBe(true);
	await session.waitForIdle();
}

describe("AgentSession.restoreInterruptedTurn (omp --restore)", () => {
	const harness = useSessionHarness();

	/** A session over `sessionManager`'s transcript as `--resume` builds it, its model answering from `responses`. */
	function open(
		sessionManager: SessionManager,
		tools: AgentTool[] = [],
		responses: MockHandler[] = [],
		toolSession?: ToolSession,
	) {
		const created = harness.create({
			sessionManager,
			tools,
			messages: sessionManager.buildSessionContext().messages,
			mock: { responses },
			settings: { "compaction.enabled": false, "retry.enabled": false },
			evalToolSession: toolSession,
			agentId: toolSession?.getAgentId?.() ?? undefined,
			ownedAsyncJobManager:
				toolSession?.asyncJobManager instanceof AsyncJobManager ? toolSession.asyncJobManager : undefined,
		});
		created.session.subscribe(() => {});
		return created;
	}

	const toolSessionWith = (extra: Partial<ToolSession>): ToolSession => ({
		cwd: harness.dir.path(),
		hasUI: false,
		settings: Settings.isolated({ "launch.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		...extra,
	});

	/** A `wait` tool over a fresh job manager, recording the text of its last result. */
	function waitHarness() {
		const manager = new AsyncJobManager({});
		const toolSession = toolSessionWith({ getAgentId: () => "main", asyncJobManager: manager });
		let replayedText = "";
		const waitTool = new WaitTool(toolSession);
		const executeWait = waitTool.execute.bind(waitTool);
		waitTool.execute = async (toolCallId, params, signal, onUpdate) => {
			const result = await executeWait(toolCallId, params, signal, onUpdate);
			replayedText = result.content.find(block => block.type === "text")?.text ?? "";
			return result;
		};
		return { manager, toolSession, tools: [waitTool as AgentTool], replayedText: () => replayedText };
	}

	/** A wait harness plus a session restoring a turn exit recovery closed in `wait` after backgrounding `command` as bg_1. */
	function openWait(command: string, responses: MockHandler[], ...between: Step[]) {
		const wait = waitHarness();
		const sessionManager = transcript(
			user("run"),
			call("call_bash", "bash", { command }),
			backgrounded("call_bash", "bg_1"),
			...between,
			call("call_wait", "wait", {}),
			recover,
		);
		return { ...wait, ...open(sessionManager, wait.tools, responses, wait.toolSession) };
	}

	/** Runs `prompt` in a session persisted to disk, stops it with `stop` once `started` settles, and returns its file. */
	async function runAndStop(
		prompt: string,
		tools: AgentTool[],
		responses: MockHandler[],
		started: Promise<void>,
		stop: (session: AgentSession) => Promise<void>,
	): Promise<string> {
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const { session } = open(sessionManager, tools, responses);
		const running = session.prompt(prompt).catch(() => {});
		await started;
		await stop(session);
		await running;
		return sessionManager.getSessionFile()!;
	}

	const reopen = async (file: string, tools?: AgentTool[], responses?: MockHandler[]) =>
		open(await SessionManager.open(file), tools, responses);

	const largeHeredoc = `cat <<'EOF'\n${"echo payload-line\n".repeat(1_200)}EOF_SENTINEL\nEOF`;

	it("goes on with a turn a crash cut off before its tool call started, running the call", async () => {
		const executed: string[] = [];
		// The process died before `probe` started: no start marker, no tool result, no session_exit record.
		const { session, mock } = open(
			transcript(user("run the probe"), call("call_1", "probe", { value: "again" })),
			[probeTool(v => executed.push(v))],
			[reply("done after restore")],
		);
		await restoreAndSettle(session);
		expect(executed).toEqual(["again"]);
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "done after restore" }] });
	});

	it.each([
		// A crash while `probe` ran: no tool result, no session_exit record.
		{ label: "a crash cut off", steps: [] },
		// The call took its own process down, which still persisted the call's result (an error) and the abort.
		{
			label: "its own process exit cut off",
			steps: [exit, toolResult("call_1", "probe", "raw output", { isError: true }), abort()],
		},
	])("never runs a call that started again after $label: the model answers from its outcome", async ({ steps }) => {
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(
				user("run the probe"),
				call("call_1", "probe", { value: "again" }),
				startMarker("call_1", "probe"),
				...steps,
			),
			[probeTool(v => executed.push(v))],
			[reply("checked the outcome")],
		);
		await restoreAndSettle(session);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "checked the outcome" }] });
	});

	it("names subagents going on as background jobs instead of running their cut-off spawning call again", async () => {
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(user("fan out"), call("call_1", "probe", { value: "spawn" })),
			[probeTool(v => executed.push(v))],
			[reply("waiting on Cut")],
		);
		await expect(session.restoreInterruptedTurn({ call_1: ["Cut"], call_old: ["Stale"] })).resolves.toBe(true);
		await session.waitForIdle();
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		const sent = JSON.stringify(mock.calls[0]!.context.messages);
		expect(sent).toContain("`Cut`");
		expect(sent).not.toContain("Stale");
	});

	it("reports an unfinished background bash job, its label bounded, with unknown outcome to wait and proc without preempting tool replay", async () => {
		const { manager, toolSession, replayedText, session, mock } = openWait(largeHeredoc, [reply("done")]);
		await restoreAndSettle(session);

		const label = manager.getJob("bg_1")?.label ?? "";
		expect(label).toMatch(/^[^\n]{117}\.\.\.$/);
		const proc = await new ProcProtocolHandler().resolve(parseInternalUrl("proc://bg_1"), { session: toolSession });
		for (const text of ["bg_1", "Previous OMP process exited", "outcome is unknown", "verify before rerunning"]) {
			expect(replayedText()).toContain(text);
			expect(proc.content).toContain(text);
		}
		expect(proc.content).toContain("bg_1 [bash] — failed");
		expect(replayedText()).toContain(`Label: ${label}`);
		expect(proc.content).toContain(label);
		expect(`${replayedText()}${proc.content}`).not.toContain("EOF_SENTINEL");
		expect(replayedText()).not.toContain("Nothing to wait for");
		expect(mock.calls.length).toBe(1);
		expect(asyncResultText(session)).toBeUndefined();

		manager.evictCompletedJobs();
		const nextId = manager.register("bash", "next command", async () => "done");
		expect(nextId).toBe("next-command");
		await manager.getJob(nextId)?.promise;
	});

	it("replays a cut-off tool batch before delivering orphaned bash jobs' batched async-result with bounded labels", async () => {
		const executed: string[] = [];
		const { manager, toolSession } = waitHarness();
		const batch = open(
			transcript(
				user("run two background jobs and probe"),
				assistantMessage(model, [
					{ type: "toolCall", id: "call_bash_1", name: "bash", arguments: { command: largeHeredoc } },
					{ type: "toolCall", id: "call_bash_2", name: "bash", arguments: { command: "sleep 60" } },
				]),
				backgrounded("call_bash_1", "bg_1"),
				backgrounded("call_bash_2", "bg_2"),
				call("call_probe", "probe", { value: "again" }),
				recover,
			),
			[probeTool(v => executed.push(v))],
			[reply("probe done"), reply("noted batch")],
			toolSession,
		);
		await restoreAndSettle(batch.session);
		expect(executed).toEqual(["again"]);
		const batchText = asyncResultText(batch.session);
		expect(batchText).toContain("outcome is unknown");
		expect(batchText).toContain(`── Job bg_1 (${manager.getJob("bg_1")?.label}) ──`);
		expect(batchText).toContain("── Job bg_2 (sleep 60) ──");
		expect(batchText).not.toContain("EOF_SENTINEL");
	});

	it("does not publish lost bash jobs when restoreInterruptedTurn declines without a model", async () => {
		const { manager, session } = openWait("sleep 60", []);
		session.agent.state.model = undefined as unknown as typeof model;
		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(manager.getJob("bg_1")).toBeUndefined();
	});

	it("does not turn an already delivered bash result into a process-exit failure", async () => {
		const { manager, replayedText, session } = openWait(
			"sleep 1",
			[reply("done")],
			m =>
				void m.appendCustomMessageEntry("async-result", "Background job bg_1 completed", true, {
					jobs: [{ jobId: "bg_1", type: "bash", status: "completed", label: "sleep 1" }],
				}),
		);
		await restoreAndSettle(session);
		expect(replayedText()).toContain("Nothing to wait for");
		expect(manager.getJob("bg_1")).toBeUndefined();
	});

	it("goes on with a turn exit recovery closed when the eval state snapshot follows it (#16195)", async () => {
		const executed: string[] = [];
		// Eval history makes the reopened session persist an eval state snapshot right
		// after the turn the previous process's exit cut off and resume recovery closed.
		const { session, mock } = open(
			transcript(
				user("eval something"),
				call("call_eval", "eval", { code: "1" }),
				toolResult("call_eval", "eval", "1"),
				assistantMessage(model, [{ type: "text", text: "evaluated" }]),
				user("run the probe"),
				call("call_1", "probe", { value: "again" }),
				recover,
			),
			[probeTool(v => executed.push(v))],
			[reply("done")],
			toolSessionWith({ getEvalSessionId: () => "restore-eval-state" }),
		);
		const tail = session.sessionManager.getBranch().at(-1);
		expect(tail?.type === "custom_message" && tail.customType).toBe("eval-state-context");
		// The idle "F5 to Retry" row sees the closed turn through the snapshot too.
		expect(session.hasAbortedToolCallTail).toBe(true);

		await restoreAndSettle(session);
		expect(executed).toEqual(["again"]);
		expect(mock.calls.length).toBe(1);
	});

	it.each([
		// Lifecycle teardown of a running revived agent: the dispose itself cuts the request off.
		{ label: "process-exit dispose", reason: postmortem.Reason.EXIT, restored: true },
		// A host ending the process (a terminal restarting its panes, a closed pty).
		{ label: "SIGTERM dispose", reason: postmortem.Reason.SIGTERM, restored: true },
		{ label: "SIGHUP dispose", reason: postmortem.Reason.SIGHUP, restored: true },
		{ label: "SIGINT dispose", reason: postmortem.Reason.SIGINT, restored: false },
		// Task executor on manager shutdown: the run aborts first, then its session is released.
		{ label: "shutdown abort, then exit dispose", reason: postmortem.Reason.EXIT, abortFirst: true, restored: true },
		{ label: "normal quit", reason: undefined, restored: false },
	])("restores a request only a shutdown cut off: $label", async ({ reason, abortFirst, restored }) => {
		const requested = Promise.withResolvers<void>();
		const hanging = () => {
			requested.resolve();
			return { delayMs: 60_000, content: ["never streamed"] };
		};
		const file = await runAndStop("work", [], [hanging], requested.promise, async first => {
			if (abortFirst) await first.abort({ reason: INTERRUPTED_TURN_ERROR });
			await first.dispose(reason ? { reason } : undefined);
		});
		const { session, mock } = await reopen(file, [], [reply("done")]);
		expect(await session.restoreInterruptedTurn()).toBe(restored);
		await session.waitForIdle();
		expect(mock.calls.length).toBe(restored ? 1 : 0);
	});

	it("goes on again with a restored turn a second shutdown cut off, never running its started call again", async () => {
		let runs = 0;
		const started = Promise.withResolvers<void>();
		const hang = probeTool(async (_value, signal) => {
			runs++;
			started.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			throw new Error("probe aborted");
		});
		const probeCall = { content: [{ type: "toolCall" as const, name: "probe", arguments: { value: "again" } }] };
		const file = await runAndStop("run the probe", [hang], [probeCall], started.promise, first =>
			first.dispose({ reason: postmortem.Reason.EXIT }),
		);

		// The restored turn asks the model about the cut-off call's outcome, and the next shutdown cuts that request off.
		const requested = Promise.withResolvers<void>();
		const hanging = () => {
			requested.resolve();
			return { delayMs: 60_000, content: ["never streamed"] };
		};
		const { session: second } = await reopen(file, [hang], [hanging]);
		await expect(second.restoreInterruptedTurn()).resolves.toBe(true);
		await requested.promise;
		await second.dispose({ reason: postmortem.Reason.EXIT });

		const executed: string[] = [];
		const { session: third, mock } = await reopen(file, [probeTool(v => executed.push(v))], [reply("done")]);
		await restoreAndSettle(third);
		expect(runs).toBe(1);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
	});

	it("upgrades after the whole tool batch reaches disk and restores without rerunning either tool", async () => {
		const manager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const executed: string[] = [];
		const probe = probeTool(value => executed.push(value));
		const { session, mock } = open(manager, [probe], [probeBatch, reply("should answer only after relaunch")]);
		const file = manager.getSessionFile()!;
		const originalId = manager.getSessionId();
		let journalAtUpgrade: string | undefined;
		session.setCooperativeRestartBoundary(() => () => {
			journalAtUpgrade = fs.readFileSync(file, "utf8");
			return true;
		});

		await session.prompt("run both probes");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(journalAtUpgrade).toContain("ok:first");
		expect(journalAtUpgrade).toContain("ok:second");
		await session.dispose({ reason: postmortem.Reason.EXIT });

		const restored = await reopen(file, [probe], [reply("answered both results")]);
		await restoreAndSettle(restored.session);
		expect(restored.session.sessionManager.getSessionId()).toBe(originalId);
		expect(restored.mock.calls).toHaveLength(1);
		expect(executed.sort()).toEqual(["first", "second"]);
	});

	it("leaves an unmanaged background process alone at an active tool boundary", async () => {
		const manager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const { session, mock } = open(manager, [probeTool(() => {})], [probeBatch, reply("answered in this process")]);
		const sessionId = session.sessionId;
		const scan = spyOn(sessionProcesses, "listLeftoverProcesses").mockImplementation(id =>
			id === sessionId
				? [{ pid: 2_147_483_647, command: "unregistered background task", startedAt: 1, kind: "nohup" }]
				: [],
		);
		let armed = false;
		session.setCooperativeRestartBoundary(() => () => {
			armed = true;
			return true;
		});
		try {
			await session.prompt("run both probes");
			await session.waitForIdle();
			expect(armed).toBe(false);
			expect(mock.calls).toHaveLength(2);
		} finally {
			scan.mockRestore();
		}
	});

	it("does not restart while the shell holds a live child that native process scans cannot see", async () => {
		const manager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const { session, mock } = open(manager, [probeTool(() => {})], [probeBatch, reply("answered in this process")]);
		const mocks = [
			spyOn(bashExecutor, "heldShellProcesses").mockImplementation(id =>
				id === session.sessionId ? [{ pid: 2_147_483_647, detached: false }] : [],
			),
			spyOn(natives, "listProcessesWithEnvPrefix").mockReturnValue([]),
			spyOn(natives, "processInfo").mockReturnValue([]),
		];
		let armed = false;
		session.setCooperativeRestartBoundary(() => () => {
			armed = true;
			return true;
		});
		try {
			await session.prompt("run both probes");
			await session.waitForIdle();
			expect(armed).toBe(false);
			expect(mock.calls).toHaveLength(2);
		} finally {
			for (const mock of mocks) mock.mockRestore();
		}
	});

	it("finishes the running turn when the managed restart cannot be armed", async () => {
		const manager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const { session, mock } = open(manager, [probeTool(() => {})], [probeBatch, reply("answered in this process")]);
		let refused = false;
		session.setCooperativeRestartBoundary(() => () => {
			refused = true;
			return false;
		});

		await session.prompt("run both probes");
		await session.waitForIdle();
		expect(refused).toBe(true);
		expect(mock.calls).toHaveLength(2);
		expect(hasRestorableTurn(manager.getBranch())).toBe(false);
	});

	it("does not upgrade while another admitted prompt is still preparing its attachment", async () => {
		const manager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const toolStarted = Promise.withResolvers<void>();
		const finishTools = Promise.withResolvers<void>();
		const imageStarted = Promise.withResolvers<void>();
		const finishImage = Promise.withResolvers<void>();
		const continued = Promise.withResolvers<void>();
		const normalization = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (images?.length) {
				imageStarted.resolve();
				await finishImage.promise;
			}
			return images;
		});
		const probe = probeTool(async value => {
			if (value !== "first") return;
			toolStarted.resolve();
			await finishTools.promise;
		});
		const { session, mock } = open(
			manager,
			[probe],
			[
				probeBatch,
				() => {
					continued.resolve();
					return reply("answered the tools");
				},
				reply("answered the attachment prompt"),
			],
		);
		let armed = false;
		session.setCooperativeRestartBoundary(() => () => {
			armed = true;
			return true;
		});

		const first = session.prompt("run both probes");
		try {
			await toolStarted.promise;
			const second = session.prompt("review my attachment", {
				images: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
				streamingBehavior: "followUp",
			});
			await imageStarted.promise;
			finishTools.resolve();
			expect(await Promise.race([continued.promise.then(() => true), first.then(() => false)])).toBe(true);
			finishImage.resolve();
			await Promise.all([first, second]);
			await session.waitForIdle();
		} finally {
			finishTools.resolve();
			finishImage.resolve();
			normalization.mockRestore();
		}
		expect(armed).toBe(false);
		expect(mock.calls).toHaveLength(3);
	});

	it("does not arm a restart after the user cancels during the durable batch flush", async () => {
		const manager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const { session, mock } = open(manager, [probeTool(() => {})], [probeBatch, reply("should not answer")]);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let armed = false;
		const originalFlush = manager.flush.bind(manager);
		const flush = spyOn(manager, "flush");
		session.setCooperativeRestartBoundary(() => {
			flush.mockImplementationOnce(async () => {
				entered.resolve();
				await release.promise;
				await originalFlush();
			});
			return () => {
				armed = true;
				return true;
			};
		});

		const running = session.prompt("run both probes");
		try {
			const atFlush = await Promise.race([entered.promise.then(() => true), running.then(() => false)]);
			expect(atFlush).toBe(true);
			const cancelled = session.abort({ reason: USER_INTERRUPT_LABEL });
			release.resolve();
			await cancelled;
			await running;
		} finally {
			release.resolve();
			flush.mockRestore();
		}
		expect(armed).toBe(false);
		expect(mock.calls).toHaveLength(1);
		expect(hasRestorableTurn(manager.getBranch())).toBe(false);
	});

	// An idle compaction persisted an eval snapshot after the finished turn, then omp got SIGHUP.
	const idleCompacted = [...answered, snapshot, exit];
	const declined: Record<string, Step[]> = {
		"a turn the user interrupted": [
			user("run the probe"),
			call("call_1", "probe", { value: "x" }),
			toolResult("call_1", "probe", "Execution interrupted", { isError: true }),
			userAbort(),
		],
		"a finished turn": answered,
		"a finished turn followed by an idle compaction's eval snapshot": idleCompacted,
		// An older release's resume read that snapshot as an unfinished tail and closed it; then another restart.
		"a finished turn whose idle snapshot an older release closed": [...idleCompacted, abort(), exit],
	};

	it.each(Object.entries(declined))("leaves %s as it is", async (_label, steps) => {
		const { session, mock } = open(transcript(...steps));
		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(mock.calls.length).toBe(0);
	});

	// An extension's prompt hit a context overflow; recovery compacted, wrote an eval snapshot,
	// and a hard kill (no exit recorded) cut off the retried request.
	const overflowKilled = [...answered, extensionPrompt, snapshot];
	// An idle compaction's snapshot, then an extension's prompt a kill cut off before any answer.
	const promptAfterSnapshot = [...answered, snapshot, extensionPrompt, exit];
	const restorable: Record<string, Step[]> = {
		// A compaction mid-turn: the prompt was never answered, then the snapshot, then a shutdown cut it off.
		"shutdown abort after a mid-turn snapshot": [user("go on"), snapshot, exit, abort()],
		// A restored request a second shutdown cut off: the first abort stays on disk before the second.
		"second shutdown abort": [user("go on"), abort(), exit, abort()],
		"second shutdown abort after the reopen's snapshot": [user("go on"), abort(), snapshotEntry, exit, abort()],
		// A `/retry` after a clean quit and reopen, cut off by SIGHUP: a live abort (it has `completedAt`).
		"live /retry abort after reopen": [
			user("go on"),
			userAbort(),
			quit,
			snapshotEntry,
			exit,
			abort({ completedAt: 1 }),
		],
		"shutdown abort of an extension prompt": [...answered, extensionPrompt, exit, abort()],
		"hard-killed extension prompt after overflow compaction": overflowKilled,
		// Killed again after `--restore` closed that turn with its recovery abort.
		"the same, killed again after its recovery abort": [...overflowKilled, recover],
		// Esc, then `/retry` that overflowed; recovery's snapshot follows the old user abort.
		"hard-killed /retry after overflow": [user("go on"), userAbort({ completedAt: 1 }), snapshot],
		"hard-killed extension prompt after quit and reopen": [...answered, quit, extensionPrompt, snapshot],
		"extension prompt after an idle snapshot": promptAfterSnapshot,
		"the same, closed by exit recovery": [...promptAfterSnapshot, recover],
	};
	// Rendered and saved, never sent to the model: it cannot have started a turn.
	const displayOnly: Step = m => void m.appendCustomMessageEntry("bash-row", "ls", true, undefined, "user", 1, true);
	const notRestorable: Record<string, Step[]> = {
		"older release's abort after a snapshot entry": [...answered, snapshotEntry, exit, abort()],
		"idle snapshot followed only by a display-only custom message": [...answered, snapshot, displayOnly, exit],
	};

	it.each(Object.entries(restorable))("hasRestorableTurn: %s", (_label, steps) => {
		expect(hasRestorableTurn(transcript(...steps).getBranch())).toBe(true);
	});

	it.each(Object.entries(notRestorable))("hasRestorableTurn rejects: %s", (_label, steps) => {
		expect(hasRestorableTurn(transcript(...steps).getBranch())).toBe(false);
	});
});
