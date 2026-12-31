import { describe, expect, test } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import type { AgentSession } from "../src/session/agent-session";
import {
	OWNER_RESULT,
	type OwnerAction,
	type OwnerAssignment,
	type OwnerEvent,
	type OwnerReceipt,
	ownerReceiptText,
	OwnerRequestRuntime,
} from "../src/session/owner-requests";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { WaitTool } from "../src/tools/wait";
import { useSessionHarness } from "./helpers/agent-session-9";

const assignment: OwnerAssignment = {
	id: "user-test",
	version: 2,
	revision: 1,
	project: "",
	session: "",
	requester: "Build chat",
	created: 1,
	updated: 1,
	brief: {
		kind: "input",
		title: "Check keyboard navigation",
		why: "Uses a physical keyboard",
		findings: "The editor is ready",
		instructions: "Tab through input controls",
		blocked: "Release",
	},
	status: "assigned",
	later: 0,
	waiting: [],
	delivery: "",
	history: [],
};
const empty: OwnerEvent = { items: [], rules: [] };
const answer: OwnerEvent = {
	...empty,
	detail: {
		...assignment,
		version: 3,
		status: "clarifying",
		history: [
			{ at: 2, author: "You", op: "clarify", revision: 1, reply: { text: "Which keyboard layout?" } },
			{ at: 3, author: "You", op: "progress", revision: 1, reply: { text: "I have a keyboard now." } },
		],
	},
};

async function makeJournal(dir: string): Promise<SessionManager> {
	const scratch = SessionManager.inMemory(dir);
	try {
		scratch.appendMessage({ role: "user", content: "Check the release", timestamp: 1 });
		return await scratch.persistCopy({ sessionDir: dir, suppressBreadcrumb: true });
	} finally {
		await scratch.close();
	}
}

interface LinkOptions {
	early?: boolean | OwnerEvent;
	managed?: boolean;
	task?: OwnerAssignment;
	activeSession?: () => AgentSession;
}

function link(manager: SessionManager, branch = "original", options?: LinkOptions) {
	const deliveries: OwnerReceipt[] = [];
	const frames: { request: string; run: string; action: OwnerAction }[] = [];
	const acknowledged = Promise.withResolvers<void>();
	let canResume = true;
	const id = manager.getSessionId();
	const runtime = new OwnerRequestRuntime({
		manager,
		settleJournal: () => manager.flush(),
		canResume: () => canResume && !options?.activeSession?.().isRunActive,
		resume: async (receipt, verify) => {
			verify();
			deliveries.push(receipt);
			const session = options?.activeSession?.();
			if (session) await session.resumeOwnerResult(receipt, verify);
			else manager.appendCustomMessageEntry(OWNER_RESULT, ownerReceiptText(receipt), true, receipt, "agent");
		},
		evidence: async () => [],
		onError: message => {
			throw new Error(message);
		},
	});
	const ready = (run: string, event = answer) =>
		runtime.receive({ type: "owner_ready", id, request: "recorded-answer", run, event });
	runtime.connect({
		id,
		branch,
		managed: options?.managed !== false,
		send: (request, run, action) => {
			frames.push({ request, run, action });
			queueMicrotask(() => {
				if (action.op === "wait" && options?.early) ready(run, options.early === true ? answer : options.early);
				const event = action.op === "get" ? { ...empty, detail: options?.task ?? assignment } : empty;
				runtime.receive({ type: "owner_result", id, request, run, event });
				if (action.op === "ack") acknowledged.resolve();
			});
			return true;
		},
	});
	return {
		runtime,
		deliveries,
		frames,
		ready,
		acknowledged: acknowledged.promise,
		block: () => {
			canResume = false;
		},
		unblock: () => {
			canResume = true;
			runtime.maybeResume();
		},
	};
}

function tools(cwd: string, runtime: OwnerRequestRuntime, jobs?: AsyncJobManager): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "launch.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		ownerRequests: runtime,
		asyncJobManager: jobs,
		getAgentId: () => "Main",
	};
}

