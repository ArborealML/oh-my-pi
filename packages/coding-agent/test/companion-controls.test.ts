import { afterEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { Agent, type AgentMessage, markQueuedMessageOrder, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { CollabGuestLink } from "../src/collab/guest";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { trackStartupFailures } from "../src/extensibility/extensions/load-errors";
import { InternalUrlRouter, sessionLocalProtocolOptions } from "../src/internal-urls";
import { CompanionAgentChat } from "../src/modes/companion-bridge";
import { type CompanionControls, createCompanionControls } from "../src/modes/companion-controls";
import { COMPANION_ATTACHMENT_BYTES } from "../src/modes/companion-files";
import { InputController } from "../src/modes/controllers/input-controller";
import type { InteractiveMode } from "../src/modes/interactive-mode";
import type { CompactionQueuedMessage, InteractiveModeContext } from "../src/modes/types";
import { AgentRegistry } from "../src/registry/agent-registry";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { AgentSession } from "../src/session/agent-session";
import type { AgentSessionHandle } from "../src/session/agent-session-handle";
import { AuthStorage } from "../src/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../src/session/messages";
import { CURRENT_SESSION_VERSION } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import type { TodoPhase } from "../src/tools/details/todo";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "../src/tools/todo";
import { Composer } from "../src/ui/composer/composer";
import { initTheme } from "../src/ui/theme/service";
import { EventBus } from "../src/utils/event-bus";
import { assistantMessage, messageTexts, type TestSessionOptions, useSessionHarness } from "./helpers/agent-session-8";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { testModel } from "./helpers/t-model-3";

const controlsToDispose: CompanionControls[] = [];
afterEach(() => {
	for (const controls of controlsToDispose.splice(0)) controls.dispose();
	AgentRegistry.resetGlobalForTests();
});

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 };
}

const harness = useSessionHarness();

function queueRows(texts: readonly string[]) {
	return texts.map(text => ({ text }));
}

function fixture(
	options: {
		guest?: CollabGuestLink;
		bridgeToken?: string;
		imageInput?: boolean;
		fileInput?: boolean;
		loadFailures?: string[];
	} = {},
) {
	const manager = {
		getSessionId: () => "current-root",
		getSessionFile: () => undefined,
		getCwd: () => "/original",
		branchNavigationRevision: 0,
	};
	const mode = {
		sessionManager: manager,
		session: {
			sessionManager: manager,
			model: { provider: "test", id: "default", input: ["text", "image"] as ("text" | "image")[] },
			transcriptEpoch: 0,
			isRunActive: false,
			isStreaming: false,
			isSessionTransitioning: false,
			getCompanionQueue: () => ({ steering: queueRows([]), followUp: queueRows([]), liveSteered: 0 }),
			isPlainQueueEdit: () => true,
		},
		compactionQueuedMessages: [] as CompactionQueuedMessage[],
		updatePendingMessagesDisplay: () => {},
		collabGuest: options.guest,
	};
	if (options.loadFailures)
		trackStartupFailures(
			mode.session,
			options.loadFailures.map(path => ({ path, error: "private" })),
		);
	const controls = createCompanionControls(mode as unknown as InteractiveMode, {
		terminalOnly: () => false,
		bridgeToken: options.bridgeToken,
		imageInput: options.imageInput,
		fileInput: options.fileInput,
	});
	controlsToDispose.push(controls);
	return { controls, manager, mode };
}

function interruptibleResponse(): { entered: Promise<void>; response: MockHandler } {
	const entered = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		async response(_context, options) {
			const signal = options?.signal;
			if (!signal) throw new Error("Expected an interruptible stream");
			const stopped = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => stopped.resolve(), { once: true });
			entered.resolve();
			await stopped.promise;
			return { content: ["Interrupted"] };
		},
	};
}

function submissionFixture(
	options: TestSessionOptions,
	{
		terminalOnly = () => false,
		beforeImmediate,
		immediate = true,
	}: { terminalOnly?: () => boolean; beforeImmediate?: () => Promise<void>; immediate?: boolean } = {},
) {
	initTheme();
	const fixture = harness.create(options);
	const { session, sessionManager, settings } = fixture;
	const ctx = createInteractiveModeContext({
		session,
		sessionManager,
		settings,
		isGuidedGoalInterviewActive: () => false,
		withLocalSubmission: (_text, dispatch) => dispatch(),
		loopModeEnabled: true,
		loopPrompt: "First prompt",
	});
	ctx.pauseLoop = () => {
		ctx.loopPrompt = undefined;
	};
	ctx.setLoopPrompt = text => {
		ctx.loopPrompt = text;
	};
	const submit = new InputController(ctx).setupEditorSubmitHandler();
	const mode = Object.assign(ctx, { hasPendingSubmission: () => false });
	const controls = createCompanionControls(mode as unknown as InteractiveMode, {
		terminalOnly,
		imageInput: true,
		fileInput: true,
		submitRunning: (text, id, run, images, files) => submit(text, id, images, files, run),
		submitImmediate: immediate
			? async (text, id, input) => {
					await beforeImmediate?.();
					return submit(text, id, undefined, undefined, undefined, undefined, input);
				}
			: undefined,
	});
	controlsToDispose.push(controls);
	return { ...fixture, controls, ctx };
}

function register(id: string, session: AgentSessionHandle | null, status: "running" | "parked" = "running") {
	return AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		status,
		session,
		history: { rootSessionId: "current-root" },
	});
}

it("advertises file uploads on text-only models and withholds uploads from Collab guests", () => {
	const { controls, mode } = fixture({ imageInput: true, fileInput: true });
	expect(controls.snapshot()).toMatchObject({ images: true, files: true });
	mode.session.model.input = ["text"];
	expect(controls.snapshot().images).toBeUndefined();
	expect(controls.snapshot().files).toBe(true);
	const disabled = fixture().controls.snapshot();
	const guest = fixture({ imageInput: true, fileInput: true, guest: {} as CollabGuestLink }).controls.snapshot();
	for (const state of [disabled, guest]) {
		expect(state.images).toBeUndefined();
		expect(state.files).toBeUndefined();
	}
});

it("masks failed extension names and omits host diagnostics from guest views", () => {
	const options = { bridgeToken: "sensitive", loadFailures: ["local.js", "sensitive.ts"] };
	expect(fixture(options).controls.snapshot().loadFailures).toEqual(["local.js", "[redacted].ts"]);
	expect(fixture({ ...options, guest: {} as CollabGuestLink }).controls.snapshot().loadFailures).toBeUndefined();
});

it("keeps startup failures with the original session and workspace", () => {
	const { manager, controls } = fixture({ loadFailures: ["local.js"] });
	expect(controls.snapshot().loadFailures).toEqual(["local.js"]);
	manager.getSessionId = () => "another";
	expect(controls.snapshot().loadFailures).toBeUndefined();
	manager.getSessionId = () => "current-root";
	manager.getCwd = () => "/another";
	expect(controls.snapshot().loadFailures).toBeUndefined();
});

it("does not expose or change models from a Collab guest", async () => {
	const { controls } = fixture({ guest: {} as CollabGuestLink });
	expect(controls.snapshot().model).toBeUndefined();
	expect(() => [...controls.models!(true)]).toThrow("Collab host");
	await expect(controls.execute({ op: "model", target: "test/default" })).rejects.toThrow("Collab host");
});

