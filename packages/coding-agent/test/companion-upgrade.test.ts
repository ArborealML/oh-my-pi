import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as restartSupervisor from "@oh-my-pi/pi-coding-agent/cli/restart-supervisor";
import * as sessionProcesses from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { CompanionBridge } from "@oh-my-pi/pi-coding-agent/modes/companion-bridge";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { resolveCooperativeUpgrade } from "@oh-my-pi/pi-coding-agent/session/cooperative-restart";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as workerClient from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import * as utils from "@oh-my-pi/pi-utils";
import { elapse, until } from "./helpers/fake-clock";
import { useModeHarness } from "./helpers/tcodingagen19";

it("uses the local launcher's target, rejecting a different executable and the running image", () => {
	using dir = utils.TempDir.createSync("omp-companion-upgrade-");
	const installed = dir.join("installed-omp");
	const running = dir.join("running-omp");
	const unrelated = dir.join("unrelated-omp");
	for (const file of [installed, running, unrelated]) fs.writeFileSync(file, "", { mode: 0o700 });
	// Keep a path that differs from its realpath without requiring symlink privileges.
	fs.mkdirSync(dir.join("launcher"));
	const launcher = `${dir.join("launcher")}${path.sep}..${path.sep}installed-omp`;
	const target = fs.realpathSync(installed);
	const previous = fs.realpathSync(running);

	expect(resolveCooperativeUpgrade(launcher, fs.realpathSync(unrelated), previous)).toBeUndefined();
	expect(resolveCooperativeUpgrade(launcher, launcher, previous)).toBeUndefined();
	expect(resolveCooperativeUpgrade(launcher, target, target)).toBeUndefined();
	expect(resolveCooperativeUpgrade(launcher, target, previous)).toBe(target);
});

function captureInstallationNotice() {
	let notify: ((executable: string) => void) | undefined;
	// Exercise the actual host hook without opening a socket or relaunching the process.
	vi.spyOn(CompanionBridge.prototype, "start").mockImplementation(function (this: CompanionBridge) {
		notify = this["host"].installation;
	});
	return (executable: string) => {
		if (!notify) throw new Error("The Companion host did not expose an installation callback");
		notify(executable);
	};
}

async function startUpgradeMode(mode: InteractiveMode) {
	const notify = captureInstallationNotice();
	const restart = vi.fn((_upgrade?: string, _restore?: boolean) => {
		throw new Error("The launcher's target has changed");
	});
	await mode.init({
		companion: { token: "UpgradeTestToken".repeat(3), port: undefined },
		companionManaged: () => true,
		companionRestart: restart,
	});
	vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
	vi.useFakeTimers();
	return { notify, restart };
}

describe("idle Companion upgrade", () => {
	const h = useModeHarness();

	it("waits for startup, a draft and an open dialog; a refused restart keeps the session usable", async () => {
		const { mode, session } = h;
		const { notify, restart } = await startUpgradeMode(mode);
		const candidate = path.join(h.dir, "installed-omp");
		notify(candidate);
		await elapse(500);
		expect(restart).not.toHaveBeenCalled();

		mode.composer.setText("unsent draft");
		mode.settleStartupRun();
		await elapse(500);
		expect(restart).not.toHaveBeenCalled();
		expect(mode.composer.text()).toBe("unsent draft");

		mode.composer.setText("");
		const dialog = mode.showHookInput("Open an input dialog");
		await until(() => mode.editorAreaDialogOpen() || mode.shell.overlays.open(), "dialog displayed");
		await elapse(500);
		expect(restart).not.toHaveBeenCalled();

		mode.hideHookInput();
		await dialog;
		await elapse(500);
		await until(() => restart.mock.calls.length !== 0, "managed restart attempted");
		expect(restart).toHaveBeenCalledWith(candidate, false);
		await elapse(500);
		expect(restart).toHaveBeenCalledTimes(1);
		expect(mode.isShuttingDown).toBe(false);
		expect(session.isDisposed).toBe(false);
	});

	it("does not restart until an unmanaged background process exits", async () => {
		const { mode, session } = h;
		const { notify, restart } = await startUpgradeMode(mode);
		const sessionId = session.sessionId;
		let running = true;
		const scan = vi
			.spyOn(sessionProcesses, "listLeftoverProcesses")
			.mockImplementation(id =>
				id === sessionId && running
					? [{ pid: 2_147_483_647, command: "unregistered background task", startedAt: 1, kind: "nohup" }]
					: [],
			);
		try {
			mode.settleStartupRun();
			const candidate = path.join(h.dir, "installed-omp");
			notify(candidate);
			await until(() => scan.mock.calls.length !== 0, "process inventory checked");
			expect(restart).not.toHaveBeenCalled();

			running = false;
			await elapse(500);
			await until(() => restart.mock.calls.length !== 0, "managed restart attempted");
			expect(restart).toHaveBeenCalledWith(candidate, false);
		} finally {
			scan.mockRestore();
		}
	});
});

