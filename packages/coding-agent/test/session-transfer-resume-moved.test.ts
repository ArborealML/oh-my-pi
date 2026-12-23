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
import { getSessionsDir } from "@oh-my-pi/pi-utils";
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
});