it("selects only an exact, unambiguous session model without changing the default", async () => {
	using dir = TempDir.createSync("omp-companion-model-");
	const authStorage = await AuthStorage.create(":memory:");
	using _auth = { [Symbol.dispose]: () => authStorage.close() };
	const first = { ...testModel({ id: "demo" }), contextWindow: 272000 };
	const second = { ...testModel({ id: "publisher/demo" }), contextWindow: 922000 };
	const ambiguous = testModel({ id: "ambiguous" });
	const ambiguousVariant = { ...ambiguous, baseUrl: "https://variant.invalid/v1" };
	const settings = Settings.isolated();
	settings.setModelRole("default", "test/demo");
	const sessionManager = SessionManager.inMemory();
	const registry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: first, systemPrompt: ["Test"], tools: [] } }),
		sessionManager,
		settings,
		modelRegistry: registry,
	});
	await using _session = { [Symbol.asyncDispose]: () => session.dispose() };
	spyOn(session, "getAvailableModels").mockReturnValue([first, second, ambiguous, ambiguousVariant]);
	spyOn(registry, "hasConfiguredAuth").mockReturnValue(true);
	const mode = { session, sessionManager, hasPendingSubmission: () => false, compactionQueuedMessages: [] };
	const controls = createCompanionControls(mode as unknown as InteractiveMode, { terminalOnly: () => false });
	controlsToDispose.push(controls);

	expect([...controls.models!()]).toMatchObject([
		{ id: "test/demo", window: 272000 },
		{ id: "test/publisher/demo", window: 922000 },
	]);
	for (const target of ["test/ambiguous", "publisher/demo"]) {
		await expect(controls.execute({ op: "model", target })).rejects.toThrow("not available");
	}

	// A local model may need a metadata probe. Do not publish its result in a different session.
	const metadata = Promise.withResolvers<void>();
	spyOn(registry, "refreshSelectedModelMetadata").mockImplementationOnce(async model => {
		await metadata.promise;
		return model;
	});
	const selection = { op: "model", target: "test/publisher/demo" } as const;
	const stale = controls.execute(selection);
	mode.sessionManager = SessionManager.inMemory();
	metadata.resolve();
	await expect(stale).rejects.toThrow("changed sessions or branches");
	expect(session.model?.id).toBe(first.id);
	expect(sessionManager.getEntries().filter(entry => entry.type === "model_change")).toEqual([]);

	mode.sessionManager = sessionManager;
	registry.suppressSelector(selection.target, Number.MAX_SAFE_INTEGER);
	await controls.execute(selection);
	expect(controls.snapshot().model).toBe("test/publisher/demo");
	expect(settings.getModelRole("default")).toBe("test/demo");
	expect(registry.isSelectorSuppressed(selection.target)).toBe(true);
	expect(session.messages).toEqual([]);
});

it("lists eligible unloaded AIR models on opt-in but requires fresh residency to select them", async () => {
	const ordinary = {
		...testModel({ id: "ordinary" }),
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low] } as const,
	};
	const warm = testModel({ provider: "air", id: "warm" });
	const other = testModel({ provider: "air", id: "publisher/other", contextWindow: 32768 });
	const restricted = testModel({ provider: "air", id: "restricted" });
	const ambiguous = testModel({ provider: "air", id: "publisher/ambiguous" });
	const variant = { ...ambiguous, baseUrl: "https://variant.invalid/v1" };
	const { session, sessionManager } = harness.create({
		model: ordinary,
		settings: { enabledModels: ["test/ordinary", "air/warm", "air/publisher/*"] },
	});
	spyOn(session.modelRegistry, "getAvailable").mockReturnValue([ordinary, other, warm, restricted]);
	spyOn(session.modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
	const eventBus = new EventBus();
	const mode = { session, sessionManager, eventBus, hasPendingSubmission: () => false, compactionQueuedMessages: [] };
	const controls = createCompanionControls(mode as unknown as InteractiveMode, { terminalOnly: () => false });
	controlsToDispose.push(controls);

	const select = { op: "model", target: "air/warm" } as const;
	const denied = { op: "model", target: "air/publisher/other" } as const;
	const ordinaryRow = { id: "test/ordinary", window: ordinary.contextWindow ?? 0 };
	const currentRow = { ...ordinaryRow, current: true, efforts: ["low"] };
	const warmRow = { id: "air/warm", window: warm.contextWindow ?? 0 };
	const otherRow = { id: "air/publisher/other", window: 32768 };
	expect([...controls.models!()]).toMatchObject([ordinaryRow]);
	expect([...controls.models!(true)]).toMatchObject([currentRow, otherRow, warmRow]);
	await expect(controls.execute(select)).rejects.toThrow("not available");
	// enabledModels deduplicates IDs. Exercise a session that still offers two
	// distinct routes with the same spelling at the controls boundary.
	const routes = spyOn(session, "getAvailableModels").mockReturnValue([ordinary, other, warm, ambiguous, variant]);
	expect([...controls.models!(true)]).toMatchObject([currentRow, otherRow, warmRow]);
	routes.mockRestore();

	let active = new Set([warm.id, restricted.id]);
	eventBus.on("air:resident-models:v1", data => {
		const query = data as { sessionId: string; accept(ids: ReadonlySet<string>): void };
		if (query.sessionId === sessionManager.getSessionId()) query.accept(active);
	});
	expect([...controls.models!()]).toMatchObject([ordinaryRow, warmRow]);
	expect([...controls.models!(true)]).toMatchObject([currentRow, { ...warmRow, resident: true }, otherRow]);
	await expect(controls.execute(denied)).rejects.toThrow("not available");
	await expect(controls.execute({ op: "model", target: "air/restricted" })).rejects.toThrow("not available");

	const metadata = Promise.withResolvers<void>();
	const probing = Promise.withResolvers<void>();
	spyOn(session.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => {
		probing.resolve();
		await metadata.promise;
		return model;
	});
	const before = session.model;
	const waiting = controls.execute(select);
	await Promise.race([waiting, probing.promise]);
	active = new Set([other.id]);
	metadata.resolve();
	await expect(waiting).rejects.toThrow("not available");
	expect(session.model).toBe(before);
	expect([...controls.models!(true)]).toMatchObject([currentRow, { ...otherRow, resident: true }, warmRow]);
	await controls.execute(denied);
	expect(controls.snapshot().model).toBe("air/publisher/other");
});

it.each([false, true])("isolates unavailable AIR choices from selection (provider disabled: %s)", async disabled => {
	const ordinary = testModel({ id: "ordinary" });
	const { session, sessionManager } = harness.create({
		model: ordinary,
		settings: { enabledModels: ["test/ordinary", "air/allowed/*"], disabledProviders: disabled ? ["air"] : [] },
	});
	spyOn(session.modelRegistry, "getAvailable").mockReturnValue([ordinary]);
	const eventBus = new EventBus();
	const mode = { session, sessionManager, eventBus, hasPendingSubmission: () => false, compactionQueuedMessages: [] };
	const controls = createCompanionControls(mode as unknown as InteractiveMode, { terminalOnly: () => false });
	controlsToDispose.push(controls);
	const id = "allowed/large";
	eventBus.on("air:resident-models:v1", data => {
		const query = data as { accept(ids: Set<string>, unavailable: Map<string, string>): void };
		query.accept(
			new Set([id]),
			new Map([
				[id, "Needs GPU 1."],
				["hidden", "Private."],
			]),
		);
	});
	const regular = [{ id: "test/ordinary", window: ordinary.contextWindow }];
	expect([...controls.models!(true)]).toMatchObject(
		disabled ? regular : [...regular, { id: `air/${id}`, window: 0, unavailable: "Needs GPU 1." }],
	);
	expect([...controls.models!()]).toMatchObject(regular);
	expect(session.getAvailableModels().map(model => model.id)).toEqual([ordinary.id]);
	await expect(controls.execute({ op: "model", target: `air/${id}` })).rejects.toThrow("not available");
});

it.each(["steer", "followUp"] as const)("refuses stale %s after preparing the text", async op => {
	using dir = TempDir.createSync("omp-companion-queue-");
	const authStorage = await AuthStorage.create(":memory:");
	using _auth = { [Symbol.dispose]: () => authStorage.close() };
	const session = new AgentSession({
		agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [] } }),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
	});
	await using _session = { [Symbol.asyncDispose]: () => session.dispose() };
	let currentRun = true;
	const queued = session[op]("Only for the old run", undefined, {
		verifyQueueAdmission: () => {
			if (!currentRun) throw new Error("Run changed");
		},
	});
	currentRun = false;
	await expect(queued).rejects.toThrow("Run changed");
	expect(session.getQueuedMessages().steering).toEqual([]);
	expect(session.getQueuedMessages().followUp).toEqual([]);
});