describe("ordinary upgrade through the terminal supervisor", () => {
	const h = useModeHarness();

	it.each([
		{ source: "environment", fromEnvironment: true, port: "51471" },
		{ source: "profile", fromEnvironment: undefined, port: undefined },
	] as const)(
		"uses private replacement credentials for the $source source only",
		async ({ fromEnvironment, port }) => {
			const notify = captureInstallationNotice();
			const token = "UpgradeTestToken".repeat(3);
			const executable = path.join(h.dir, "installed-omp");
			fs.writeFileSync(executable, "", { mode: 0o700 });
			const candidate = fs.realpathSync(executable);
			const launchToken = process.env.OMP_BRIDGE_TOKEN;
			const launchPort = process.env.OMP_HUB_PORT;
			await h.mode.init({ companion: { token, port, fromEnvironment } });
			vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
			vi.spyOn(workerClient, "resolveRestartCmd").mockReturnValue([executable]);

			const handoff = Promise.withResolvers<{ cmd: string[]; env: NodeJS.ProcessEnv }>();
			vi.spyOn(restartSupervisor, "requestSupervisedRestart").mockImplementation((cmd, env) => {
				handoff.resolve({ cmd, env });
				return Promise.resolve();
			});
			vi.spyOn(utils.postmortem, "cleanup").mockResolvedValue();
			vi.spyOn(utils.postmortem, "drainStdout").mockResolvedValue();
			const quit = Promise.withResolvers<void>();
			vi.spyOn(utils.postmortem, "quit").mockImplementation(async () => quit.resolve());

			h.mode.settleStartupRun();
			notify(candidate);
			const { cmd, env } = await handoff.promise;
			await quit.promise;
			expect(cmd.slice(0, 3)).toEqual([candidate, "--resume", h.session.sessionManager.getSessionFile()!]);
			expect(env.OMP_BRIDGE_TOKEN).toBe(fromEnvironment ? token : undefined);
			expect(env.OMP_HUB_PORT).toBe(port);
			expect(process.env.OMP_BRIDGE_TOKEN).toBe(launchToken);
			expect(process.env.OMP_HUB_PORT).toBe(launchPort);
		},
	);
});

