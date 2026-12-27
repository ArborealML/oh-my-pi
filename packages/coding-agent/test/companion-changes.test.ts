import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createDraft } from "@oh-my-pi/pi-coding-agent/commit/selective/draft";
import { type ChangeExecution, ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { companionChanges } from "../src/modes/companion-changes";
import { recordEvalChange } from "../src/eval/touch-log";
import { CHANGE_BLOBS_DIR, CHANGE_JOURNAL_FILE } from "../src/session/artifacts-dir-entries";
import { SessionManager } from "../src/session/session-manager";
import { assistantMessage, userMessage } from "./helpers/agent-session-8";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { cleanupTempDirs, commitFiles, initRepo, tempDir } from "./helpers/tcodingagen38";
import { fileToolSession } from "./helpers/Ucodingagen26";

afterEach(cleanupTempDirs);

const pass = (text: string) => text;

async function workspace() {
	const root = await tempDir();
	const dir = await tempDir();
	const journal = new ChangeJournal(dir);
	const agent = "Worker";
	const execution: ChangeExecution = { session: "session-a", host: "local", cwd: root, kind: "sub" };
	const session = fileToolSession(root, {
		settings: Settings.isolated({ "edit.enforceSeenLines": false }),
		bindFileChanges: () => async intent => ({
			confirm: await journal.beginChange({ ...intent, agent, execution }),
			recordForCommit: (before, after) => {
				const observed = { ...intent, agent, execution: { ...execution, shareable: false } };
				if (before === undefined || after === undefined) journal.recordUnstored(observed);
				else journal.recordChange({ ...observed, before, after });
			},
		}),
	});
	return { root, dir, journal, agent, execution, session };
}

it("keeps an interrupted write unknown, then replaces that intent with the exact confirmed observation", async () => {
	const { root, dir, journal, agent, execution } = await workspace();
	const manager = SessionManager.inMemory();
	const branch = manager.appendMessage(userMessage("Update the file"));
	const call = "call_edit_a";
	const message = assistantMessage([{ type: "toolCall", id: call, name: "edit", arguments: {} }]);
	const turn = manager.appendMessage(message);
	const filename = path.join(root, "a.txt");
	await fs.appendFile(path.join(dir, CHANGE_JOURNAL_FILE), '{"type":"edit-intent","unfinished"');
	const begin = () =>
		journal.beginChange({
			agent,
			path: filename,
			tool: "edit",
			op: "write",
			execution: { ...execution, turn, call, messageAt: message.timestamp },
		});
	const confirm = await begin();
	await Bun.write(filename, "possibly applied\n");
	const pending = await companionChanges(dir, root, manager, pass, "a.txt");
	const record = pending.edits[0]!.record;
	expect(pending.edits).toMatchObject([{ record, actor: agent, call, turn, confirmed: false }]);
	expect(pending.patch).toMatchObject({ before: null, after: null, note: expect.stringContaining("not confirmed") });
	await confirm("dirty baseline\n", "possibly applied\n");
	await Bun.write(filename, "a different writer\n");
	const next = await begin();
	await next("a different writer\n", "a different writer\nmy change\n");
	const noop = await begin();
	await noop("no change\n", "no change\n");
	const old = await companionChanges(dir, root, manager, pass, "a.txt", record);
	expect(old.edits.map(edit => edit.confirmed)).toEqual([true, true]);
	expect(old.patch).toEqual({ path: "a.txt", before: "dirty baseline\n", after: "possibly applied\n", note: null });
	const latest = await companionChanges(dir, root, manager, pass, "a.txt");
	expect(latest.patch).toMatchObject({ before: "a different writer\n", after: "a different writer\nmy change\n" });
	manager.branch(branch);
	manager.appendMessage({ ...message }); // A reused provider call id is not the originating message entry.
	const otherBranch = await companionChanges(dir, root, manager, pass, "a.txt", record);
	expect(otherBranch.edits.every(edit => edit.turn === undefined && edit.call === undefined)).toBe(true);
	expect((await companionChanges(dir, root, undefined, pass, "different.txt", record)).patch).toBeUndefined();
	expect((await journal.read()).map(change => change.agent)).toEqual([agent, agent]);
});

it("uses the SDK's persisted assistant entry and loop call identity for a real tool write", async () => {
	await using kit = new LeanSessionKit("omp-companion-changes-");
	const root = kit.dir.path();
	const manager = SessionManager.create(root, root);
	const session = await kit.start({
		sessionManager: manager,
		agentRegistry: new AgentRegistry(),
		settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
	});
	manager.appendMessage(userMessage("Create report.txt"));
	const call = "call_write_report";
	const message = assistantMessage([{ type: "toolCall", id: call, name: "write", arguments: {} }]);
	const turn = manager.appendMessage(message);
	await session
		.getToolByName("write")!
		.execute("call_write_report", { path: "report.txt", content: "result\n" }, undefined, undefined, {
			settings: session.settings,
			sessionManager: manager,
			modelRegistry: kit.modelRegistry,
			model: session.model,
			isIdle: () => !session.isStreaming,
			hasQueuedMessages: () => false,
			abort: () => {},
			primarySessionToolCall: true,
			toolCall: {
				batchId: `${message.timestamp}_${call}`,
				index: 0,
				total: 1,
				toolCalls: [{ id: call, name: "write" }],
			},
		});
	const dir = manager.getArtifactsDir()!;
	const changes = await companionChanges(dir, root, manager, pass, "report.txt");
	expect(changes.edits).toMatchObject([{ call, turn, actor: "Main", tool: "write", confirmed: true }]);
	expect(changes.patch).toMatchObject({ before: null, after: "result\n", note: null });
	const [journaled] = await new ChangeJournal(dir).read();
	expect(journaled?.execution).toMatchObject({
		cwd: root,
		requester: "user",
		kind: "main",
		session: manager.getSessionId(),
	});
});

it("persists a write intent before dispatch and leaves it unknown if the editor stops after saving", async () => {
	const { root, dir, session } = await workspace();
	const filename = path.join(root, "a.txt");
	await Bun.write(filename, "dirty\n");
	const abort = new AbortController();
	session.getClientBridge = () => ({
		capabilities: { writeTextFile: true },
		async writeTextFile({ path: target, content }) {
			expect(await Bun.file(target).text()).toBe("dirty\n");
			const atDispatch = await companionChanges(dir, root, undefined, pass, "a.txt");
			expect(atDispatch.edits).toMatchObject([{ confirmed: false }]);
			await Bun.write(target, content);
			abort.abort(new Error("interrupted after save"));
			throw abort.signal.reason;
		},
	});
	await expect(
		new WriteTool(session).execute("write", { path: filename, content: "written\n" }, abort.signal),
	).rejects.toThrow("interrupted after save");
	expect(await Bun.file(filename).text()).toBe("written\n");
	const changes = await companionChanges(dir, root, undefined, pass, "a.txt");
	expect(changes.edits).toMatchObject([{ path: "a.txt", tool: "write", confirmed: false }]);
	expect(changes.patch).toMatchObject({ before: null, after: null });
});

it.each(["write", "edit"])(
	"leaves an editor %s unknown when another writer replaces the saved bytes before readback",
	async tool => {
		const { root, dir, journal, session } = await workspace();
		const file = path.join(root, "a.txt");
		await Bun.write(file, "dirty\n");
		session.getClientBridge = () => ({
			capabilities: { writeTextFile: true },
			async writeTextFile({ path: target, content }) {
				await Bun.write(target, content);
				await Bun.write(target, "foreign replacement\n");
			},
		});
		if (tool === "write") await new WriteTool(session).execute(tool, { path: file, content: "ours\n" });
		else
			await new EditTool(session, "replace").execute(tool, { path: file, old_string: "dirty", new_string: "ours" });
		expect(await Bun.file(file).text()).toBe("foreign replacement\n");
		const reply = await companionChanges(dir, root, undefined, pass, "a.txt");
		expect(reply.edits).toMatchObject([{ confirmed: false }]);
		expect(reply.patch).toMatchObject({ before: null, after: null });
		expect(await journal.read()).toEqual([]);
	},
);

it("keeps an eval end-of-cell snapshot with a later writer out of confirmed evidence", async () => {
	const { root, dir, journal, agent, session } = await workspace();
	const file = path.join(root, "a.txt");
	const before = Buffer.from("baseline\n");
	session.recordFileChange = change => journal.recordChange({ ...change, agent });
	await Bun.write(file, "eval content\n");
	await Bun.write(file, "another writer before cell completion\n");
	recordEvalChange({ path: file, before, after: Buffer.from(await Bun.file(file).arrayBuffer()) }, session);
	await journal.flush();
	const reply = await companionChanges(dir, root, undefined, pass, "a.txt");
	expect(reply.edits).toMatchObject([{ tool: "eval", confirmed: false }]);
	expect(reply.patch).toMatchObject({ before: null, after: null, note: expect.stringContaining("not confirmed") });
});

it("does not dispatch or replace a file if the durable intent cannot be appended", async () => {
	const { root, dir, session } = await workspace();
	const file = path.join(root, "a.txt");
	await Bun.write(file, "dirty\n");
	await fs.mkdir(path.join(dir, CHANGE_JOURNAL_FILE));
	let dispatched = false;
	session.getClientBridge = () => ({
		capabilities: { writeTextFile: true },
		async writeTextFile({ path: target, content }) {
			dispatched = true;
			await Bun.write(target, content);
		},
	});
	await expect(new WriteTool(session).execute("write", { path: file, content: "new\n" })).rejects.toThrow("intent");
	expect(dispatched).toBe(false);
	expect(await Bun.file(file).text()).toBe("dirty\n");
	await fs.rmdir(path.join(dir, CHANGE_JOURNAL_FILE));
	session.getClientBridge = undefined;
	await new WriteTool(session).execute("write", { path: file, content: "recovered\n" });
	const recovered = await companionChanges(dir, root, undefined, pass, "a.txt");
	expect(recovered.patch).toEqual({ path: "a.txt", before: "dirty\n", after: "recovered\n", note: null });
});

it("retains an oversized successful write as whole-file selective review, not evidence of exact text", async () => {
	const { root, dir, journal, agent, session } = await workspace();
	await initRepo(root);
	await commitFiles(root, { "seed.txt": "baseline\n" });
	const file = path.join(root, "large.txt");
	await new WriteTool(session).execute("write", { path: file, content: "x".repeat(8 * 1024 * 1024 + 1) });
	const draft = await createDraft({ cwd: root, journal, caller: agent });
	expect(draft.summary()).toMatch(/\? large\.txt[^\n]+edited by Worker/u);
	expect((await companionChanges(dir, root, undefined, pass, "large.txt")).patch).toMatchObject({
		before: null,
		after: null,
	});
});

it("never links a tool call id reused within the active branch", async () => {
	const { root, dir, journal, agent, execution } = await workspace();
	const manager = SessionManager.inMemory();
	const call = "reused_call_id";
	const message = assistantMessage([{ type: "toolCall", id: call, name: "write", arguments: {} }]);
	const turn = manager.appendMessage(message);
	const confirmation = await journal.beginChange({
		agent,
		path: path.join(root, "a.txt"),
		tool: "write",
		op: "write",
		execution: { ...execution, call, turn, messageAt: message.timestamp },
	});
	await confirmation(null, "changed\n");
	manager.appendMessage({ ...message, timestamp: message.timestamp + 1 });
	const duplicates = await companionChanges(dir, root, manager, pass);
	expect(duplicates.edits[0]?.call).toBeUndefined();
});

it("bounds ancestor reads on a cold branch even with a candidate at its tip", async () => {
	const { root, dir, journal, agent, execution } = await workspace();
	const manager = SessionManager.inMemory();
	for (let i = 0; i < 9999; i++) manager.appendMessage(userMessage("Earlier"));
	const call = "latest_write";
	const message = assistantMessage([{ type: "toolCall", id: call, name: "write", arguments: {} }]);
	const turn = manager.appendMessage(message);
	const confirm = await journal.beginChange({
		agent,
		path: path.join(root, "a.txt"),
		tool: "write",
		op: "write",
		execution: { ...execution, call, turn, messageAt: message.timestamp },
	});
	await confirm(null, "changed\n");
	manager.branch(manager.getEntry(turn)!.parentId!);
	manager.branch(turn);
	let inspected = 0;
	for (const entry of manager.getEntries()) {
		const parent = entry.parentId;
		Object.defineProperty(entry, "parentId", {
			get() {
				inspected++;
				return parent;
			},
		});
	}
	const big = await companionChanges(dir, root, manager, pass);
	expect(big.edits[0]?.confirmed).toBe(true);
	expect(big.edits[0]?.call).toBeUndefined();
	expect(inspected).toBeLessThanOrEqual(4096);
});

it("records the delete and create sides of a rename without attributing a later replacement to the move", async () => {
	const { root, dir, session } = await workspace();
	await Bun.write(path.join(root, "a.txt"), "old\n");
	const result = await new EditTool(session, "apply_patch").execute("edit", {
		input: "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n-old\n+moved\n*** Add File: a.txt\n+replacement\n*** End Patch",
	});
	expect(result.isError).not.toBe(true);
	const source = await companionChanges(dir, root, undefined, pass, "a.txt");
	const dest = await companionChanges(dir, root, undefined, pass, "b.txt");
	expect(source.patch).toEqual({ path: "a.txt", before: null, after: "replacement\n", note: null });
	expect(dest.patch).toEqual({ path: "b.txt", before: null, after: "moved\n", note: null });
	const deleted = await companionChanges(dir, root, undefined, pass, "a.txt", source.edits[1]!.record);
	expect(deleted.patch).toEqual({ path: "a.txt", before: "old\n", after: null, note: null });
});

it("omits private paths and sensitive content and does not follow a retained blob replaced with a symlink", async () => {
	const { root, dir, journal, agent } = await workspace();
	const execution: ChangeExecution = { cwd: root, kind: "sub", host: "local", session: "session-a" };
	const add = async (file: string, before: string | null, after: string) => {
		const confirm = await journal.beginChange({
			agent,
			tool: "write",
			path: path.resolve(root, file),
			op: "write",
			execution,
		});
		await confirm(before, after);
	};
	await add(".env", null, "SECRET=unrecognized-value\n");
	await add("../outside.txt", null, "outside\n");
	await add("the-hidden-project.txt", null, "its name is private\n");
	await add("settings.ts", "export const value = 1;\n", "export const password = 'neversend';\n");
	await add("notes.txt", "before with project phrase\n", "ordinary text\n");
	await add("data.txt", "this before-image was stored in a blob\n", "updated\n");
	await journal.flush();
	const mask = (text: string) =>
		text.replaceAll("the-hidden-project", "[redacted]").replaceAll("project phrase", "[redacted]");
	const list = await companionChanges(dir, root, undefined, mask);
	expect(list.edits.map(edit => edit.path)).toEqual(["data.txt", "notes.txt", "settings.ts"]);
	for (const file of ["settings.ts", "notes.txt"]) {
		const reply = await companionChanges(dir, root, undefined, mask, file);
		expect(reply.patch).toMatchObject({ before: null, after: null, note: expect.stringContaining("not safe") });
	}
	expect((await companionChanges(dir, root, undefined, mask, "data.txt")).patch?.before).toContain("before-image");
	const base = (await journal.read()).at(-1)!.base!;
	const blob = path.join(dir, CHANGE_BLOBS_DIR, base);
	const outside = path.join(await tempDir(), "outside-blob");
	await fs.rename(blob, outside);
	await fs.symlink(outside, blob);
	const linked = await companionChanges(dir, root, undefined, mask, "data.txt");
	expect(linked.patch).toMatchObject({ before: null, after: null, note: expect.stringContaining("unavailable") });
});

it("caps the recent list and distinguishes an exact selection outside the bounded scan from the latest patch", async () => {
	const { root, dir, journal, agent, execution } = await workspace();
	const filename = path.join(root, "a.txt");
	journal.recordChange({ agent, tool: "write", path: filename, before: null, after: "original\n" });
	await journal.flush();
	const old = (await companionChanges(dir, root, undefined, pass, "a.txt")).edits[0]!.record;
	await fs.appendFile(path.join(dir, CHANGE_JOURNAL_FILE), `${" ".repeat(2 * 1024 * 1024)}\n`);
	const writer = new ChangeJournal(dir);
	const confirm = await writer.beginChange({ agent, tool: "write", path: filename, op: "write", execution });
	await confirm("original\n", "replacement\n");
	for (let i = 0; i < 512; i++) {
		writer.recordChange({ agent, tool: "write", path: path.join(root, `f${i}.txt`), before: null, after: "text\n" });
	}
	await writer.flush();
	const list = await companionChanges(dir, root, undefined, pass);
	expect(list.truncated).toBe(true);
	expect(list.edits).toHaveLength(512);
	expect(list.edits[0]?.path).toBe("f511.txt");
	const exact = await companionChanges(dir, root, undefined, pass, "a.txt", old);
	expect(exact.patch).toBeUndefined();
	expect((await companionChanges(dir, root, undefined, pass, "a.txt")).patch?.after).toBe("replacement\n");
});