it("interrupts once, sends the replacement before queued input, and keeps the terminal draft", async () => {
	const { entered, response } = interruptibleResponse();
	const { controls, ctx, session, mock } = submissionFixture({
		mock: {
			responses: [response, { content: ["Replacement answered"] }, { content: ["Follow-up answered"] }],
		},
	});
	ctx.composer.setText("Terminal draft");
	ctx.composer.setSubmitTransform(text => (text === "Turn this into a command" ? "/new" : text));
	const original = session.prompt("First prompt");
	await entered;
	expect(controls.snapshot().immediate).toBe(true);
	await session.followUp("Queued follow-up");

	for (const text of ["/new", "=> later", "! echo no", "Turn this into a command"]) {
		await expect(controls.execute({ op: "immediate", text })).rejects.toThrow("not commands");
	}
	expect(session.isAborting).toBe(false);
	expect(session.isRunActive).toBe(true);
	expect(session.getQueuedMessages().followUp).toEqual(["Queued follow-up"]);

	await controls.execute({ op: "immediate", text: "Replacement" });
	await original;
	await session.waitForRunEnd();
	expect(mock.calls.slice(1).map(call => messageTexts(call.context.messages.filter(m => m.role === "user")))).toEqual([
		["First prompt", "Replacement"],
		["First prompt", "Replacement", "Queued follow-up"],
	]);
	expect(ctx.composer.text()).toBe("Terminal draft");
	expect(ctx.loopPrompt).toBeUndefined();
});

it.each(["text", "skill"])("refuses to interrupt a %s follow-up delivered during immediate preflight", async kind => {
	const release = Promise.withResolvers<void>();
	const first = Promise.withResolvers<void>();
	const next = interruptibleResponse();
	const { controls, session, mock } = submissionFixture(
		{
			mock: {
				responses: [
					async () => {
						first.resolve();
						await release.promise;
						return { content: ["First answer"] };
					},
					next.response,
					{ content: ["Unexpected replacement"] },
				],
			},
		},
		{
			beforeImmediate: async () => {
				release.resolve();
				await next.entered;
			},
		},
	);
	const original = session.prompt("First");
	await first.promise;
	controls.snapshot();
	if (kind === "skill") {
		await session.promptCustomMessage(
			{ customType: SKILL_PROMPT_MESSAGE_TYPE, attribution: "user", content: "Second", display: true },
			{ streamingBehavior: "followUp" },
		);
	} else {
		await session.followUp("Second");
	}
	const abort = spyOn(session, "abort");
	try {
		await expect(controls.execute({ op: "immediate", text: "Replacement" })).rejects.toThrow("active run changed");
		expect(abort).not.toHaveBeenCalled();
		expect(session.isRunActive).toBe(true);
		expect(mock.calls).toHaveLength(2);
	} finally {
		await session.abort();
		await original;
	}
});

const attachedSendCases = [
	{ op: "steerAttached", immediate: true },
	{ op: "followUpAttached", immediate: true },
	{ op: "steerAttached", immediate: false },
	{ op: "followUpAttached", immediate: false },
] as const;

it.each(attachedSendCases)(
	"rejects $op and removes staged files when the next prompt starts (Immediate: $immediate)",
	async ({ op, immediate }) => {
		using dir = TempDir.createSync("omp-companion-stale-running-upload-");
		const first = Promise.withResolvers<void>();
		const finishFirst = Promise.withResolvers<void>();
		const next = interruptibleResponse();
		const { controls, ctx, session, sessionManager } = submissionFixture(
			{
				mock: {
					responses: [
						async () => {
							first.resolve();
							await finishFirst.promise;
							return { content: ["First answer"] };
						},
						next.response,
					],
				},
			},
			{ immediate },
		);
		spyOn(sessionManager, "getArtifactsDir").mockReturnValue(dir.path());
		const staged = Promise.withResolvers<void>();
		const dispatch = Promise.withResolvers<void>();
		ctx.withLocalSubmission = async (_text, send) => {
			staged.resolve();
			await dispatch.promise;
			return send();
		};

		const original = session.prompt("First");
		await first.promise;
		const startedAt = session.runStartedAt;
		let upload: Promise<unknown> | undefined;
		try {
			await session.followUp("Second");
			upload = controls.execute({
				op,
				text: "Inspect this file",
				files: [{ name: "notes.txt", data: "aGVsbG8=" }],
			});
			await Promise.race([staged.promise, upload]);
			const [folder] = await fs.readdir(dir.join("local"));
			expect(await Bun.file(dir.join("local", folder!, "1-notes.txt")).text()).toBe("hello");

			finishFirst.resolve();
			await next.entered;
			expect(session.runStartedAt).toBe(startedAt);
			expect(session.isRunActive).toBe(true);
			dispatch.resolve();

			await expect(upload).rejects.toThrow("active run changed");
			expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
			expect(await fs.readdir(dir.join("local"))).toEqual([]);
		} finally {
			finishFirst.resolve();
			dispatch.resolve();
			await upload?.catch(() => {});
			await session.abort({ deliverQueuedMessages: false });
			await original;
		}
	},
);

it("refuses Immediate before abort when a terminal command starts during preflight", async () => {
	const { entered, response } = interruptibleResponse();
	const { controls, session } = submissionFixture(
		{ mock: { responses: [response] } },
		{
			beforeImmediate: async () => {
				Object.defineProperty(session, "isBashRunning", { value: true, configurable: true });
			},
		},
	);
	const original = session.prompt("First");
	await entered;
	const abort = spyOn(session, "abort");
	try {
		await expect(controls.execute({ op: "immediate", text: "Replacement" })).rejects.toThrow();
		expect(abort).not.toHaveBeenCalled();
		expect(session.isRunActive).toBe(true);
	} finally {
		Reflect.deleteProperty(session, "isBashRunning");
		await session.abort();
		await original;
	}
});

it.each(["decision", "session"] as const)(
	"does not send the replacement if the %s changes during interruption",
	async changed => {
		const { entered, response } = interruptibleResponse();
		let terminalOnly = false;
		const { controls, session, sessionManager, mock } = submissionFixture(
			{ mock: { responses: [response] } },
			{ terminalOnly: () => terminalOnly },
		);
		const abort = session.abort.bind(session);
		const sessionId = spyOn(sessionManager, "getSessionId");
		spyOn(session, "abort").mockImplementationOnce(async options => {
			await abort(options);
			if (changed === "decision") terminalOnly = true;
			else sessionId.mockReturnValue("other-session");
		});
		const original = session.prompt("First prompt");
		await entered;

		await expect(controls.execute({ op: "immediate", text: "Replacement" })).rejects.toThrow(
			changed === "decision" ? "open dialog" : "changed sessions or branches",
		);
		await original;
		expect(mock.calls).toHaveLength(1);
	},
);

it("does not let a stale Stop target a same-name revived agent", async () => {
	const { controls } = fixture();
	const old = register("reader", null, "parked");
	const target = controls.snapshot().agents[0]!.id;
	const registry = AgentRegistry.global();
	registry.setStatus(old.id, "aborted", old);
	const revived = registry.reopen(old.id, old)!;

	await expect(controls.execute({ op: "stop", target })).rejects.toThrow("agent changed");
	expect(registry.get(old.id)).toBe(revived);
	expect(revived.status).toBe("parked");
	expect(controls.snapshot().agents[0]!.id).not.toBe(target);
});

it("keeps an open chat through kill and revival but rejects retired target IDs and same-name replacements", async () => {
	const { controls, manager } = fixture();
	const registry = AgentRegistry.global();
	const original = registry.register({
		id: "reader",
		displayName: "Reader",
		kind: "sub",
		status: "parked",
		session: null,
		sessionFile: "/registered-reader.jsonl",
		history: { rootSessionId: "current-root" },
	});
	const first = controls.snapshot().agents[0]!;
	expect(first.chat).toBeDefined();
	registry.setStatus(original.id, "aborted", original);
	const killed = controls.snapshot().agents[0]!;
	expect(killed.id).not.toBe(first.id);
	expect(killed.chat).toBe(first.chat);
	registry.reopen(original.id, original);
	const revived = controls.snapshot().agents[0]!;
	expect(revived.id).not.toBe(killed.id);
	expect(revived.chat).toBe(first.chat);
	await expect(controls.agentChat!(killed.id, () => {})).rejects.toThrow("agent changed");
	await expect(controls.agentChat!(first.chat!, () => {})).rejects.toThrow("agent changed");
	manager.branchNavigationRevision++;
	expect(controls.snapshot().agents[0]!.chat).toBe(first.chat);

	register(original.id, null, "parked");
	const replacement = controls.snapshot().agents[0]!;
	expect(replacement.chat).not.toBe(first.chat);
	await expect(controls.agentChat!(revived.id, () => {})).rejects.toThrow("agent changed");
});