describe("idle Companion suspension", () => {
	const h = useModeHarness({
		sessionManager: dir => {
			const cwd = fs.realpathSync(dir);
			return SessionManager.create(cwd, cwd);
		},
	});

	async function startManagedMode() {
		const { mode, session } = h;
		const hooks: { sleep?: CompanionBridge["host"]["sleep"] } = {};
		vi.spyOn(CompanionBridge.prototype, "start").mockImplementation(function (this: CompanionBridge) {
			hooks.sleep = this["host"].sleep;
		});
		const quit = vi.spyOn(utils.postmortem, "quit").mockResolvedValue();
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Saved before suspension", timestamp: 1 });
		await manager.ensureOnDisk();
		await mode.init({
			companion: { token: "SuspendTestToken".repeat(3), port: undefined },
			companionManaged: () => true,
		});
		mode.settleStartupRun();
		const { sleep } = hooks;
		if (!sleep) throw new Error("The managed terminal cannot prepare idle suspension.");
		return { sleep, quit, manager };
	}

	it("leaves an active omfg request running", async () => {
		const { mode, session } = h;
		const { sleep, quit } = await startManagedMode();
		const response = Promise.withResolvers<never>();
		const started = Promise.withResolvers<AbortSignal | undefined>();
		vi.spyOn(session, "runEphemeralTurn").mockImplementation(({ signal }) => {
			started.resolve(signal);
			return response.promise;
		});
		try {
			await mode.handleOmfgCommand("Do not interrupt this response");
			const signal = await started.promise;
			await expect(sleep(() => {}, () => true)).rejects.toThrow("The session is not idle.");
			expect(signal?.aborted).toBe(false);
			expect(quit).not.toHaveBeenCalled();
		} finally {
			mode.handleOmfgEscape();
			response.reject(new Error("Test response cancelled"));
		}
	});

	it("closes the bridge and exits if teardown fails after the receipt", async () => {
		const { session } = h;
		const { sleep, quit, manager } = await startManagedMode();
		const closeBridge = vi.spyOn(CompanionBridge.prototype, "close");
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementationOnce(async options => {
			await dispose(options);
			throw new Error("Final journal close failed");
		});
		await sleep(() => {}, () => true);
		expect(closeBridge).toHaveBeenCalledTimes(1);
		expect(quit).toHaveBeenCalledWith(1);
		expect(await Bun.file(manager.getSessionFile()!).text()).toContain("Saved before suspension");
	});

	it("checks local work again after checkpointing and seals admission only after the receipt", async () => {
		const { mode, session } = h;
		const { sleep, quit, manager } = await startManagedMode();
		const id = manager.getSessionId();
		const verify = () => {};
		const receipt = vi.fn(() => false);

		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "active-goal",
				objective: "Keep working while the goal is active",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: 1,
				updatedAt: 1,
			},
		});
		await expect(sleep(verify, receipt)).rejects.toThrow("The session is not idle.");
		session.setGoalModeState(undefined);

		const scheduled = session.scheduledPrompts.add("Run later", Date.now() + 60_000);
		await expect(sleep(verify, receipt)).rejects.toThrow("The session is not idle.");
		session.scheduledPrompts.cancel(scheduled.id);

		const settling = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockImplementationOnce(() => settling.promise);
		const racing = sleep(verify, receipt);
		mode.composer.setText("Do not lose a new draft");
		settling.resolve();
		await expect(racing).rejects.toThrow("The session is not idle.");
		expect(mode.composer.text()).toBe("Do not lose a new draft");
		expect(receipt).not.toHaveBeenCalled();
		mode.composer.setText("");

		const writing = Promise.withResolvers<void>();
		const flushing = Promise.withResolvers<void>();
		const flush = manager.flush.bind(manager);
		vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
			writing.resolve();
			await flushing.promise;
			await flush();
		});
		const changed = sleep(verify, receipt);
		try {
			await Promise.race([writing.promise, changed]);
			manager.appendMessage({ role: "user", content: "New work during checkpoint", timestamp: 2 });
		} finally {
			flushing.resolve();
		}
		await expect(changed).rejects.toThrow("The managed session changed before it could be suspended.");
		expect(receipt).not.toHaveBeenCalled();

		await sleep(verify, receipt);
		expect(receipt).toHaveBeenCalledTimes(1);
		expect(session.isDisposed).toBe(false);
		expect(quit).not.toHaveBeenCalled();

		const sealed = Promise.withResolvers<boolean>();
		await sleep(verify, () => {
			queueMicrotask(() => sealed.resolve(session.isDisposed));
			return true;
		});
		expect(await sealed.promise).toBe(true);
		expect(quit).toHaveBeenCalledWith(0);
		const saved = await SessionManager.open(manager.getSessionFile()!, manager.getCwd());
		try {
			expect(saved.getSessionId()).toBe(id);
			expect(saved.buildSessionContext().messages).toMatchObject([
				{ role: "user", content: "Saved before suspension" },
				{ role: "user", content: "New work during checkpoint" },
			]);
		} finally {
			await saved.close();
		}
	});
});

describe("Companion upgrade with input in flight", () => {
	let readStarted: PromiseWithResolvers<void>;
	let clipboardText: PromiseWithResolvers<string>;
	const h = useModeHarness({
		setup: () => {
			readStarted = Promise.withResolvers<void>();
			clipboardText = Promise.withResolvers<string>();
			vi.spyOn(clipboard, "isClipboardTerminalLocal").mockReturnValue(true);
			vi.spyOn(clipboard, "readMacFileUrlsFromClipboard").mockResolvedValue([]);
			vi.spyOn(clipboard, "readImageFromClipboard").mockResolvedValue(null);
			vi.spyOn(clipboard, "readTextFromClipboard").mockImplementation(() => {
				readStarted.resolve();
				return clipboardText.promise;
			});
		},
	});

	it.each(["ctrl+v", "ctrl+shift+v"])("sends text from %s with a held Enter before restarting", async shortcut => {
		const { mode, term, session } = h;
		await session.sessionManager.ensureOnDisk();
		const { notify, restart } = await startUpgradeMode(mode);
		// This test holds the clipboard, not the otherwise independent journal flush.
		vi.spyOn(session.sessionManager, "flush").mockResolvedValue();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		mode.settleStartupRun();
		const dispatched = mode.getUserInput().then(input => submitInteractiveInput(mode, session, input));
		term.press(shortcut);
		term.press("enter");
		try {
			await readStarted.promise;
			const candidate = path.join(h.dir, "installed-omp");
			notify(candidate);
			await elapse(500);
			expect(restart).not.toHaveBeenCalled();
			expect(prompt).not.toHaveBeenCalled();

			clipboardText.resolve("summarize the pasted text");
			await dispatched;
			expect(prompt).toHaveBeenCalledWith("summarize the pasted text", expect.anything());
			await elapse(500);
			await until(() => restart.mock.calls.length !== 0, "managed restart attempted");
			expect(restart).toHaveBeenCalledWith(candidate, false);
		} finally {
			clipboardText.resolve("");
		}
	});
});
