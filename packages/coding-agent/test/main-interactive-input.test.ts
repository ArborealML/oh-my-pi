import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { readPipedInput, submitApprovedCompanionStart, submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverTitleSystemPromptFile } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const cleanupDirs: string[] = [];

afterEach(async () => {
	await Promise.all(cleanupDirs.splice(0).map(dir => removeWithRetries(dir)));
	vi.restoreAllMocks();
});

/** A temp dir holding `.omp/<file>` with `content`. */
async function projectWith(file: string, content: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-main-input-"));
	cleanupDirs.push(dir);
	await fs.mkdir(path.join(dir, ".omp"));
	await fs.writeFile(path.join(dir, ".omp", file), content);
	return dir;
}

it("discoverTitleSystemPromptFile finds TITLE_SYSTEM.md in the project omp config directory", async () => {
	const dir = await projectWith("TITLE_SYSTEM.md", "custom title prompt");
	expect(discoverTitleSystemPromptFile(dir)).toBe(path.join(dir, ".omp", "TITLE_SYSTEM.md"));
});

it("readPipedInput reads redirected stdin when Bun reports isTTY as undefined", async () => {
	const originalIsTTY = process.stdin.isTTY;
	const readText = vi.spyOn(Bun.stdin, "text").mockResolvedValue("piped prompt\n");
	Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
	try {
		expect(await readPipedInput()).toBe("piped prompt\n");
		expect(readText).toHaveBeenCalledTimes(1);
	} finally {
		Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
	}
});

describe("approved Companion startup", () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const selection = {
		model: `${model.provider}/${model.id}`,
		effort: "high",
		refuse(message: string): never {
			throw new Error(message);
		},
	};
	const modelRegistry = { find: () => model, hasConfiguredAuth: () => true };
	const noSelection = {
		model: undefined,
		modelRegistry: { find: () => undefined, hasConfiguredAuth: () => false },
		configuredThinkingLevel: () => undefined,
	};

	it("enables first-turn proposals and upgrades after the user message is saved, before the turn ends", async () => {
		const sessionManager = SessionManager.inMemory();
		const accepted = Promise.withResolvers<void>();
		const dispatched = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		const available = Promise.withResolvers<void>();
		const turn = Promise.withResolvers<boolean>();
		const admit = vi.fn();
		const settleStartup = vi.fn(available.resolve);
		vi.spyOn(sessionManager, "flush").mockImplementation(() => written.promise);
		const prompt = vi.fn(async (text: string, options?: PromptOptions) => {
			options?.onPromptDispatched?.();
			sessionManager.appendMessage({
				role: "user",
				content: text,
				timestamp: options?.submittedAt ?? 0,
				attribution: options?.attribution,
			});
			dispatched.resolve();
			return turn.promise;
		});
		const outcome = submitApprovedCompanionStart(
			{ model, modelRegistry, configuredThinkingLevel: () => "high", sessionManager, prompt },
			{
				prompt: "First-turn-only message",
				selection,
				waitForAcceptance: () => accepted.promise,
				dispatched() {},
				admit,
			},
			() => {},
			settleStartup,
		);
		try {
			await Promise.resolve();
			expect(prompt).not.toHaveBeenCalled();
			accepted.resolve();
			await dispatched.promise;
			expect(admit).not.toHaveBeenCalled();
			expect(settleStartup).not.toHaveBeenCalled();
			written.resolve();
			await available.promise;
			expect(admit).toHaveBeenCalledTimes(1);
			expect(settleStartup).toHaveBeenCalledTimes(1);
			expect(sessionManager.buildSessionContext().messages).toMatchObject([
				{ role: "user", content: "First-turn-only message" },
			]);
		} finally {
			accepted.resolve();
			written.resolve();
			turn.resolve(true);
			await outcome;
			await sessionManager.close();
		}
	});

	it("refuses a cost-cap result that fulfills without dispatching", async () => {
		const sessionManager = SessionManager.inMemory();
		const dispatched = vi.fn();
		const admit = vi.fn();
		const settleStartup = vi.fn();
		try {
			await expect(
				submitApprovedCompanionStart(
					{
						...noSelection,
						sessionManager,
						prompt: async (_text, options) => {
							options?.onPromptAdmitted?.();
							return true;
						},
					},
					{ prompt: "Must not appear as launched", async waitForAcceptance() {}, dispatched, admit },
					() => {},
					settleStartup,
				),
			).rejects.toThrow(/did not start the approved prompt/);
			expect(dispatched).not.toHaveBeenCalled();
			expect(admit).not.toHaveBeenCalled();
			expect(settleStartup).not.toHaveBeenCalled();
		} finally {
			await sessionManager.close();
		}
	});

	it.each(["model", "effort"] as const)("refuses dispatch if preparation changes the approved %s", async changed => {
		const sessionManager = SessionManager.inMemory();
		const replacement = getBundledModel("anthropic", "claude-opus-4-5")!;
		let active = model;
		let effort: "high" | "low" = "high";
		const dispatched = vi.fn();
		const admit = vi.fn();
		try {
			await expect(
				submitApprovedCompanionStart(
					{
						sessionManager,
						get model() {
							return active;
						},
						modelRegistry,
						configuredThinkingLevel: () => effort,
						async prompt(_text, options) {
							if (changed === "model") active = replacement;
							else effort = "low";
							options?.verifyPromptAdmission?.();
							options?.onPromptDispatched?.();
							return true;
						},
					},
					{
						prompt: "Do not send to a substitute",
						selection,
						async waitForAcceptance() {},
						dispatched,
						admit,
					},
					() => {},
					() => {},
				),
			).rejects.toThrow(`approved ${changed} is unavailable`);
			expect(dispatched).not.toHaveBeenCalled();
			expect(admit).not.toHaveBeenCalled();
		} finally {
			await sessionManager.close();
		}
	});
});