it("retires a parked target even when it wakes and parks between snapshots", async () => {
	const { controls } = fixture();
	const ref = register("reader", null, "parked");
	const target = controls.snapshot().agents[0]!.id;
	const registry = AgentRegistry.global();
	registry.setStatus(ref.id, "idle", ref);
	registry.setStatus(ref.id, "parked", ref);

	await expect(controls.execute({ op: "stop", target })).rejects.toThrow("agent changed");
	expect(ref.status).toBe("parked");
	expect(controls.snapshot().agents[0]!.id).not.toBe(target);
});

it("does not finish killing an agent after the terminal navigates during its abort", async () => {
	const { controls, manager } = fixture();
	const interrupted = Promise.withResolvers<void>();
	const ref = register("reader", { abort: () => interrupted.promise } as AgentSessionHandle);
	const target = controls.snapshot().agents[0]!.id;
	const stop = controls.execute({ op: "stop", target });
	manager.branchNavigationRevision++;
	interrupted.resolve();

	await expect(stop).rejects.toThrow("changed sessions or branches");
	expect(ref.status).toBe("running");
	expect(ref.session).not.toBeNull();
});

it("inspects visible agent messages, masking the link token and excluding other session trees", async () => {
	const bridgeToken = "CompanionTestToken012345678901234567890";
	const { controls, manager } = fixture({ bridgeToken });
	const registry = AgentRegistry.global();
	registry.register({
		id: "other-root",
		displayName: "Other session",
		kind: "sub",
		session: null,
		history: { rootSessionId: "previous-root" },
	});
	registry.register({
		id: "advisor",
		displayName: "Advisor",
		kind: "advisor",
		session: {
			messages: [
				userMessage(`Visible transcript ${bridgeToken}`),
				{ role: "developer", content: [{ type: "text", text: "Hidden instruction" }], timestamp: 1 },
			],
		} as AgentSessionHandle,
		history: { rootSessionId: "current-root" },
	});
	const state = controls.snapshot();
	expect(state.agents.map(agent => agent.label)).toEqual(["Advisor"]);
	const target = state.agents[0]!.id;
	await controls.execute({ op: "inspect", target });
	expect(controls.snapshot().inspection).toEqual({ id: target, text: "You: Visible transcript [redacted]" });
	await expect(controls.execute({ op: "message", target, text: "Continue" })).rejects.toThrow("cannot receive");
	await expect(controls.execute({ op: "stop", target })).rejects.toThrow("cannot be stopped");
	manager.branchNavigationRevision++;
	expect(controls.snapshot().inspection).toBeUndefined();
});

it("uses both the subagent and parent redactors for chat", async () => {
	const { controls, mode } = fixture();
	const agentSecret = "agent-specific-value";
	const parentSecret = "parent-specific-value";
	const key = "C".repeat(43);
	const agentMask = new SecretObfuscator([{ type: "plain", content: agentSecret }], key);
	const parentMask = new SecretObfuscator([{ type: "plain", content: parentSecret }], key);
	Object.assign(mode.session, { obfuscator: parentMask });
	const { session } = harness.create({
		config: { obfuscator: agentMask },
		messages: [userMessage(`Visible ${agentSecret} ${parentSecret}`)],
	});
	register("reader", session);
	const target = controls.snapshot().agents[0]!.id;
	const source = await controls.agentChat!(target, () => {});
	if (!("messages" in source) || source.messages[0]?.role !== "user") throw new Error("Expected a live child prompt");
	const text = source.mask(String(source.messages[0].content));
	expect(text).toStartWith("Visible ");
	expect(text).not.toContain(agentSecret);
	expect(text).not.toContain(parentSecret);
});

it("resolves assigned children to current roster targets without rebinding a reused registry name", () => {
	const { controls } = fixture();
	const registry = AgentRegistry.global();
	const child = (createdAt: number, parentId?: string, rootSessionId = "current-root") =>
		registry.register({
			id: "assigned-child",
			displayName: "Reviewer",
			kind: "sub",
			status: "parked",
			session: null,
			createdAt,
			parentId,
			history: { rootSessionId },
		});
	const first = child(100);
	const original = controls.snapshot().agents[0]!;
	expect(controls.todoAgentIdentity?.(first.id, 120, "task-call")).toBe(original.id);
	registry.unregister(first.id, first);
	expect(controls.todoAgentIdentity?.(first.id, 120, "task-call")).toBeUndefined();

	const replacement = child(200);
	const current = controls.snapshot().agents[0]!;
	expect(controls.todoAgentIdentity?.(first.id, 120, "task-call")).toBeUndefined();
	expect(controls.todoAgentIdentity?.(replacement.id, 220, "task-call")).toBe(current.id);
	registry.unregister(replacement.id, replacement);

	const nested = child(100, "different-parent");
	controls.snapshot();
	expect(controls.todoAgentIdentity?.(nested.id, 120, "task-call")).toBeUndefined();
	registry.unregister(nested.id, nested);

	const unrelated = child(100, undefined, "unrelated-root");
	controls.snapshot();
	expect(controls.todoAgentIdentity?.(unrelated.id, 120, "task-call")).toBeUndefined();
});

it("keeps concurrent agents in launch order without chaining older activity into the group", () => {
	const { controls } = fixture();
	const older = register("older", null, "parked");
	const second = register("second", null);
	const first = register("first", null);
	older.createdAt = 1;
	first.createdAt = 2;
	second.createdAt = 3;
	older.lastActivity = 14_999;
	first.lastActivity = 15_000;
	second.lastActivity = 30_000;
	const initial = controls.snapshot().agents;
	expect(initial.map(agent => agent.label)).toEqual(["first", "second", "older"]);
	first.lastActivity = 31_000;
	expect(controls.snapshot().agents).toEqual(initial);
	older.lastActivity = 50_000;
	expect(controls.snapshot().agents).toEqual([initial[2], initial[0], initial[1]]);
});

it("links a delayed child only to the task call in its launch record", () => {
	const { controls } = fixture();
	const { session, sessionManager } = harness.create();
	const child = AgentRegistry.global().register({
		id: "queued-reviewer",
		displayName: "Queued Reviewer",
		kind: "sub",
		session,
		createdAt: 200,
		history: { rootSessionId: "current-root" },
	});
	const target = controls.snapshot().agents[0]!;
	expect(controls.todoAgentIdentity?.(child.id, 120, "registered-task")).toBeUndefined();
	sessionManager.appendSessionInit({
		systemPrompt: [],
		task: "Review",
		tools: [],
		parentToolCallId: "registered-task",
	});
	expect(controls.todoAgentIdentity?.(child.id, 120, "different-task")).toBeUndefined();
	expect(controls.todoAgentIdentity?.(child.id, 120, "registered-task")).toBe(target.id);
});

it("shows Waiting only while all pending calls in the child's batch are waits", async () => {
	const { controls } = fixture();
	const { session } = harness.create({
		messages: [
			userMessage("Check progress"),
			assistantMessage([
				{ type: "toolCall", id: "a", name: "wait", arguments: {} },
				{ type: "toolCall", id: "b", name: "read", arguments: {} },
			]),
		],
	});
	register("reader", session);
	const target = controls.snapshot().agents[0]!.id;
	const activity = async () => {
		const source = await controls.agentChat!(target, () => {});
		if (!("messages" in source)) throw new Error("Expected a live child transcript");
		return source.details?.activity;
	};
	const pending = session.agent.state.pendingToolCalls;
	pending.add("a");
	pending.add("b");
	expect(await activity()).toBe("Executing tool");
	pending.delete("b");
	expect(await activity()).toBe("Waiting");
	pending.clear();
	expect(await activity()).toBeUndefined();
});

