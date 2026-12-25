import { expect, it } from "bun:test";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { companionTurnPage, createCompanionTurns, requireCompanionTurn } from "../src/modes/companion-turns";
import { SessionManager } from "../src/session/session-manager";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const harness = useSessionHarness();
const image: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};
const pass = (text: string) => text;
const noop = () => {};

it("pages newest-first over public branch messages, without offering truncated or redacted prompts for editing", () => {
	const manager = SessionManager.inMemory();
	const expected = Array.from({ length: 42 }, (_, n) => manager.appendMessage(userMessage(`Example ${n}`)));
	const outside = manager.appendMessage(userMessage("Other branch"));
	manager.branch(expected.at(-1)!);
	manager.appendMessage({ role: "developer", content: "Developer instruction", timestamp: 1 });
	manager.appendCustomMessageEntry("hidden-note", "Hidden instruction", false);
	manager.appendMessage({ ...userMessage("Voice input"), duringLiveCall: true });
	manager.appendMessage({ ...userMessage("Agent wake"), attribution: "agent" });
	const clipped = manager.appendMessage(userMessage("界".repeat(4000)));
	const secret = manager.appendMessage(userMessage("A private phrase and $$FIXTURE_REDACTED$$"));
	const answer = manager.appendMessage(
		assistantMessage([
			{ type: "thinking", thinking: "Private reasoning", summary: true },
			{ type: "text", text: "Visible answer" },
		]),
	);
	const mask = (text: string) => text.replaceAll("private phrase", "[redacted]");
	const branch = manager.getBranchView();
	const newest = companionTurnPage(branch, undefined, mask);
	const older = companionTurnPage(branch, newest.before, mask);
	const items = [...newest.items, ...older.items];
	expect(items.map(turn => turn.id)).toEqual([answer, secret, clipped, ...expected.reverse()]);
	expect(older.before).toBeUndefined();
	expect(items[0]).toMatchObject({ role: "assistant", text: "Visible answer", editable: false });
	expect(items[1]).toMatchObject({ text: "A [redacted] and [redacted]", editable: false });
	expect(items[2]!.text).toEndWith("…");
	expect(() => requireCompanionTurn(branch, { op: "editTurn", target: clipped, text: "Changed" }, mask)).toThrow();
	expect(() => requireCompanionTurn(branch, { op: "editTurn", target: secret, text: "Changed" }, mask)).toThrow();
	expect(() => requireCompanionTurn(branch, { op: "rewind", target: outside }, mask)).toThrow();
});

it("edits before the original prompt, keeps its image and the terminal draft, and leaves the original branch reachable", async () => {
	const { session, sessionManager } = harness.create({ mock: { handler: { content: ["Reply"] } } });
	const initial = sessionManager.appendMessage(assistantMessage("Before"));
	const original = sessionManager.appendMessage({
		...userMessage("Original question"),
		content: [{ type: "text", text: "Original question" }, image],
	});
	const originalAnswer = sessionManager.appendMessage(assistantMessage("Old answer"));
	const ctx = createInteractiveModeContext({
		session,
		sessionManager,
		editorAreaDialogOpen: () => false,
		hasPendingSubmission: () => false,
		eventController: { resetTranscriptAnchors: noop },
	});
	ctx.composer.setDraft("Local draft");
	const turns = createCompanionTurns(ctx, {
		dispatching: () => false,
		refreshIdentity: noop,
		validate: noop,
		async submit(text, id, images, verify) {
			verify();
			expect(sessionManager.getSessionId()).toBe(id);
			await session.prompt(text, { images, richText: [text] });
		},
	});
	const edit = { op: "editTurn", target: original, text: "Replacement question" } as const;
	await turns.execute(edit, requireCompanionTurn(turns.entries(), edit, pass), noop);
	const replacement = companionTurnPage(turns.entries(), undefined, pass).items;
	expect(replacement.find(turn => turn.role === "user")).toMatchObject({ text: "Replacement question", images: 1 });
	expect(replacement.map(turn => turn.id)).not.toContain(original);
	expect(replacement.map(turn => turn.id)).toContain(initial);
	expect(sessionManager.getBranch(originalAnswer).map(entry => entry.id)).toContain(original);
	expect(ctx.composer.text()).toBe("Local draft");
});

it("does not replay a pending edit when the terminal moves during transcript refresh", async () => {
	const { session, sessionManager, mock } = harness.create();
	const original = sessionManager.appendMessage(userMessage("Original"));
	const otherBranch = sessionManager.appendMessage(assistantMessage("Old answer"));
	const ctx = createInteractiveModeContext({
		session,
		sessionManager,
		editorAreaDialogOpen: () => false,
		hasPendingSubmission: () => false,
		eventController: { resetTranscriptAnchors: noop },
		renderInitialMessages: async () => {
			sessionManager.branch(otherBranch);
		},
	});
	const turns = createCompanionTurns(ctx, {
		dispatching: () => false,
		refreshIdentity: noop,
		validate: noop,
		async submit(text) {
			await session.prompt(text);
		},
	});
	const edit = { op: "editTurn", target: original, text: "Replacement" } as const;
	await expect(turns.execute(edit, requireCompanionTurn(turns.entries(), edit, pass), noop)).rejects.toThrow(
		/changed/i,
	);
	expect(sessionManager.getLeafId()).toBe(otherBranch);
	expect(mock.calls).toEqual([]);
});

it("rewinds a user without submitting and forks through an assistant into a new saved session", async () => {
	const sessionManager = SessionManager.create(harness.cwd, path.join(harness.cwd, "turn-fork"));
	const { session, mock } = harness.create({ sessionManager, mock: { handler: { content: ["Answer"] } } });
	await session.prompt("First prompt");
	await session.prompt("Second prompt");
	const id = sessionManager.getSessionId();
	const file = sessionManager.getSessionFile();
	const ctx = createInteractiveModeContext({
		session,
		sessionManager,
		editorAreaDialogOpen: () => false,
		hasPendingSubmission: () => false,
		eventController: { resetTranscriptAnchors: noop },
		resetObserverRegistry: noop,
	});
	const turns = createCompanionTurns(ctx, {
		dispatching: () => false,
		refreshIdentity: noop,
		validate: noop,
		async submit(text) {
			await session.prompt(text);
		},
	});
	const [, second, answer] = companionTurnPage(turns.entries(), undefined, pass).items;
	const rewind = { op: "rewind", target: second!.id } as const;
	await turns.execute(rewind, requireCompanionTurn(turns.entries(), rewind, pass), noop);
	expect(sessionManager.getSessionId()).toBe(id);
	expect(companionTurnPage(turns.entries(), undefined, pass).items.map(turn => turn.text)).toEqual([
		"Answer",
		"First prompt",
	]);
	const fork = { op: "forkTurn", target: answer!.id } as const;
	const newId = await turns.execute(fork, requireCompanionTurn(turns.entries(), fork, pass), noop);
	expect(newId).not.toBe(id);
	expect(sessionManager.getSessionId()).toBe(newId!);
	expect(sessionManager.getHeader()?.parentSession).toBe(file!);
	expect(companionTurnPage(turns.entries(), undefined, pass).items.map(turn => turn.text)).toEqual([
		"Answer",
		"First prompt",
	]);
	expect(mock.calls).toHaveLength(2);
});
