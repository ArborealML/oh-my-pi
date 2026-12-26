import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { prepareCompanionLaunch } from "@oh-my-pi/pi-coding-agent/session/companion-lifecycle";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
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

		const root = getCompanionSessionsDir();
		const owners = path.join(root, ".companion-owners");
		fs.mkdirSync(owners, { recursive: true, mode: 0o700 });
		setCompanionSessionsScope();
		const storage = new FileSessionStorage(root);
		const file = legacy.getSessionFile()!;
		const before = await Bun.file(file).bytes();
		const identity = (dir: string) => {
			const stat = fs.statSync(dir, { bigint: true });
			return `${stat.dev}:${stat.ino}`;
		};
		const stat = fs.statSync(file, { bigint: true });
		const ctx = {
			omp: fs.realpathSync(process.execPath),
			profile: dirs.dir,
			profileName: undefined,
			cwd: dirs.cwd,
			root,
			owners,
			bucket: path.join(root, path.basename(path.dirname(file))),
			context: [dirs.dir, dirs.cwd, root, owners].map(identity).join(":"),
			forkSource: { root: legacyRoot, identity: identity(legacyRoot) },
			source: { cwd: dirs.cwd, root: legacyRoot, bucket: path.dirname(file) },
		};
		const request = {
			op: "fork" as const,
			id: legacy.getSessionId(),
			revision: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
		};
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

	it("refuses a moved-away managed resume but lets an explicit fork keep working", async () => {
		const root = getSessionsDir();
		const owners = path.join(root, ".companion-owners");
		fs.mkdirSync(owners, { recursive: true, mode: 0o700 });
		const storage = new FileSessionStorage(root);
		const session = SessionManager.create(dirs.cwd, undefined, storage);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.close();

		const file = session.getSessionFile()!;
		const id = session.getSessionId();
		await markSessionMoved(file, "cloud");
		const staleBefore = await Bun.file(file).bytes();
		const context = [dirs.dir, dirs.cwd, root, owners]
			.map(dir => {
				const stat = fs.statSync(dir, { bigint: true });
				return `${stat.dev}:${stat.ino}`;
			})
			.join(":");
		const ctx = {
			omp: fs.realpathSync(process.execPath),
			profile: dirs.dir,
			profileName: undefined,
			cwd: dirs.cwd,
			root,
			owners,
			bucket: path.dirname(file),
			context,
		};
		const revision = (name: string) => {
			const stat = fs.statSync(name, { bigint: true });
			return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		};
		const selection = { id, revision: revision(file) };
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
			{ op: "resume", id: forkId, revision: revision(forkFile) },
			storage,
		);
		try {
			expect(reopened.getSessionId()).toBe(forkId);
		} finally {
			await reopened.close();
		}
		expect(await Bun.file(file).bytes()).toEqual(staleBefore);
	});

	it("restarts the exact managed journal with its latest durable history, not a replacement with the same ID", async () => {
		const root = getSessionsDir();
		const owners = path.join(root, ".companion-owners");
		fs.mkdirSync(owners, { recursive: true, mode: 0o700 });
		const storage = new FileSessionStorage(root);
		const ctx = {
			omp: fs.realpathSync(process.execPath),
			profile: dirs.dir,
			profileName: undefined,
			cwd: dirs.cwd,
			root,
			owners,
			bucket: SessionManager.getDefaultSessionDir(dirs.cwd),
			context: [dirs.dir, dirs.cwd, root, owners]
				.map(dir => {
					const stat = fs.statSync(dir, { bigint: true });
					return `${stat.dev}:${stat.ino}`;
				})
				.join(":"),
		};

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