it("reads a local child's todo-only changes without recounting its context on every poll", async () => {
	const { controls } = fixture();
	const { session } = harness.create({ messages: [userMessage("Child prompt")] });
	session.setThinkingLevel(ThinkingLevel.Low);
	register("reader", session);
	const getContextUsage = spyOn(session, "getContextUsage");
	const getTodos = spyOn(session, "getTodoPhases");
	const target = controls.snapshot().agents[0]!.id;
	const read = async () => {
		const source = await controls.agentChat!(target, () => {});
		if (!("messages" in source)) throw new Error("Expected a live child transcript");
		return source;
	};
	const initial = await read();
	expect(getContextUsage).not.toHaveBeenCalled();
	const initialDetails = initial.details;
	expect(initialDetails).toMatchObject({
		model: `anthropic/${session.model!.id}`,
		effort: ThinkingLevel.Low,
		context: { tokens: expect.any(Number), window: session.model!.contextWindow },
		todos: [],
	});
	const todos: TodoPhase[] = [{ name: "Child work", tasks: [{ content: "Read fixture", status: "in_progress" }] }];
	session.setTodoPhases(todos);
	const updated = await read();
	expect(updated.messages).toBe(initial.messages);
	expect(updated.details).toMatchObject({ ...initialDetails, todos });
	expect((await read()).details?.todos).toEqual(todos);
	expect(getTodos).toHaveBeenCalledTimes(2);
	expect(getContextUsage).toHaveBeenCalledTimes(1);

	session.setTodoPhases([]);
	expect((await read()).details?.todos).toEqual([]);
	expect(getContextUsage).toHaveBeenCalledTimes(1);
});

it("keeps child-only redactions across parking and refreshes them with a growing journal", async () => {
	using dir = TempDir.createSync("omp-child-policy-");
	const { controls, mode, manager } = fixture();
	const settings = Settings.isolated({ "secrets.enabled": "on" });
	spyOn(settings, "getAgentDir").mockReturnValue(dir.join("profile"));
	Object.assign(mode.session, { settings });
	Object.assign(manager, { getCwd: () => dir.join("parent") });
	const child = dir.join("child");
	const file = dir.join("reader.jsonl");
	const policy = dir.join("child", ".omp", "secrets.yml");
	const first = "hidden-in-child-only";
	const second = "later-child-rule";
	const { session } = harness.create({
		config: { obfuscator: new SecretObfuscator([{ type: "plain", content: first }], "C".repeat(43)) },
	});
	spyOn(session.sessionManager, "getCwd").mockReturnValue(child);
	const registry = AgentRegistry.global();
	const ref = registry.register({
		id: "reader",
		displayName: "Reader",
		kind: "sub",
		session,
		sessionFile: file,
		sessionStorage: new FileSessionStorage(),
		history: { rootSessionId: "current-root" },
	});
	const page = new CompanionAgentChat();
	const read = async () => {
		const source = await controls.agentChat!(controls.snapshot().agents[0]!.id, () => {});
		if (!("messages" in source)) throw new Error("Expected child messages");
		return page.read({ version: "" }, source).details?.todos?.[0]?.tasks[0]?.content;
	};
	const list = (text: string): TodoPhase[] => [
		{ name: "Review", tasks: [{ content: `Check ${text}`, status: "in_progress" }] },
	];
	const write = async (values: string[]) => {
		await Bun.write(policy, values.map(content => `- type: plain\n  content: ${content}\n`).join(""));
		const records = [
			{ type: "session", version: CURRENT_SESSION_VERSION, id: "reader", cwd: child },
			{
				type: "custom",
				id: "todo",
				parentId: null,
				customType: USER_TODO_EDIT_CUSTOM_TYPE,
				data: { phases: list(values.join(" ")) },
			},
		];
		await Bun.write(
			file,
			records.map(record => JSON.stringify({ timestamp: "2026-12-22T00:00:00Z", ...record })).join("\n") + "\n",
		);
	};
	session.setTodoPhases(list(first));
	expect(await read()).toStartWith("Check ");
	expect(await read()).not.toContain(first);
	await write([first]);
	registry.detachSession(ref.id, ref);
	registry.setStatus(ref.id, "parked", ref);
	expect(await read()).toStartWith("Check ");
	expect(await read()).not.toContain(first);
	await write([first, second]);
	const grown = await read();
	expect(grown).toStartWith("Check ");
	expect(grown).not.toContain(first);
	expect(grown).not.toContain(second);
	registry.unregister(ref.id);
	registry.register({
		id: "reader",
		displayName: "Reader",
		kind: "sub",
		status: "parked",
		session: null,
		sessionFile: file,
		history: { rootSessionId: "current-root" },
	});
	// The unobserved header alone cannot authorize reading an unrelated project's rules.
	await expect(read()).rejects.toThrow("could not be protected");
});

it("keeps the model and effort selected by a prewalk handoff when the agent parks", async () => {
	using dir = TempDir.createSync("omp-companion-parked-model-");
	const { controls } = fixture();
	const file = dir.join("reader.jsonl");
	AgentRegistry.global().register({
		id: "reader",
		displayName: "Reader",
		kind: "sub",
		session: null,
		status: "parked",
		sessionFile: file,
		history: { rootSessionId: "current-root" },
	});
	const records = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: "reader", cwd: dir.join(".") },
		{ type: "model_change", id: "base", parentId: null, model: "test/plan" },
		{ type: "model_change", id: "handoff", parentId: "base", model: "test/execute", role: "prewalk" },
		{ type: "thinking_level_change", id: "effort", parentId: "handoff", thinkingLevel: "high" },
	];
	await Bun.write(
		file,
		records.map(record => JSON.stringify({ timestamp: "2026-12-22T00:00:00Z", ...record })).join("\n") + "\n",
	);
	const source = await controls.agentChat!(controls.snapshot().agents[0]!.id, () => {});
	if (!("messages" in source)) throw new Error("Expected child messages");
	expect(source.details).toMatchObject({ model: "test/execute", effort: "high" });
});

it("restores a parked child's selected branch details and clears them when its journal is gone", async () => {
	using dir = TempDir.createSync("omp-companion-agent-details-");
	const { controls } = fixture();
	const file = dir.join("reader.jsonl");
	const ref = AgentRegistry.global().register({
		id: "reader",
		displayName: "Reader",
		kind: "sub",
		session: null,
		status: "parked",
		sessionFile: file,
		activity: "Old activity",
		history: { rootSessionId: "current-root", resolvedModel: "test/old-registry-model" },
	});
	const timestamp = "2026-12-22T00:00:00Z";
	const todos = [{ name: "Child work", tasks: [{ content: "Check output", status: "completed" }] }];
	const records = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: "reader-session", timestamp, cwd: dir.join(".") },
		{ type: "model_change", id: "base", parentId: null, model: "test/child-model" },
		{ type: "thinking_level_change", id: "effort", parentId: "base", thinkingLevel: "high", configured: "auto" },
		{
			type: "custom",
			id: "todo",
			parentId: "effort",
			customType: USER_TODO_EDIT_CUSTOM_TYPE,
			data: { phases: todos },
		},
		{
			type: "model_change",
			id: "retry",
			parentId: "todo",
			model: "test/ephemeral-model",
			role: "fallback",
			resolvedModelIsFallback: true,
		},
		{ type: "thinking_level_change", id: "retry-effort", parentId: "retry", thinkingLevel: "low" },
		{ type: "model_change", id: "other", parentId: null, model: "test/other-branch" },
		{
			type: "custom",
			id: "late-entry",
			parentId: "other",
			activeLeafId: "retry-effort",
			customType: USER_TODO_EDIT_CUSTOM_TYPE,
			data: { phases: [] },
		},
	];
	const body = records.map(record => JSON.stringify({ timestamp, ...record })).join("\n") + "\n";
	await Bun.write(file, body);
	const target = controls.snapshot().agents[0]!.id;
	const read = async () => {
		const source = await controls.agentChat!(target, () => {});
		if (!("messages" in source)) throw new Error("Expected a parked child transcript");
		return source.details;
	};
	expect(await read()).toMatchObject({ model: "test/child-model", effort: "auto", todos });
	expect((await read())?.activity).toBeUndefined();
	expect((await read())?.context).toBeUndefined();

	const malformedTodo = {
		type: "custom",
		id: "malformed",
		parentId: "retry-effort",
		timestamp,
		customType: USER_TODO_EDIT_CUSTOM_TYPE,
		data: { phases: [{ name: "Broken" }] },
	};
	await Bun.write(file, `${body}${JSON.stringify(malformedTodo)}\n`);
	const updated = await read();
	expect(updated).toMatchObject({ model: "test/child-model", effort: "auto" });
	expect(updated?.todos).toBeUndefined();

	await fs.unlink(file);
	expect(await read()).toBeUndefined();
	expect(ref.session).toBeNull();
});