function createMode(options: { pendingStart?: boolean; skillCommands?: Map<string, Skill>; loopPrompt?: string } = {}) {
	return {
		markPendingSubmissionStarted: vi.fn(() => options.pendingStart ?? true),
		finishPendingSubmission: vi.fn(),
		showError: vi.fn(),
		checkShutdownRequested: vi.fn(async () => {}),
		skillCommands: options.skillCommands ?? new Map<string, Skill>(),
		optimisticSkillMessagePending: false,
		renderOptimisticSkillMessage: vi.fn(),
		clearOptimisticSkillMessage: vi.fn(),
		restoreDroppedPrompt: vi.fn(),
		loopPrompt: options.loopPrompt,
		pauseLoop: vi.fn(),
	};
}

function createSession(prompt: () => Promise<boolean> = async () => true, isStreaming = false) {
	return {
		buildUserSkillPrompt: buildSkillPromptMessage,
		prompt: vi.fn(prompt),
		promptCustomMessage: vi.fn(async () => true),
		resume: vi.fn(async () => {}),
		isStreaming,
	};
}

/** Submit `input` and return the mode and session it ran against. */
async function submit(input: Partial<SubmittedUserInput>, mode = createMode(), session = createSession()) {
	const submitted: SubmittedUserInput = {
		text: "hello",
		images: undefined,
		cancelled: false,
		started: false,
		...input,
	};
	await submitInteractiveInput(mode, session, submitted);
	return { mode, session, input: submitted };
}

