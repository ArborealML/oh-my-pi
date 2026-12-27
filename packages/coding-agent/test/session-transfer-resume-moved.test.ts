import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import {
	companionJournalRevision,
	prepareCompanionLaunch,
} from "@oh-my-pi/pi-coding-agent/session/companion-lifecycle";
import { ownerBusy, reserveOwner } from "@oh-my-pi/pi-coding-agent/session/companion-ownership";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile, loadSessionTranscriptReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	lastSessionTransfer,
	markSessionMoved,
	SESSION_TRANSFER_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { getCompanionSessionsDir, getSessionsDir, setCompanionSessionsScope } from "@oh-my-pi/pi-utils/dirs";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { makeAssistantMessage } from "./session-manager/helpers";

function appendLateUsage(manager: SessionManager, parentId: string): string | undefined {
	const { api, provider, model, usage, stopReason } = makeAssistantMessage();
	return manager.appendModelUsage(
		{ purpose: "task-completion-probe", api, provider, model, usage, stopReason },
		{ sessionId: manager.getSessionId(), parentId },
	);
}

function fileIdentity(file: string): string {
	const stat = fs.statSync(file, { bigint: true });
	return `${stat.dev}:${stat.ino}`;
}

function fileRevision(file: string): string {
	const stat = fs.statSync(file, { bigint: true });
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function managedContext(profile: string, cwd: string, root = getSessionsDir()) {
	const owners = path.join(root, ".companion-owners");
	fs.mkdirSync(owners, { recursive: true, mode: 0o700 });
	return {
		omp: fs.realpathSync(process.execPath),
		profile,
		profileName: undefined,
		cwd,
		root,
		owners,
		bucket: SessionManager.getDefaultSessionDir(cwd, undefined, new FileSessionStorage(root)),
		context: [profile, cwd, root, owners].map(fileIdentity).join(":"),
	};
}

describe("resuming a session that moved away", () => {
	const dirs = useTempAgentDir("omp-session-moved-resume-");

	async function resume(file: string): Promise<SessionManager> {
		const manager = await createSessionManager(parseArgs(["--resume", file]), dirs.cwd, Settings.isolated({}));
		if (!manager) throw new Error("no session manager");
		await manager.close();
		return manager;
	}

	it("forks the stale copy with a visible notice, and resuming the fork does not fork again", async () => {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.close();
		const file = session.getSessionFile()!;
		await markSessionMoved(file, "cloud");
		const staleBefore = await Bun.file(file).text();

		const fork = await resume(file);
		const forkFile = fork.getSessionFile()!;
		expect(forkFile).not.toBe(file);
		expect(fork.getHeader()?.parentSession).toBe(session.getSessionId());
		expect(fork.getEntries().at(-1)).toMatchObject({
			type: "custom_message",
			customType: SESSION_TRANSFER_MESSAGE_TYPE,
			display: true,
			details: { kind: "forked", source: file, to: "cloud" },
		});
		// The stale copy is left exactly as it was.
		expect(await Bun.file(file).text()).toBe(staleBefore);
		expect(lastSessionTransfer(await loadEntriesFromFile(file))?.kind).toBe("departed");

		expect((await resume(forkFile)).getSessionFile()).toBe(forkFile);
	});

	it("copies an open legacy session to the private store without changing or claiming its journal", async () => {
		const legacyRoot = getSessionsDir();
		const legacyStorage = new FileSessionStorage(legacyRoot);
		const legacy = SessionManager.create(dirs.cwd, undefined, legacyStorage);
		legacy.appendMessage({ role: "user", content: "legacy conversation", timestamp: 1 });
		legacy.appendMessage(makeAssistantMessage());
		await legacy.ensureOnDisk();

		setCompanionSessionsScope();
		const config = managedContext(dirs.dir, dirs.cwd, getCompanionSessionsDir());
		const storage = new FileSessionStorage(config.root);
		const file = legacy.getSessionFile()!;
		const before = await Bun.file(file).bytes();
		const ctx = {
			...config,
			forkSource: { root: legacyRoot, identity: fileIdentity(legacyRoot) },
			source: { cwd: dirs.cwd, root: legacyRoot, bucket: path.dirname(file) },
		};
		const request = { op: "fork" as const, id: legacy.getSessionId(), revision: fileRevision(file) };
		try {
			const { manager } = await prepareCompanionLaunch(ctx, request, storage);
			try {
				const fork = manager.getSessionFile()!;
				expect(path.dirname(fork)).toBe(ctx.bucket);
				expect(manager.getHeader()?.parentSession).toBe(request.id);
				expect(manager.getEntries()).toContainEqual(
					expect.objectContaining({ message: expect.objectContaining({ content: "legacy conversation" }) }),
				);
				expect(await Bun.file(file).bytes()).toEqual(before);
				expect(fs.existsSync(path.join(legacyRoot, ".companion-owners"))).toBe(false);

				const alias = path.join(dirs.dir, "private-alias.jsonl");
				fs.symlinkSync(fork, alias);
				expect(() => legacyStorage.claimSession(manager.getSessionId(), alias)).toThrow(
					/different Companion store/i,
				);
			} finally {
				await manager.close();
			}
			fs.appendFileSync(file, "\n");
			await expect(prepareCompanionLaunch(ctx, request, storage)).rejects.toThrow(/saved session changed/i);
		} finally {
			await legacy.close();
		}
	});

	it("clones an ordinary live journal into the private store with its actual final reply", async () => {
		const legacyRoot = getSessionsDir();
		const legacy = SessionManager.create(dirs.cwd, undefined, new FileSessionStorage(legacyRoot));
		try {
			const question = legacy.appendMessage({ role: "user", content: "ordinary question", timestamp: 1 });
			await legacy.ensureOnDisk();
			const file = legacy.getSessionFile()!;
			const oldRevision = fileRevision(file);
			const reply = "Ordinary final answer. ".repeat(256);
			legacy.appendMessage({
				...makeAssistantMessage(),
				content: [{ type: "text", text: reply }],
			});
			appendLateUsage(legacy, question);
			const revision = (await companionJournalRevision(legacy))!;
			expect(revision).toBe(fileRevision(file));
			const before = await Bun.file(file).text();
			setCompanionSessionsScope();
			const config = managedContext(dirs.dir, dirs.cwd, getCompanionSessionsDir());
			const ctx = {
				...config,
				forkSource: { root: legacyRoot, identity: fileIdentity(legacyRoot) },
				source: { cwd: dirs.cwd, root: legacyRoot, bucket: path.dirname(file) },
			};
			const storage = new FileSessionStorage(ctx.root);
			const request = { op: "clone" as const, id: legacy.getSessionId(), revision };
			await expect(prepareCompanionLaunch(ctx, { ...request, revision: oldRevision }, storage)).rejects.toThrow(
				/saved session changed/i,
			);
			const { manager } = await prepareCompanionLaunch(ctx, request, storage);
			const fork = manager.getSessionFile()!;
			await manager.close();
			expect(path.dirname(fork)).toBe(ctx.bucket);
			expect(await Bun.file(file).text()).toBe(before);
			expect(fs.existsSync(path.join(legacyRoot, ".companion-owners"))).toBe(false);

			const reopened = await SessionManager.open(fork, ctx.bucket, storage, {
				initialCwd: dirs.cwd,
				throwIfMissing: true,
				suppressBreadcrumb: true,
			});
			try {
				expect(reopened.getHeader()?.parentSession).toBe(request.id);
				expect(reopened.buildSessionContext().messages).toMatchObject([
					{ role: "user", content: "ordinary question" },
					{ role: "assistant", content: [{ type: "text", text: reply }] },
				]);
			} finally {
				await reopened.close();
			}
		} finally {
			await legacy.close();
		}
	});

	it("clones a managed session held by another owner without sharing that owner's lock or journal", async () => {
		const ctx = managedContext(dirs.dir, dirs.cwd);
		const storage = new FileSessionStorage(ctx.root);
		const { manager: source } = await prepareCompanionLaunch(ctx, { op: "new" }, storage);
		const id = source.getSessionId();
		const file = source.getSessionFile()!;
		const artifacts = source.getArtifactsDir()!;
		source.appendMessage({ role: "user", content: "managed question", timestamp: 1 });
		source.appendMessage({ ...makeAssistantMessage(), content: [{ type: "text", text: "managed final answer" }] });
		await source.close();
		await Bun.write(path.join(artifacts, "tool-result.txt"), "source tool artifact");
		const before = await Bun.file(file).text();
		const selection = { id, revision: fileRevision(file) };

		// Hold the durable lock from a separate connection to model another terminal.
		using reservation = reserveOwner(ctx.owners, id);
		expect(reservation).not.toBeNull();
		for (const op of ["resume", "fork"] as const) {
			await expect(
				prepareCompanionLaunch(ctx, { op, ...selection }, storage).then(({ manager }) => manager.close()),
			).rejects.toThrow(/session is in use/i);
		}
		const { manager } = await prepareCompanionLaunch(ctx, { op: "clone", ...selection }, storage);
		try {
			expect(manager.getSessionId()).not.toBe(id);
			expect(manager.buildSessionContext().messages).toMatchObject([
				{ role: "user", content: "managed question" },
				{ role: "assistant", content: [{ type: "text", text: "managed final answer" }] },
			]);
			const copiedArtifact = path.join(manager.getArtifactsDir()!, "tool-result.txt");
			expect(await Bun.file(copiedArtifact).text()).toBe("source tool artifact");
			await Bun.write(copiedArtifact, "clone-only result");
			manager.appendMessage({ role: "user", content: "clone-only follow-up", timestamp: 2 });
			await manager.flush();
			expect(await Bun.file(manager.getSessionFile()!).text()).toContain("clone-only follow-up");
			expect(await Bun.file(file).text()).toBe(before);
			expect(await Bun.file(path.join(artifacts, "tool-result.txt")).text()).toBe("source tool artifact");
		} finally {
			await manager.close();
		}
		expect(ownerBusy(ctx.owners, id)).toBe(true);

		// The same bytes and ID in a new inode do not satisfy the original selection.
		const replacement = `${file}.replacement`;
		await Bun.write(replacement, before);
		fs.renameSync(replacement, file);
		await expect(prepareCompanionLaunch(ctx, { op: "clone", ...selection }, storage)).rejects.toThrow(
			/saved session changed/i,
		);
	});

	it.each(["symlink", "hard link"] as const)("refuses a live clone with a nested artifact %s", async link => {
		const ctx = managedContext(dirs.dir, dirs.cwd);
		const storage = new FileSessionStorage(ctx.root);
		const { manager } = await prepareCompanionLaunch(ctx, { op: "new" }, storage);
		try {
			const file = manager.getSessionFile()!;
			const outside = path.join(dirs.dir, "outside.txt");
			await Bun.write(outside, "not a session artifact");
			const nested = path.join(manager.getArtifactsDir()!, "nested");
			fs.mkdirSync(nested, { recursive: true });
			const target = path.join(nested, "link");
			if (link === "symlink") fs.symlinkSync(outside, target);
			else fs.linkSync(outside, target);
			const before = fs.readdirSync(ctx.bucket).sort();
			await expect(
				prepareCompanionLaunch(
					ctx,
					{ op: "clone", id: manager.getSessionId(), revision: fileRevision(file) },
					storage,
				),
			).rejects.toThrow(/artifacts include a link or special file/i);
			expect(fs.readdirSync(ctx.bucket).sort()).toEqual(before);
			expect(await Bun.file(outside).text()).toBe("not a session artifact");
		} finally {
			await manager.close();
		}
	});

	it("does not attest a live branch that the durable journal would reopen differently", async () => {
		const source = SessionManager.create(dirs.cwd);
		try {
			const question = source.appendMessage({ role: "user", content: "before navigation", timestamp: 1 });
			const answer = source.appendMessage(makeAssistantMessage());
			expect(await companionJournalRevision(source)).toBe(fileRevision(source.getSessionFile()!));
			source.branch(question);
			expect(await companionJournalRevision(source)).toBeUndefined();
			source.branchWithSummary(answer, "back to the completed turn");
			expect(await companionJournalRevision(source)).toBe(fileRevision(source.getSessionFile()!));
		} finally {
			await source.close();
		}
	});

	it("does not attest a journal whose interior parent would drop the live reply", async () => {
		const source = SessionManager.create(dirs.cwd);
		try {
			const question = source.appendMessage({ role: "user", content: "question before the reply", timestamp: 1 });
			const reply = "Final answer 🚀. ".repeat(8192);
			const answer = source.appendMessage({
				...makeAssistantMessage(),
				content: [{ type: "text", text: reply }],
			});
			const interior = source.appendThinkingLevelChange("low");
			source.appendThinkingLevelChange("high");
			const file = source.getSessionFile()!;
			expect(await companionJournalRevision(source)).toBe(fileRevision(file));

			const original = await Bun.file(file).text();
			const lines = original.split("\n");
			const index = lines.findIndex(line => line.includes(`"id":"${interior}"`));
			if (index === -1) throw new Error("Missing the interior branch record");
			lines[index] = lines[index].replace(`"parentId":"${answer}"`, `"parentId":"${question}"`);
			await Bun.write(file, lines.join("\n"));

			expect(source.getBranch().map(entry => entry.id)).toContain(answer);
			expect((await loadSessionTranscriptReadOnly(file)).map(message => message.role)).toEqual(["user"]);
			expect(await companionJournalRevision(source)).toBeUndefined();

			await Bun.write(file, original);
			expect(await companionJournalRevision(source)).toBe(fileRevision(file));
		} finally {
			await source.close();
		}
	});

	it.each(["late usage active leaf", "late usage parent", "branch head parent"] as const)(
		"does not attest a journal with a changed %s",
		async changed => {
			const source = SessionManager.create(dirs.cwd);
			try {
				const question = source.appendMessage({
					role: "user",
					content: "question before late usage",
					timestamp: 1,
				});
				const answer = source.appendMessage(makeAssistantMessage());
				const usage = appendLateUsage(source, question);
				const file = source.getSessionFile()!;
				expect(await companionJournalRevision(source)).toBe(fileRevision(file));

				const records = Bun.JSONL.parse(await Bun.file(file).text()) as FileEntry[];
				const id = changed === "branch head parent" ? answer : usage;
				const record = records.find(entry => "parentId" in entry && entry.id === id);
				if (!record || !("parentId" in record)) throw new Error("Expected a durable branch record");
				if (changed === "late usage active leaf") record.activeLeafId = question;
				else record.parentId = changed === "late usage parent" ? answer : null;
				await Bun.write(file, `${records.map(entry => JSON.stringify(entry)).join("\n")}\n`);

				expect(await companionJournalRevision(source)).toBeUndefined();
			} finally {
				await source.close();
			}
		},
	);

	it("refuses a moved-away managed resume but lets an explicit fork keep working", async () => {
		const ctx = managedContext(dirs.dir, dirs.cwd);
		const storage = new FileSessionStorage(ctx.root);
		const session = SessionManager.create(dirs.cwd, undefined, storage);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.close();

		const file = session.getSessionFile()!;
		const id = session.getSessionId();
		await markSessionMoved(file, "cloud");
		const staleBefore = await Bun.file(file).bytes();
		const selection = { id, revision: fileRevision(file) };
		const unexpected = await prepareCompanionLaunch(ctx, { op: "resume", ...selection }, storage).then(
			async ({ manager }) => {
				await manager.close();
				return "resumed the moved-away session";
			},
			(error: Error) => error.message,
		);
		expect(unexpected).toBe("This session moved away. Choose Fork to continue in a new session.");
		expect(await Bun.file(file).bytes()).toEqual(staleBefore);

		const { manager: fork } = await prepareCompanionLaunch(ctx, { op: "fork", ...selection }, storage);
		const forkFile = fork.getSessionFile()!;
		const forkId = fork.getSessionId();
		try {
			expect(forkId).not.toBe(id);
			expect(forkFile).not.toBe(file);
			expect(fork.getHeader()?.parentSession).toBe(id);
			expect(lastSessionTransfer(fork.getEntries())).toEqual({ kind: "forked", source: file, to: "cloud" });
		} finally {
			await fork.close();
		}
		const { manager: reopened } = await prepareCompanionLaunch(
			ctx,
			{ op: "resume", id: forkId, revision: fileRevision(forkFile) },
			storage,
		);
		try {
			expect(reopened.getSessionId()).toBe(forkId);
		} finally {
			await reopened.close();
		}
		expect(await Bun.file(file).bytes()).toEqual(staleBefore);
	});

	it("prepares an approved start as a fresh session without seeding its journal or touching the source", async () => {
		const ctx = managedContext(dirs.dir, dirs.cwd);
		const storage = new FileSessionStorage(ctx.root);
		const { manager: source } = await prepareCompanionLaunch(ctx, { op: "new" }, storage);
		try {
			source.appendMessage({ role: "user", content: "Existing conversation", timestamp: 1 });
			await source.flush();
			const sourceFile = source.getSessionFile()!;
			const original = await Bun.file(sourceFile).text();
			const { manager: started } = await prepareCompanionLaunch(
				ctx,
				{ op: "start", prompt: "Start work in the same workspace" },
				storage,
			);
			try {
				expect(started.getSessionId()).not.toBe(source.getSessionId());
				expect(path.dirname(started.getSessionFile()!)).toBe(path.dirname(sourceFile));
				expect(started.getHeader()?.parentSession).toBeUndefined();
				expect(started.buildSessionContext().messages).toEqual([]);
				expect(await Bun.file(sourceFile).text()).toBe(original);
			} finally {
				await started.close();
			}
		} finally {
			await source.close();
		}
	});

	it("restarts the exact managed journal with its latest durable history, not a replacement with the same ID", async () => {
		const ctx = managedContext(dirs.dir, dirs.cwd);
		const storage = new FileSessionStorage(ctx.root);

		let { manager } = await prepareCompanionLaunch(ctx, { op: "new" }, storage);
		const restart = {
			op: "restart" as const,
			id: manager.getSessionId(),
			file: manager.getSessionFile()!,
			timestamp: manager.getHeader()!.timestamp,
		};
		const history: string[] = [];
		try {
			for (const content of ["before the first restart", "before the second restart"]) {
				history.push(content);
				manager.appendMessage({ role: "user", content, timestamp: history.length });
				await manager.flush();
				await manager.close();
				// A forced restart may leave the final record incomplete.
				if (history.length === 1) fs.appendFileSync(restart.file, '{"type":"message"');
				({ manager } = await prepareCompanionLaunch(ctx, restart, storage));

				expect(manager.getSessionFile()).toBe(restart.file);
				expect(manager.getSessionId()).toBe(restart.id);
				expect(
					manager
						.getEntries()
						.flatMap(entry =>
							entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
						),
				).toEqual(history);
			}
		} finally {
			await manager.close();
		}

		const replacement = (await Bun.file(restart.file).text()).replaceAll(
			JSON.stringify(restart.timestamp),
			JSON.stringify("2000-01-01T00:00:00.000Z"),
		);
		await Bun.write(restart.file, replacement);
		await expect(
			prepareCompanionLaunch(ctx, restart, storage).then(({ manager }) => manager.close()),
		).rejects.toThrow(/managed session identity changed/i);
		expect(await Bun.file(restart.file).text()).toBe(replacement);
	});
});