it("refreshes a parked chat when its registered transcript grows without reviving the subagent", async () => {
	using dir = TempDir.createSync("omp-companion-agent-history-");
	const { controls } = fixture();
	const file = dir.join("reader.jsonl");
	const ref = AgentRegistry.global().register({
		id: "reader",
		displayName: "Reader",
		kind: "sub",
		session: null,
		status: "parked",
		sessionFile: file,
		history: { rootSessionId: "current-root" },
	});
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "reader-session",
		timestamp: "2026-12-22T00:00:00Z",
		cwd: dir.join("."),
	};
	const initial = {
		type: "message",
		id: "first",
		parentId: null,
		timestamp: "2026-12-22T00:00:00Z",
		message: userMessage("First prompt"),
	};
	const first = `${JSON.stringify(header)}\n${JSON.stringify(initial)}\n`;
	await Bun.write(file, first);
	const target = controls.snapshot().agents[0]!.id;
	const read = async () => {
		const source = await controls.agentChat!(target, () => {});
		if (!("messages" in source)) throw new Error("Expected a parked transcript");
		return source.messages;
	};
	expect(await read()).toMatchObject([initial.message]);

	const later = {
		type: "message",
		id: "second",
		parentId: "first",
		timestamp: "2026-12-22T00:00:01Z",
		message: { ...userMessage("Second prompt"), timestamp: 2 },
	};
	await Bun.write(file, `${first}${JSON.stringify(later)}\n`);
	expect(await read()).toMatchObject([initial.message, later.message]);
	expect(ref.session).toBeNull();
	expect(controls.snapshot().agents[0]!.id).toBe(target);
});

it("inspects the Collab transcript but refuses mutations through its name-only mirror", async () => {
	const registry = new AgentRegistry();
	registry.register({ id: "host-agent", displayName: "Host agent", kind: "sub", session: null });
	const body = `${JSON.stringify({
		type: "message",
		id: "message-1",
		parentId: null,
		timestamp: "2026-12-22T00:00:00Z",
		message: userMessage("Visible on the host"),
	})}\n`;
	const { controls } = fixture({
		guest: {
			readOnly: false,
			agentRegistry: registry,
			hubRemote: {
				readTranscript: async (_id: string, from: number) => ({
					text: from === 0 ? body : "",
					newSize: Buffer.byteLength(body),
				}),
			},
		} as unknown as CollabGuestLink,
	});
	const agent = controls.snapshot().agents[0]!;
	expect(agent.chat).toBeUndefined();
	const target = agent.id;
	await expect(controls.execute({ op: "stop", target })).rejects.toThrow("Collab host terminal");
	await controls.execute({ op: "inspect", target });
	expect(controls.snapshot().inspection?.text).toBe("You: Visible on the host");
});

it("separates live and compaction steering from subsequent queued follow-ups", () => {
	const { controls, mode } = fixture();
	Object.assign(mode.session, {
		getCompanionQueue: () => ({
			steering: queueRows(["Already delivered", "Steer next"]),
			followUp: queueRows(["After the run"]),
			liveSteered: 1,
		}),
	});
	Object.assign(mode, {
		compactionQueuedMessages: [
			{ mode: "followUp", text: "Follow after compaction" },
			{ mode: "steer", text: "Steer after compaction" },
		],
		yieldCompaction: { text: "Resume after compaction" },
	});
	const { queue, steering, recall } = controls.snapshot();
	expect(steering).toBe(3);
	expect(queue.slice(0, steering)).toEqual(["Already delivered", "Steer next", "Steer after compaction"]);
	expect(queue.slice(steering)).toEqual(["After the run", "Resume after compaction", "Follow after compaction"]);
	expect(queue[recall!]).toBe("Steer next");
});

it("recalls the chronological suffix across queues without changing earlier targets", async () => {
	const { session, sessionManager, agent } = harness.create();
	const compaction: CompactionQueuedMessage = { mode: "steer", text: "Steer after compaction" };
	const mode = {
		session,
		sessionManager,
		compactionQueuedMessages: [compaction],
		updatePendingMessagesDisplay: () => {},
	};
	const controls = createCompanionControls(mode as unknown as InteractiveMode, { terminalOnly: () => false });
	controlsToDispose.push(controls);
	const earlier = userMessage("Earlier follow-up");
	const steer = userMessage("Start recall");
	const followUp = userMessage("Later follow-up");
	agent.followUp(earlier);
	agent.steer(steer);
	agent.followUp(followUp);
	markQueuedMessageOrder(compaction);

	const initial = controls.snapshot();
	expect(initial.queue).toEqual(["Start recall", compaction.text, "Earlier follow-up", "Later follow-up"]);
	const [start, compact, keep, oldLater] = initial.queueTargets!.map(target => target!.id);
	expect(initial.queueOrder).toEqual([keep, start, oldLater, compact]);
	for (const target of [start, compact])
		await expect(controls.execute({ op: "editQueued", target, text: "Never edited in place" })).rejects.toThrow(
			/Recall this steer/,
		);
	expect(agent.peekSteeringQueue()).toEqual([steer]);
	expect(mode.compactionQueuedMessages).toEqual([compaction]);
	await controls.execute({ op: "editQueued", target: oldLater, text: "New text, same send order" });
	const changed = controls.snapshot();
	const later = changed.queueTargets![3]!.id;
	expect(changed.queueOrder).toEqual([keep, start, later, compact]);
	await expect(controls.execute({ op: "recallQueued", targets: [start, oldLater, compact] })).rejects.toThrow(
		/cannot be restored/,
	);
	await expect(controls.execute({ op: "recallQueued", targets: [start, compact, later] })).rejects.toThrow(
		/cannot be restored/,
	);
	await expect(controls.execute({ op: "recallQueued", targets: [later, compact] })).rejects.toThrow(/pending steer/);

	const observed: unknown[] = [];
	const unsubscribe = agent.onQueueChange(() => {
		observed.push([
			agent.peekSteeringQueue().slice(),
			agent.peekFollowUpQueue().slice(),
			mode.compactionQueuedMessages.slice(),
		]);
	});
	try {
		await controls.execute({ op: "recallQueued", targets: [start, later, compact] });
		await expect(controls.execute({ op: "recallQueued", targets: [start, later, compact] })).rejects.toThrow(
			/cannot be restored/,
		);
		expect(observed).toEqual([[[], [earlier], []]]);
		expect(controls.snapshot().queueOrder).toEqual([keep]);
	} finally {
		unsubscribe();
	}
});