describe("submitInteractiveInput", () => {
	it("does not turn a companion send into queued input when a run starts before dispatch", async () => {
		const { session, mode } = await submit(
			{ source: "companion" },
			createMode(),
			createSession(async () => {
				throw new Error("busy");
			}, true),
		);
		expect(session.prompt).toHaveBeenCalledWith("hello", { notifyOnDrop: false, throwOnDrop: true });
		expect(mode.showError).toHaveBeenCalledWith("busy");
		expect(mode.restoreDroppedPrompt).not.toHaveBeenCalled();
	});
	it("routes already-started continue shortcuts to session.resume instead of a prompt", async () => {
		const { mode, session, input } = await submit(
			{ text: ".", started: true, resume: true },
			createMode({ pendingStart: false }),
		);
		expect(mode.markPendingSubmissionStarted).not.toHaveBeenCalled();
		expect(session.resume).toHaveBeenCalledTimes(1);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it("skips prompting when optimistic submission was cancelled before start", async () => {
		const { mode, session, input } = await submit({}, createMode({ pendingStart: false }));
		expect(mode.markPendingSubmissionStarted).toHaveBeenCalledWith(input);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
	});

	it("routes hidden custom submissions through promptCustomMessage with followUp queueing", async () => {
		const { mode, session, input } = await submit({ text: "continue goal", customType: "goal-continuation" });
		expect(session.prompt).not.toHaveBeenCalled();
		// Even when idle, followUp is passed so a background turn that starts in the
		// read-vs-dispatch gap queues the message instead of throwing AgentBusyError.
		expect(session.promptCustomMessage).toHaveBeenCalledWith(
			{ customType: "goal-continuation", content: "continue goal", display: false, attribution: "agent" },
			{ streamingBehavior: "followUp" },
		);
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "idle submission defaults to followUp", streaming: false, behavior: undefined, expected: "followUp" },
		{ name: "steer intent (normal Enter) is honored", streaming: true, behavior: "steer", expected: "steer" },
	] as const)("$name", async ({ streaming, behavior, expected }) => {
		const { mode, session } = await submit(
			{ text: "go", streamingBehavior: behavior },
			createMode(),
			createSession(undefined, streaming),
		);
		expect(session.prompt).toHaveBeenCalledWith("go", { images: undefined, streamingBehavior: expected });
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "parks the loop when dispatch consumes the armed body locally",
			text: "/body",
			forwarded: false,
			parks: true,
		},
		{ name: "keeps the loop armed when dispatch starts a turn", text: "/body", forwarded: true, parks: false },
		{ name: "ignores local consumption of another body", text: "/other", forwarded: false, parks: false },
	])("$name", async ({ text, forwarded, parks }) => {
		const { mode } = await submit(
			{ text },
			createMode({ loopPrompt: "/body" }),
			createSession(async () => forwarded),
		);
		expect(mode.pauseLoop).toHaveBeenCalledTimes(parks ? 1 : 0);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it("parks the loop and shows the error when dispatch rejects the armed body", async () => {
		const { mode, input } = await submit(
			{ text: "failing body" },
			createMode({ loopPrompt: "failing body" }),
			createSession(async () => {
				throw new Error("attachment too large");
			}),
		);
		expect(mode.pauseLoop).toHaveBeenCalledTimes(1);
		expect(mode.showError).toHaveBeenCalledWith("attachment too large");
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
	});

	it("routes a resubmitted /skill: prompt through promptCustomMessage instead of raw text (regression for #8137-style loop resubmit)", async () => {
		const skillDir = await projectWith("recap.md", "---\nname: recap\n---\nSummarize recent changes.\n");
		const filePath = path.join(skillDir, ".omp", "recap.md");
		const skill: Skill = { name: "recap", description: "", filePath, baseDir: skillDir, source: "test" };
		const { mode, session } = await submit(
			{ text: "/skill:recap what changed" },
			createMode({ skillCommands: new Map([["skill:recap", skill]]) }),
		);
		expect(session.prompt).not.toHaveBeenCalled();
		const skillMessage = { customType: SKILL_PROMPT_MESSAGE_TYPE, attribution: "user" };
		expect(session.promptCustomMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				...skillMessage,
				display: true,
				details: expect.objectContaining({ name: "recap", args: "what changed" }),
			}),
			expect.objectContaining({ streamingBehavior: "followUp" }),
		);
		// The row paints before the awaited dispatch, so a slow preflight does not
		// leave a loop iteration invisible (issue #8895).
		expect(mode.renderOptimisticSkillMessage).toHaveBeenCalledWith(
			expect.objectContaining({ role: "custom", ...skillMessage }),
			expect.anything(),
		);
		expect(mode.showError).not.toHaveBeenCalled();
	});
});