describe("wait for an owner assignment", () => {
	const harness = useSessionHarness();

	test("a human-only wait ends the model loop and a clarification continues it as a typed message", async () => {
		const manager = await makeJournal(harness.dir.path());
		const host = link(manager, "original", { activeSession: (): AgentSession => session });
		const { session, mock } = harness.create({
			sessionManager: manager,
			messages: manager.buildSessionContext().messages,
			tools: [new WaitTool(tools(harness.dir.path(), host.runtime)) as AgentTool],
			settings: { "compaction.enabled": false, "retry.enabled": false },
			mock: {
				responses: [
					{
						content: [
							{ type: "toolCall", id: "await-keyboard", name: "wait", arguments: { owner: assignment.id } },
						],
					},
					{ content: ["Use the standard layout."] },
				],
			},
		});
		session.subscribe(() => {});
		try {
			await session.prompt("Wait on the keyboard result");
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			const run = host.frames.find(frame => frame.action.op === "wait")?.run;
			if (!run) throw new Error("Wait was not registered");
			host.ready(run);
			await host.acknowledged;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(
				session.messages.find(message => message.role === "custom" && message.customType === OWNER_RESULT),
			).toMatchObject({ role: "custom", attribution: "agent", details: { op: "clarify", run } });
		} finally {
			host.runtime.close();
		}
	});

	test("an early clarification is returned in the wait result and acknowledged only once saved", async () => {
		using dir = TempDir.createSync("owner-wait-early-");
		const manager = await makeJournal(dir.path());
		const host = link(manager, "original", { early: true });
		try {
			const result = await new WaitTool(tools(dir.path(), host.runtime)).execute("wait-1", { owner: assignment.id });
			expect(result.details?.owner).toMatchObject({
				op: "clarify",
				revision: 1,
				author: "You",
				reply: { text: "Which keyboard layout?" },
			});
			expect(host.frames.some(frame => frame.action.op === "ack")).toBe(false);
			const message = {
				role: "toolResult",
				toolCallId: "wait-1",
				toolName: "wait",
				content: result.content,
				isError: false,
				details: result.details,
				timestamp: 4,
			} as const;
			manager.appendMessage(message);
			host.runtime.committed(message);
			await host.acknowledged;
			expect(host.deliveries).toEqual([]);
		} finally {
			host.runtime.close();
			await manager.close();
		}
	});

	const terminalTask: OwnerAssignment = {
		...assignment,
		brief: {
			...assignment.brief,
			kind: "work",
			title: "Restart the service",
			terminal: { argv: ["/usr/bin/systemctl", "restart", "example"], elevated: true },
		},
	};

	test.each([
		["terminal_exit", "completed", "7", "exited with status 7"],
		["terminal_cancelled", "withdrawn", "", "terminal run was cancelled"],
		["decline", "declined", "", "owner declined"],
		["withdraw", "withdrawn", "", "request was withdrawn"],
		["complete", "completed", "0", "No terminal outcome could be confirmed"],
		["terminal_exit", "completed", "7\n", "No terminal outcome could be confirmed"],
		["terminal_exit", "completed", "2147483648", "No terminal outcome could be confirmed"],
	] as const)(
		"a private wait treats %s with status %s and exit text %j safely",
		async (op, status, text, reported) => {
			using dir = TempDir.createSync("owner-terminal-wait-");
			const manager = await makeJournal(dir.path());
			const privateData = "private-terminal-data";
			const detail: OwnerAssignment = {
				...terminalTask,
				status,
				history: [
					{
						at: 3,
						author: "Companion",
						op,
						revision: terminalTask.revision,
						reply: { text, choice: privateData, files: [{ name: "capture.txt", data: privateData }] },
					},
				],
			};
			const host = link(manager, "original", { task: terminalTask, early: { ...empty, detail } });
			try {
				const result = await new WaitTool(tools(dir.path(), host.runtime)).execute("wait-terminal", {
					owner: terminalTask.id,
				});
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining(reported) });
				expect(result.details?.owner?.id).toBe(terminalTask.id);
				expect(JSON.stringify(result)).not.toContain(privateData);
				expect(JSON.stringify(result)).not.toContain("capture.txt");
			} finally {
				host.runtime.close();
				await manager.close();
			}
		},
	);

	test("the suspended wait links the terminal task and delivers only its outcome when the owner finishes", async () => {
		using dir = TempDir.createSync("owner-terminal-resume-");
		const manager = await makeJournal(dir.path());
		const host = link(manager, "original", { task: terminalTask });
		try {
			const waiting = await new WaitTool(tools(dir.path(), host.runtime)).execute("wait-terminal", {
				owner: terminalTask.id,
			});
			const pending = waiting.details?.waitingOwner;
			expect(pending).toMatchObject({ id: terminalTask.id, suspended: true });
			if (!pending) throw new Error("Wait was not registered");
			host.ready(pending.run, {
				...empty,
				detail: {
					...terminalTask,
					status: "completed",
					history: [
						{
							at: 3,
							author: "Companion",
							op: "terminal_exit",
							revision: terminalTask.revision,
							reply: { text: "0" },
						},
					],
				},
			});
			await host.acknowledged;
			expect(host.deliveries).toMatchObject([{ id: terminalTask.id, terminal: { status: "exited", code: 0 } }]);
		} finally {
			host.runtime.close();
			await manager.close();
		}
	});

	test("a subagent's result wins without waiting for the other subagent or the owner", async () => {
		using dir = TempDir.createSync("owner-wait-race-");
		const manager = await makeJournal(dir.path());
		const host = link(manager);
		const jobs = new AsyncJobManager({ onJobComplete: () => {} });
		const first = Promise.withResolvers<string>();
		const second = Promise.withResolvers<string>();
		const job = jobs.register("task", "keyboard", () => first.promise, { ownerId: "Main" });
		jobs.register("task", "display", () => second.promise, { ownerId: "Main" });
		try {
			const watching = Promise.withResolvers<void>();
			const waiting = new WaitTool(tools(dir.path(), host.runtime, jobs)).execute(
				"wait-2",
				{ owner: assignment.id },
				undefined,
				update => {
					if (update.details?.waitingOwner) watching.resolve();
				},
			);
			await watching.promise;
			first.resolve("first completed");
			const result = await waiting;
			expect(result.details?.jobs?.find(candidate => candidate.id === job)?.status).toBe("completed");
			expect(host.frames.find(frame => frame.action.op === "unwait")?.action.id).toBe(assignment.id);
			const run = host.frames.find(frame => frame.action.op === "wait")?.run;
			if (!run) throw new Error("Wait was not registered");
			host.ready(run);
			expect(host.deliveries).toEqual([]);
		} finally {
			first.resolve("");
			second.resolve("");
			host.runtime.close();
			await manager.close();
		}
	});

	test("only the original managed journal reattaches and one typed delivery waits for an idle boundary", async () => {
		using dir = TempDir.createSync("owner-wait-restart-");
		const manager = await makeJournal(dir.path());
		const source = manager.getSessionFile()!;
		const host = link(manager);
		const waiting = await new WaitTool(tools(dir.path(), host.runtime)).execute("wait-3", { owner: assignment.id });
		expect(waiting.details?.waitingOwner?.suspended).toBe(true);
		const run = host.frames.find(frame => frame.action.op === "wait")?.run;
		if (!run) throw new Error("Wait was not registered");
		host.runtime.close();
		await manager.close();
		const fork = await SessionManager.forkFrom(source, dir.path(), dir.path(), undefined, {
			suppressBreadcrumb: true,
		});
		const forkHost = link(fork, "fork");
		const resumed = await SessionManager.open(source, dir.path(), undefined, { suppressBreadcrumb: true });
		const manual = link(resumed, "manual", { managed: false });
		expect(manual.frames[0]?.action.session).toBeUndefined();
		manual.runtime.close();
		const reconnected = link(resumed, "restored");
		try {
			expect(forkHost.frames[0]?.action.session).toBeUndefined();
			expect(reconnected.frames[0]?.action).toMatchObject({ op: "hello", session: run, id: assignment.id });
			reconnected.block();
			reconnected.ready("different-run");
			reconnected.ready(run);
			expect(reconnected.deliveries).toEqual([]);
			reconnected.unblock();
			reconnected.ready(run);
			await reconnected.acknowledged;
			expect(reconnected.deliveries).toHaveLength(1);
			expect(reconnected.deliveries[0]).toMatchObject({ run, op: "clarify" });
		} finally {
			forkHost.runtime.close();
			reconnected.runtime.close();
			await fork.close();
			await resumed.close();
		}
	});

	test("a mutation with a lost receipt replays using the same request ID after reconnect", async () => {
		using dir = TempDir.createSync("owner-link-retry-");
		const manager = await makeJournal(dir.path());
		const host = link(manager);
		const id = manager.getSessionId();
		let connected = false;
		const sent: string[] = [];
		const attach = () =>
			host.runtime.connect({
				id,
				branch: "original",
				managed: true,
				send: (request, run, action) => {
					if (action.op === "create") sent.push(request);
					if (action.op !== "create" || connected) {
						const event = action.op === "create" ? { ...empty, detail: assignment } : empty;
						queueMicrotask(() => host.runtime.receive({ type: "owner_result", id, request, run, event }));
					}
					return true;
				},
			});
		try {
			host.runtime.disconnect();
			attach();
			const pending = host.runtime.request("the-tool-call", { op: "create", brief: assignment.brief });
			host.runtime.disconnect();
			connected = true;
			attach();
			expect((await pending).detail?.id).toBe(assignment.id);
			expect(sent).toEqual(["the-tool-call", "the-tool-call"]);
		} finally {
			host.runtime.close();
			await manager.close();
		}
	});

	test("an intervening user prompt precludes automatic recovery without a stop receipt", async () => {
		using dir = TempDir.createSync("owner-wait-moved-on-");
		const manager = await makeJournal(dir.path());
		const source = manager.getSessionFile()!;
		const host = link(manager);
		await new WaitTool(tools(dir.path(), host.runtime)).execute("wait-5", { owner: assignment.id });
		// A crash can follow a newer prompt before the old cancellation reaches the hub.
		manager.appendMessage({ role: "user", content: "Use a different approach instead", timestamp: 2 });
		await manager.flush();
		host.runtime.close();
		await manager.close();
		const resumed = await SessionManager.open(source, dir.path(), undefined, { suppressBreadcrumb: true });
		const reconnected = link(resumed, "restored");
		try {
			expect(reconnected.frames[0]?.action.session).toBeUndefined();
		} finally {
			reconnected.runtime.close();
			await resumed.close();
		}
	});

	test("stopping offline persists cancellation and a stale result cannot start a turn after restart", async () => {
		using dir = TempDir.createSync("owner-wait-stop-");
		const manager = await makeJournal(dir.path());
		const source = manager.getSessionFile()!;
		const host = link(manager);
		await new WaitTool(tools(dir.path(), host.runtime)).execute("wait-4", { owner: assignment.id });
		const run = host.frames.find(frame => frame.action.op === "wait")?.run;
		if (!run) throw new Error("Wait was not registered");
		host.runtime.disconnect();
		await host.runtime.stop();
		host.runtime.close();
		await manager.close();
		const resumed = await SessionManager.open(source, dir.path(), undefined, { suppressBreadcrumb: true });
		const reconnected = link(resumed, "restored");
		try {
			expect(reconnected.frames[0]?.action.session).toBeUndefined();
			expect(reconnected.frames.find(frame => frame.action.op === "unwait")?.run).toBe(run);
			reconnected.ready(run);
			expect(reconnected.deliveries).toEqual([]);
		} finally {
			reconnected.runtime.close();
			await resumed.close();
		}
	});
});