it("does not cross a masked or omitted draft to recall visible messages", async () => {
	const { session, sessionManager, agent } = harness.create();
	const secret = "QueueBarrierSecret01234567890123456789";
	const controls = createCompanionControls(
		{ session, sessionManager, compactionQueuedMessages: [] } as unknown as InteractiveMode,
		{ terminalOnly: () => false, bridgeToken: secret },
	);
	controlsToDispose.push(controls);
	const prior = userMessage("Before the secret");
	const hidden = userMessage(secret);
	const later = userMessage("After the secret");
	agent.steer(prior);
	agent.followUp(hidden);
	agent.steer(later);
	const state = controls.snapshot();
	const [before, after] = state.queueTargets!.map(target => target!.id);
	expect(state.queueOrder).toEqual([before, null, after]);
	await expect(controls.execute({ op: "recallQueued", targets: [before, after] })).rejects.toThrow(
		/cannot be restored/,
	);
	await controls.execute({ op: "recallQueued", targets: [after] });
	expect(agent.peekSteeringQueue()).toEqual([prior]);
	expect(agent.peekFollowUpQueue()).toEqual([hidden]);

	// A newly admitted or removed row invalidates the old suffix as a whole.
	const lastSteer = userMessage("Still pending");
	agent.steer(lastSteer);
	const pending = controls.snapshot();
	const start = pending.queueTargets![1]!.id;
	const newer = userMessage("New follow-up");
	agent.followUp(newer);
	await expect(controls.execute({ op: "recallQueued", targets: [start] })).rejects.toThrow(/cannot be restored/);
	expect(agent.peekSteeringQueue()).toEqual([prior, lastSteer]);
	const newTarget = controls.snapshot().queueTargets!.at(-1)!.id;
	agent.splicePendingQueue("steering", [lastSteer]);
	await expect(controls.execute({ op: "recallQueued", targets: [start, newTarget] })).rejects.toThrow(
		/cannot be restored/,
	);
	expect(agent.peekFollowUpQueue()).toEqual([hidden, newer]);
	agent.splicePendingQueue("followUp", [newer]);

	for (let i = 0; i < 128; i++) agent.followUp(userMessage(`Follow-up ${i}`));
	const capped = controls.snapshot();
	expect(capped.queueOrder?.at(-1)).toBeNull();
	const apparentlyVisible = capped.queueTargets!.flatMap(target => (target?.text !== undefined ? [target.id] : []));
	await expect(controls.execute({ op: "recallQueued", targets: apparentlyVisible })).rejects.toThrow(
		/cannot be restored/,
	);
	expect(agent.peekSteeringQueue()).toEqual([prior]);
	expect(agent.peekFollowUpQueue()).toHaveLength(129);
});

it("keeps uploaded input in its selected queue and removes only the chosen original attachments", async () => {
	using dir = TempDir.createSync("omp-companion-running-uploads-");
	const { entered, response } = interruptibleResponse();
	const { controls, ctx, session, sessionManager, agent } = submissionFixture({
		settings: { "images.noAutoResize": true },
		mock: { responses: [response] },
	});
	spyOn(sessionManager, "getArtifactsDir").mockReturnValue(dir.path());
	const image: ImageContent = {
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	};
	const notes = { name: "notes.txt", data: "aGVsbG8=" };
	const binary = { name: "../separate.bin", data: "AP8=" };
	ctx.composer.setText("Terminal draft");
	const running = session.prompt("First prompt");
	await entered;
	try {
		expect(controls.snapshot().runningAttachments).toBe(true);
		await expect(controls.execute({ op: "steerAttached", text: "? side question", images: [image] })).rejects.toThrow(
			/not a command/,
		);
		await controls.execute({ op: "steerAttached", text: "", images: [image] });
		await controls.execute({ op: "followUpAttached", text: "Compare", images: [image], files: [notes, binary] });
		const before = controls.snapshot();
		expect(before.steering).toBe(1);
		expect(before.queue).toEqual(["[Attachment]", "Compare"]);
		const [steer, initial] = before.queueTargets!;
		expect(steer).toMatchObject({ text: "", attachments: ["Image #1"] });
		expect(initial).toMatchObject({ text: "Compare", attachments: ["Image #1", "notes.txt", "separate.bin"] });
		expect(JSON.stringify(before)).not.toMatch(/local:\/\/upload-|AP8=|iVBOR/);
		const steered = agent.peekSteeringQueue()[0]!;
		expect(steered).toMatchObject({ role: "user", content: [{ type: "text", text: "" }, image] });

		await controls.execute({ op: "editQueued", target: initial!.id, text: "Use these files" });
		const edited = controls.snapshot().queueTargets![1]!;
		expect(edited.id).not.toBe(initial!.id);
		expect(edited.attachments).toEqual(initial!.attachments);
		await expect(
			controls.execute({
				op: "editQueuedAttached",
				target: initial!.id,
				text: "",
				remove: [2, 0],
			}),
		).rejects.toThrow(/no longer available/);
		await expect(
			controls.execute({
				op: "editQueuedAttached",
				target: edited.id,
				text: "",
				remove: [1, 1],
			}),
		).rejects.toThrow(/attachments.*no longer available/);
		await controls.execute({ op: "editQueuedAttached", target: edited.id, text: "", remove: [2, 0] });
		const retained = controls.snapshot().queueTargets![1]!;
		expect(retained).toMatchObject({ text: "", attachments: ["notes.txt"] });
		expect(retained.id).not.toBe(edited.id);
		await expect(
			controls.execute({
				op: "editQueuedAttached",
				target: retained.id,
				text: "",
				remove: [0],
			}),
		).rejects.toThrow(/keep an attachment/i);

		const queued = agent.peekFollowUpQueue()[0];
		if (queued?.role !== "user") throw new Error("Expected the edited follow-up");
		const content = queued.content;
		if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("Expected file references");
		expect(content).toEqual([
			{ type: "text", text: expect.stringMatching(/^Attached files:\nlocal:\/\/upload-.+\/1-notes\.txt$/u) },
		]);
		const localUrl = content[0].text.split("\n")[1]!;
		const localPath = InternalUrlRouter.instance().locateSync(localUrl, {
			localProtocolOptions: sessionLocalProtocolOptions(sessionManager),
		});
		expect(await Bun.file(localPath!).text()).toBe("hello");
		expect(agent.peekSteeringQueue()).toEqual([steered]);
		const targets = [steer!.id, retained.id];
		expect(controls.snapshot().queueOrder).toEqual(targets);
		expect(await controls.execute({ op: "previewQueued", targets })).toEqual({ images: [image], files: [notes] });
		expect(agent.peekFollowUpQueue()).toEqual([queued]);
		await controls.execute({ op: "recallQueued", targets });
		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekFollowUpQueue()).toEqual([]);
		expect(ctx.composer.text()).toBe("Terminal draft");
	} finally {
		await session.abort({ deliverQueuedMessages: false });
		await running;
	}
});

it.each(["count", "encoded size"] as const)(
	"keeps the steer queued when the combined uploads exceed the recall %s limit",
	async limit => {
		using dir = TempDir.createSync("omp-companion-recall-budget-");
		const { entered, response } = interruptibleResponse();
		const { controls, session, sessionManager } = submissionFixture({ mock: { responses: [response] } });
		spyOn(sessionManager, "getArtifactsDir").mockReturnValue(dir.path());
		const running = session.prompt("First prompt");
		await entered;
		try {
			const small = { name: "test.txt", data: "aGVsbG8=" };
			const steerFiles = limit === "count" ? [small, small, small] : [small];
			const followFiles =
				limit === "count"
					? [small, small]
					: [{ name: "large.txt", data: "aGVs".repeat(COMPANION_ATTACHMENT_BYTES / 4) }];
			await controls.execute({ op: "steerAttached", text: "Steer", files: steerFiles });
			await controls.execute({ op: "followUpAttached", text: "Follow up", files: followFiles });
			const before = controls.snapshot();
			const [steer, followUp] = before.queueTargets!;
			expect(before.queueOrder).toEqual([null, followUp!.id]);
			const targets = [steer!.id, followUp!.id];
			await expect(controls.execute({ op: "previewQueued", targets })).rejects.toThrow(/cannot be restored/);
			await expect(controls.execute({ op: "recallQueued", targets })).rejects.toThrow(/cannot be restored/);

			await expect(controls.execute({ op: "editQueued", target: steer!.id, text: "Edited steer" })).rejects.toThrow(
				/Recall this steer/,
			);
			await expect(
				controls.execute({ op: "editQueuedAttached", target: steer!.id, text: "Edited steer", remove: [0] }),
			).rejects.toThrow(/Recall this steer/);
			expect(controls.snapshot().queueTargets).toEqual(before.queueTargets);
			await controls.execute({ op: "editQueued", target: followUp!.id, text: "Edited follow-up" });
			const after = controls.snapshot();
			expect(after.queue).toEqual(["Steer", "Edited follow-up"]);
			expect(after.queueTargets![0]).toEqual(steer);
			expect(after.queueTargets![1]!.attachments).toEqual(followFiles.map(file => file.name));
		} finally {
			await session.abort({ deliverQueuedMessages: false });
			await running;
		}
	},
);

