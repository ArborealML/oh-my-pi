import { afterEach, expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import { CompanionAnswerRejected, type CompanionDialog } from "../src/modes/companion-bridge";
import {
	bindProposals,
	type ProposalCatalog,
	type ProposalHost,
	requestSessionProposal,
} from "../src/modes/companion-proposals";
import { BUILTIN_TOOLS, createTools, ProposeSessionTool } from "../src/tools";
import { toolSession } from "./helpers/tcodingagen12";

const WORKSPACE = "/workspace/project";
const STARTING_PROMPT = "Investigate the failing tests.\nDo not edit files.";
const bindings: Array<() => void> = [];

afterEach(() => {
	for (const unbind of bindings.splice(0)) unbind();
});

function bind(id: string, host: ProposalHost): () => void {
	const unbind = bindProposals(id, host);
	bindings.push(unbind);
	return unbind;
}

function companion(id: string, catalog: ProposalCatalog = { models: [] }) {
	let current: CompanionDialog | undefined;
	let presentations = 0;
	const unbind = bind(id, {
		available: () => true,
		catalog: () => catalog,
		present(dialog) {
			presentations++;
			current = dialog;
			const release = () => {
				current = undefined;
			};
			return Object.assign(release, {
				update(next?: CompanionDialog) {
					current = next;
				},
			});
		},
	});
	return {
		unbind,
		get dialog(): CompanionDialog {
			if (!current) throw new Error("No Companion decision is open");
			return current;
		},
		get open(): boolean {
			return current !== undefined;
		},
		get presentations(): number {
			return presentations;
		},
	};
}

it("offers proposals as a native tool only in the top-level interactive session", async () => {
	const create = BUILTIN_TOOLS.propose_session;
	const interactive = { hasUI: true, tuiTranscript: true };
	const tools = await createTools(
		toolSession({ ...interactive, settings: Settings.isolated({ "tools.commands": true }) }),
	);
	expect(tools.map(tool => tool.name)).toContain("propose_session");
	expect(await create(toolSession({ hasUI: true }))).toBeNull();
	expect(await create(toolSession({ ...interactive, taskDepth: 1 }))).toBeNull();
	expect(await create(toolSession({ ...interactive, advisor: true }))).toBeNull();
});

it("rejects invalid approval and waits for the hub receipt after valid human approval", async () => {
	const client = companion("approval");
	const pending = requestSessionProposal("approval", WORKSPACE, STARTING_PROMPT);
	const review = client.dialog;
	expect(review.title).toContain(WORKSPACE);
	expect(review).toMatchObject({ launch: true, humanWait: true, input: { value: STARTING_PROMPT, multiline: true } });
	const approve = review.options.length - 1;
	review.onLaunch?.("unsolicited");
	expect(() => review.answer(approve, " \n ")).toThrow(CompanionAnswerRejected);
	review.answer(approve, "Review one failing test.\nDo not edit files.");
	await expect(requestSessionProposal("approval", WORKSPACE, STARTING_PROMPT)).resolves.toEqual({ status: "busy" });
	expect(() => review.answer(approve, STARTING_PROMPT)).toThrow(CompanionAnswerRejected);
	review.onLaunch?.("new-session");
	await expect(pending).resolves.toEqual({ status: "started", session: "new-session" });
	expect(client.open).toBe(false);
});

it("binds effort-only proposals to the current model and rejects settings that cannot be offered", async () => {
	const id = "settings";
	const client = companion(id, {
		current: "test/current",
		models: [
			{ id: "test/current", window: 128_000, levels: ["off", "low"] },
			{ id: "test/other", window: 16_000, levels: ["off", "high"] },
		],
	});
	const tool = new ProposeSessionTool(toolSession({ cwd: WORKSPACE, getSessionId: () => id }));

	const traversal = await tool.execute("path", { prompt: STARTING_PROMPT, path: "packages/../outside" });
	expect(traversal.details).toMatchObject({ status: "invalid", reason: expect.stringMatching(/subfolder path/) });
	const unsupported = await tool.execute("effort", { prompt: STARTING_PROMPT, model: "test/other", effort: "low" });
	expect(unsupported.details).toMatchObject({ status: "invalid", reason: expect.stringMatching(/off, high/) });
	const alias = await tool.execute("model", { prompt: STARTING_PROMPT, model: "other" });
	expect(alias.details).toMatchObject({ status: "invalid", reason: expect.stringMatching(/exact provider\/id/) });
	expect(client.open).toBe(false);

	const pending = tool.execute("review", { prompt: STARTING_PROMPT, path: "   ", effort: "low" });
	expect(client.dialog.proposal?.settings).toEqual({ model: "test/current", effort: "low", path: undefined });
	client.dialog.answer(0);
	await expect(pending).resolves.toMatchObject({ details: { status: "rejected" } });
});

it("asks for revision notes within the same wait and returns them with a new approval requirement", async () => {
	const client = companion("revision");
	const tool = new ProposeSessionTool(toolSession({ cwd: WORKSPACE, getSessionId: () => "revision" }));
	const pending = tool.execute("revise", { prompt: STARTING_PROMPT });
	const review = client.dialog;
	review.answer(1);
	const followup = client.dialog;
	expect(client.presentations).toBe(1);
	expect(followup.launch).toBeUndefined();
	expect(followup.humanWait).toBe(true);
	expect(followup.input?.multiline).toBe(true);
	expect(() => review.answer(review.options.length - 1, STARTING_PROMPT)).toThrow(CompanionAnswerRejected);
	expect(() => followup.answer(1, " ")).toThrow(CompanionAnswerRejected);
	const notes = "Only review the login tests.\nDo not run the full suite.";
	followup.answer(1, notes);
	const result = await pending;
	expect(result.details).toEqual({ status: "revise", feedback: notes });
	const instruction = result.content[0];
	if (instruction?.type !== "text") throw new Error("The tool did not return revision instructions");
	expect(instruction.text).toContain(notes);
	expect(instruction.text).toMatch(/call `propose_session` again/);
	expect(client.open).toBe(false);
});

it("keeps other sessions isolated and cancels a replaced host without unbinding its replacement", async () => {
	const old = companion("replacement");
	const pending = requestSessionProposal("replacement", WORKSPACE, STARTING_PROMPT);
	const stale = old.dialog;
	await expect(requestSessionProposal("unbound", WORKSPACE, STARTING_PROMPT)).resolves.toEqual({
		status: "unavailable",
	});
	expect(old.open).toBe(true);
	const replacement = companion("replacement");
	old.unbind();
	await expect(pending).resolves.toEqual({ status: "canceled" });
	expect(old.open).toBe(false);
	expect(() => stale.answer(stale.options.length - 1, STARTING_PROMPT)).toThrow(CompanionAnswerRejected);
	const next = requestSessionProposal("replacement", WORKSPACE, STARTING_PROMPT);
	replacement.dialog.answer(0);
	await expect(next).resolves.toEqual({ status: "rejected" });
	expect(replacement.open).toBe(false);
});

it("cancels an unanswered review but reports uncertainty when aborted after approval", async () => {
	const client = companion("abort");
	const before = new AbortController();
	const unanswered = requestSessionProposal("abort", WORKSPACE, STARTING_PROMPT, {}, before.signal);
	const stale = client.dialog;
	before.abort();
	await expect(unanswered).resolves.toEqual({ status: "canceled" });
	expect(client.open).toBe(false);
	const after = new AbortController();
	const approved = requestSessionProposal("abort", WORKSPACE, STARTING_PROMPT, {}, after.signal);
	const review = client.dialog;
	expect(() => stale.answer(stale.options.length - 1, STARTING_PROMPT)).toThrow(CompanionAnswerRejected);
	review.answer(review.options.length - 1, STARTING_PROMPT);
	after.abort();
	await expect(approved).resolves.toEqual({ status: "uncertain" });
	expect(client.open).toBe(false);
});

it("distinguishes a hub refusal from a lost launch receipt", async () => {
	const client = companion("receipt");
	const failed = requestSessionProposal("receipt", WORKSPACE, STARTING_PROMPT);
	const refused = client.dialog;
	refused.answer(refused.options.length - 1, STARTING_PROMPT);
	refused.onLaunch?.(undefined, "The workspace no longer exists.");
	await expect(failed).resolves.toEqual({ status: "failed", reason: "The workspace no longer exists." });
	const uncertain = requestSessionProposal("receipt", WORKSPACE, STARTING_PROMPT);
	const lost = client.dialog;
	lost.answer(lost.options.length - 1, STARTING_PROMPT);
	lost.onLaunch?.();
	await expect(uncertain).resolves.toEqual({ status: "uncertain" });
});

it("fails without a review when Companion is disconnected or cannot show the prompt", async () => {
	let connected = false;
	bind("disconnected", {
		available: () => connected,
		present() {
			throw new Error("The prompt cannot be shared.");
		},
	});
	await expect(requestSessionProposal("disconnected", WORKSPACE, STARTING_PROMPT)).resolves.toEqual({
		status: "unavailable",
	});
	connected = true;
	const unavailable = { status: "unavailable", reason: "The prompt cannot be shared." } as const;
	await expect(requestSessionProposal("disconnected", WORKSPACE, STARTING_PROMPT)).resolves.toEqual(unavailable);
	// A presentation failure must release the concurrent proposal guard.
	await expect(requestSessionProposal("disconnected", WORKSPACE, STARTING_PROMPT)).resolves.toEqual(unavailable);
});