it("changes only the chosen duplicate and never removes the other message's attachments or hidden context", async () => {
	const { session, sessionManager, agent } = harness.create();
	const token = "QueueFixtureToken01234567890123456789";
	const controls = createCompanionControls(
		{ session, sessionManager, compactionQueuedMessages: [] } as unknown as InteractiveMode,
		{ terminalOnly: () => false, bridgeToken: token },
	);
	controlsToDispose.push(controls);
	const image: ImageContent = { type: "image", mimeType: "image/png", data: "cXVldWVk" };
	const source: AgentMessage = {
		role: "custom",
		customType: "image-attachment",
		display: false,
		attribution: "user",
		content: "attachment metadata",
		timestamp: 1,
	};
	const first = userMessage("Duplicate");
	const second: AgentMessage = {
		role: "user",
		content: [{ type: "text", text: "Duplicate" }, image],
		timestamp: 1,
	};
	const internal: AgentMessage = { role: "user", content: "Internal", synthetic: true, timestamp: 1 };
	const hidden: AgentMessage = { ...source, customType: "unrelated-notice" };
	const masked = userMessage(`Do not reveal ${token}`);
	const long = userMessage("é".repeat(33_000));
	const otherQueue = userMessage("Leave the steer alone");
	agent.steer(otherQueue);
	for (const message of [first, hidden, source, second, internal, masked, long]) agent.followUp(message);

	const before = controls.snapshot();
	const targets = before.queueTargets!;
	expect(before.queue.slice(1, 3)).toEqual(["Duplicate", "Duplicate"]);
	expect(targets[1]?.id).not.toBe(targets[2]?.id);
	expect(targets[3]).toBeNull();
	expect(targets[4]?.text).toBeUndefined();
	expect(targets[5]?.text).toBeUndefined();
	expect(JSON.stringify(before)).not.toContain(token);
	expect(controls.snapshot().queueTargets).toEqual(targets);
	const target = targets[2]!.id;
	await expect(controls.execute({ op: "editQueued", target, text: "/template" })).rejects.toThrow();
	await controls.execute({ op: "editQueued", target, text: "Revised" });
	await expect(controls.execute({ op: "cancelQueued", target })).rejects.toThrow("no longer available");

	const revised = controls.snapshot();
	expect(revised.queue.slice(0, 3)).toEqual(["Leave the steer alone", "Duplicate", "Revised"]);
	expect(revised.queueTargets?.[1]?.id).toBe(targets[1]!.id);
	const edited = revised.queueTargets![2]!;
	expect(edited.id).not.toBe(target);
	expect(agent.peekFollowUpQueue().slice(0, 4)).toEqual([
		first,
		hidden,
		source,
		{ ...second, content: [{ type: "text", text: "Revised" }, image] },
	]);
	await controls.execute({ op: "cancelQueued", target: edited.id });
	expect(agent.peekFollowUpQueue()).toEqual([first, hidden, internal, masked, long]);
	expect(agent.peekSteeringQueue()).toEqual([otherQueue]);
});

it("keeps compaction-held queue slots and media, and refuses a target already taken by the flush", async () => {
	const { controls, mode } = fixture();
	const media: ImageContent = { type: "image", mimeType: "image/png", data: "cXVldWVk" };
	const first: CompactionQueuedMessage = { mode: "steer", text: "Duplicate" };
	const attachment: CompactionQueuedMessage = { mode: "followUp", text: "", images: [media] };
	const last: CompactionQueuedMessage = { mode: "followUp", text: "Duplicate" };
	mode.compactionQueuedMessages = [first, attachment, last];
	const before = controls.snapshot();
	expect(before.queueTargets?.[1]?.text).toBe("");
	const target = before.queueTargets![1]!.id;
	await controls.execute({ op: "editQueued", target, text: "Use the attachment" });
	expect(mode.compactionQueuedMessages).toEqual([first, { ...attachment, text: "Use the attachment" }, last]);
	await controls.execute({ op: "cancelQueued", target: before.queueTargets![2]!.id });
	expect(mode.compactionQueuedMessages).toEqual([first, { ...attachment, text: "Use the attachment" }]);
	const edited = controls.snapshot().queueTargets![1]!;
	await controls.execute({ op: "editQueuedAttached", target: edited.id, text: "Without the image", remove: [0] });
	expect(mode.compactionQueuedMessages).toEqual([first, { mode: "followUp", text: "Without the image" }]);
	const handoff = controls.snapshot().queueTargets![0]!.id;
	mode.compactionQueuedMessages = [{ ...first }];
	await expect(controls.execute({ op: "cancelQueued", target: handoff })).rejects.toThrow("no longer available");
	expect(mode.compactionQueuedMessages).toEqual([first]);
});

it("advertises the follow-up that recall will actually restore", async () => {
	initTheme();
	const { controls, mode } = fixture();
	const composer = new Composer({ text: "" });
	const queue = ["first", "second"];
	const session = Object.assign(mode.session, {
		agent: { peekSteeringQueue: () => [], peekFollowUpQueue: () => queue.map(userMessage) },
		popLastQueuedMessage: () => ({ text: queue.pop(), queue: "followUp" }),
		getCompanionQueue: () => ({ steering: [], followUp: queueRows(queue), liveSteered: 0 }),
	});
	const input = new InputController(
		Object.assign(mode, {
			viewSession: session,
			composer,
			locallySubmittedUserSignatures: new Set<string>(),
			updatePendingMessagesDisplay: () => {},
			showStatus: () => {},
		}) as unknown as InteractiveModeContext,
	);
	Object.assign(mode, { handleDequeue: () => input.handleDequeue() });
	const snapshot = controls.snapshot();
	expect(snapshot.queue[snapshot.recall!]).toBe("second");
	await controls.execute({ op: "recall" });
	expect(composer.expandedText()).toContain("second");
	expect(controls.snapshot().queue).toEqual(["first"]);
});

it("recalls one item into the terminal while keeping the draft and both images", async () => {
	initTheme();
	const { controls, mode } = fixture();
	const draftImage: ImageContent = { type: "image", mimeType: "image/png", data: "ZHJhZnQ=" };
	const queuedImage: ImageContent = { type: "image", mimeType: "image/png", data: "cXVldWVk" };
	const composer = new Composer({ text: "[Image #1, 100x100] local draft" });
	composer.pendingImages.push(draftImage);
	composer.pendingImageLinks.push(undefined);
	const queue = [
		{ text: "keep queued", queue: "steering" as const },
		{ text: "[Image #1, 800x600] recalled", images: [queuedImage], queue: "steering" as const },
	];
	const session = Object.assign(mode.session, {
		agent: { peekSteeringQueue: () => queue.map(item => userMessage(item.text)), peekFollowUpQueue: () => [] },
		popLastQueuedMessage: () => queue.pop(),
		getCompanionQueue: () => ({ steering: queueRows(queue.map(item => item.text)), followUp: [], liveSteered: 0 }),
	});
	const input = new InputController(
		Object.assign(mode, {
			viewSession: session,
			composer,
			locallySubmittedUserSignatures: new Set<string>(),
			updatePendingMessagesDisplay: () => {},
			showStatus: () => {},
		}) as unknown as InteractiveModeContext,
	);
	Object.assign(mode, { handleDequeue: () => input.handleDequeue() });

	await controls.execute({ op: "recall" });
	expect(controls.snapshot().queue).toEqual(["keep queued"]);
	expect(composer.expandedText()).toBe('<IMG id="2" size="800x600"/> recalled\n\n[Image #1, 100x100] local draft');
	expect(composer.pendingImages).toEqual([draftImage, queuedImage]);
});
