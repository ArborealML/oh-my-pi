import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { richTextToLlmText } from "@oh-my-pi/pi-coding-agent/atoms";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
import { COMPANION_FILE_HEADING, persistCompanionFiles } from "@oh-my-pi/pi-coding-agent/modes/companion-files";
import {
	companionJournalRevision,
	companionRestartExecutable,
	companionRestartRequest,
	prepareCompanionLaunch,
	readCompanionStart,
	readCompanionTuningStart,
	verifyCompanionUpgrade,
	waitForCompanionAdmission,
	waitForCompanionStartAcceptance,
} from "@oh-my-pi/pi-coding-agent/session/companion-lifecycle";
import {
	readScheduledPrompts,
	SCHEDULED_PROMPTS_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { flattenRichText } from "@oh-my-pi/pi-wire";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { makeAssistantMessage } from "./session-manager/helpers";

function input(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

const encoder = new TextEncoder();

function startBody(value: unknown): ReadableStream<Uint8Array> {
	return input(encoder.encode(JSON.stringify(value)));
}

describe("approved Companion starts", () => {
	it("accepts exactly 65536 UTF-8 bytes across a split code point without trimming the approved text", async () => {
		const prompt = ` \n${"λ".repeat(32_766)}\t `;
		const body = encoder.encode(`${JSON.stringify({ prompt })}\n`);
		const split = body.indexOf(0xce) + 1;
		await expect(readCompanionStart(input(body.subarray(0, split), body.subarray(split)))).resolves.toEqual({
			prompt,
		});
		await expect(readCompanionStart(startBody({ prompt: `${prompt}a` }))).rejects.toThrow(/65536 UTF-8 bytes/);
	});

	it("bounds the JSON envelope before parsing it", async () => {
		await expect(readCompanionStart(input(new Uint8Array(400_000)))).rejects.toThrow(/request is too large/);
	});

	it("refuses malformed JSON without quoting private input", async () => {
		const canary = "private-start-prompt-canary";
		const result = await readCompanionStart(input(encoder.encode(`{"prompt":${canary}}`))).then(
			() => null,
			(error: Error) => error.message,
		);
		expect(result).toMatch(/not valid JSON/);
		expect(result).not.toContain(canary);
	});

	it.each([
		["blank input", "\n\t "],
		["slash command", "\n  /restart"],
		["shell command", "\t!!echo test"],
		["Python command", " $$ print('test')"],
		["side question command", " ? Do a separate task"],
	])("refuses %s", async (_name, prompt) => {
		await expect(readCompanionStart(startBody({ prompt }))).rejects.toThrow(/must contain text/);
	});

	it("keeps slash and colon characters in a qualified model ID instead of interpreting them as selectors", async () => {
		const request = { prompt: "Inspect the build", model: "fixture/org/model:tag", effort: "high" };
		await expect(readCompanionStart(startBody(request))).resolves.toEqual(request);
	});

	it.each([
		[{ model: "unqualified" }, /provider\/id/],
		[{ model: null }, /provider\/id/],
		[{ effort: "high" }, /needs an approved model/],
		[{ model: "fixture/model", effort: 1 }, /effort must be a selector/],
		[{ path: "other" }, /invalid fields/],
	] as const)("refuses a malformed launch request at the private stdin boundary: %j", async (fields, error) => {
		await expect(readCompanionStart(startBody({ prompt: "Inspect the build", ...fields }))).rejects.toThrow(error);
	});

	it("still refuses command prompts when the request names a model", async () => {
		await expect(readCompanionStart(startBody({ prompt: "/restart", model: "fixture/model" }))).rejects.toThrow(
			/command/,
		);
	});
});

describe("approved tuning starts", () => {
	const request = {
		mode: "tune" as const,
		prompt: "Inspect the host configuration",
		provider: "anthropic",
		model: "advisor/v1",
	};

	it("requires a separate, exact advisor identity and plain kickoff text", async () => {
		await expect(readCompanionTuningStart(startBody(request))).resolves.toEqual({
			prompt: request.prompt,
			tuning: { mode: request.mode, provider: request.provider, model: request.model },
		});
		await expect(readCompanionTuningStart(startBody({ ...request, model: "advisor/../other" }))).rejects.toThrow(
			/advisor/,
		);
		await expect(readCompanionTuningStart(startBody({ ...request, provider: "AIR" }))).rejects.toThrow(/outside AIR/);
		await expect(readCompanionTuningStart(startBody({ ...request, mode: "other" }))).rejects.toThrow(/valid mode/);
		await expect(readCompanionTuningStart(startBody({ ...request, prompt: "/restart" }))).rejects.toThrow(/command/);
		await expect(readCompanionTuningStart(startBody({ ...request, effort: "high" }))).rejects.toThrow(/advisor/);
	});
});

describe.skipIf(!process.getuid)("approved start receipts", () => {
	it("waits until the launcher accepts before letting a ready terminal submit", async () => {
		using temp = TempDir.createSync("omp-companion-accept-");
		let canSubmit = false;
		const acceptance = waitForCompanionStartAcceptance(temp.path()).then(() => {
			canSubmit = true;
		});
		await Promise.resolve();
		expect(canSubmit).toBe(false);
		fs.symlinkSync("accepted", temp.join("decision"));
		await acceptance;
		expect(canSubmit).toBe(true);
	});

	it("does not authorize a startup that the launcher cancelled", async () => {
		using temp = TempDir.createSync("omp-companion-cancel-");
		fs.symlinkSync("cancelled", temp.join("decision"));
		await expect(waitForCompanionStartAcceptance(temp.path())).rejects.toThrow(/did not accept/);
	});

	it("does not return a successful receipt just because the terminal became ready", async () => {
		using temp = TempDir.createSync("omp-companion-admission-");
		const { promise: exited } = Promise.withResolvers<number>();
		const result = { result: "new-session" };
		fs.writeFileSync(temp.join("report"), JSON.stringify(result));
		let received = false;
		const admission = waitForCompanionAdmission(temp.path(), result.result, { exited }).then(outcome => {
			received = true;
			return outcome;
		});
		await Promise.resolve();
		expect(received).toBe(false);
		fs.writeFileSync(temp.join("admission"), JSON.stringify(result));
		await expect(admission).resolves.toEqual(result);
	});

	it("reports a prompt refusal even if the terminal closes before the launcher reads it", async () => {
		using temp = TempDir.createSync("omp-companion-refusal-");
		const refusal = { error: "OMP did not start the approved prompt." };
		fs.writeFileSync(temp.join("admission"), JSON.stringify(refusal));
		await expect(
			waitForCompanionAdmission(temp.path(), "new-session", { exited: Promise.resolve(1) }),
		).resolves.toEqual(refusal);
	});

	it("does not report a definite refusal after acceptance when the supervisor disappears or times out", async () => {
		using temp = TempDir.createSync("omp-companion-uncertain-");
		const { promise: exited } = Promise.withResolvers<number>();
		await expect(
			waitForCompanionAdmission(temp.path(), "new-session", { exited: Promise.resolve(1) }),
		).resolves.toEqual({ uncertain: true });
		await expect(waitForCompanionAdmission(temp.path(), "new-session", { exited }, 0)).resolves.toEqual({
			uncertain: true,
		});
	});
});

describe.skipIf(!process.getuid)("Companion copy isolation", () => {
	const dirs = useTempAgentDir("omp-companion-clone-uploads-");

	async function openSource() {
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
			bucket: SessionManager.getDefaultSessionDir(dirs.cwd, undefined, storage),
			context: [dirs.dir, dirs.cwd, root, owners]
				.map(dir => {
					const stat = fs.lstatSync(dir, { bigint: true });
					return `${stat.dev}:${stat.ino}`;
				})
				.join(":"),
		};
		const { manager: source } = await prepareCompanionLaunch(ctx, { op: "new" }, storage);
		return { ctx, storage, source };
	}

	function snapshotRevision(file: string, prefix: Uint8Array): string {
		const { dev, ino } = fs.lstatSync(file, { bigint: true });
		const hash = new Bun.CryptoHasher("sha256").update(prefix).digest("hex");
		return `snapshot:${dev}:${ino}:${prefix.byteLength}:${hash}`;
	}

	function ownerDirectories(owners: string): string[] {
		return fs
			.readdirSync(owners, { withFileTypes: true })
			.filter(entry => entry.isDirectory())
			.map(entry => entry.name)
			.sort();
	}

	// Make a real concurrent writer change the journal after the copier has read
	// its first chunk, without sleeps or a race against the test runner.
	function afterFirstSnapshotRead(file: string, mutate: () => void | Promise<void>) {
		const open = fs.promises.open;
		return spyOn(fs.promises, "open").mockImplementation(async (name, flags, mode) => {
			const handle = await open(name, flags, mode);
			if (name === file && typeof flags === "number" && flags & fs.constants.O_NOFOLLOW) {
				const read = handle.read.bind(handle);
				handle.read = (async (buffer: Buffer, offset: number, length: number, position: number | null) => {
					handle.read = read;
					const result = await read(buffer, offset, length, position);
					await mutate();
					return result;
				}) as typeof handle.read;
			}
			return handle;
		});
	}

	it("clones the checkpoint during a source append and repairs the unfinished call without copying its live result", async () => {
		const { ctx, storage, source } = await openSource();
		const file = source.getSessionFile()!;
		const id = source.getSessionId();
		try {
			source.appendMessage({ role: "user", content: "x".repeat(96 * 1024), timestamp: 1 });
			await source.setSessionName("Title at checkpoint", "user");
			const toolCallId = "still-running";
			source.appendMessage({
				...makeAssistantMessage(),
				content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "echo result" } }],
				stopReason: "toolUse",
			});
			await source.flush();
			const { dev, ino, size, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
			const legacyRevision = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
			const revision = snapshotRevision(file, fs.readFileSync(file));
			const before = ownerDirectories(ctx.owners);
			const open = afterFirstSnapshotRead(file, async () => {
				source.appendMessage({
					role: "toolResult",
					toolName: "bash",
					toolCallId,
					content: [{ type: "text", text: "result appeared only on the source" }],
					isError: false,
					timestamp: 2,
				});
				await source.flush();
			});
			try {
				const { manager } = await prepareCompanionLaunch(ctx, { op: "clone", id, revision }, storage);
				try {
					expect(manager.getHeader()?.parentSession).toBe(id);
					expect(manager.getSessionName()).toBe("Title at checkpoint");
					const result = manager
						.getBranch()
						.find(entry => entry.type === "message" && entry.message.role === "toolResult");
					expect(result).toMatchObject({
						message: {
							toolCallId,
							isError: true,
							content: [{ type: "text", text: expect.stringContaining("may still be running this tool") }],
						},
					});
					expect(await Bun.file(file).text()).toContain("result appeared only on the source");
					expect(await Bun.file(manager.getSessionFile()!).text()).not.toContain(
						"result appeared only on the source",
					);
				} finally {
					await manager.close();
				}
			} finally {
				open.mockRestore();
			}
			expect(ownerDirectories(ctx.owners)).toEqual(before);
			await expect(
				prepareCompanionLaunch(ctx, { op: "clone", id, revision: legacyRevision }, storage).then(({ manager }) =>
					manager.close(),
				),
			).rejects.toThrow(/saved session changed/i);
		} finally {
			await source.close();
		}
	});

	it.each(["replacement", "truncation"] as const)(
		"refuses source %s during the snapshot copy and removes temporary data",
		async change => {
			const { ctx, storage, source } = await openSource();
			const file = source.getSessionFile()!;
			try {
				source.appendMessage({ role: "user", content: "x".repeat(96 * 1024), timestamp: 1 });
				await source.flush();
				const prefix = fs.readFileSync(file);
				const revision = snapshotRevision(file, prefix);
				const before = ownerDirectories(ctx.owners);
				const open = afterFirstSnapshotRead(file, () => {
					if (change === "replacement") {
						// Keep the opened inode intact while installing identical bytes at the approved path.
						fs.renameSync(file, `${file}.original`);
						fs.writeFileSync(file, prefix);
					} else {
						fs.truncateSync(file, 32 * 1024);
					}
				});
				try {
					await expect(
						prepareCompanionLaunch(ctx, { op: "clone", id: source.getSessionId(), revision }, storage).then(
							({ manager }) => manager.close(),
						),
					).rejects.toThrow(/saved session changed/i);
				} finally {
					open.mockRestore();
				}
				expect(fs.readdirSync(ctx.bucket).filter(name => name.endsWith(".jsonl"))).toEqual([path.basename(file)]);
				expect(ownerDirectories(ctx.owners)).toEqual(before);
			} finally {
				await source.close();
			}
		},
	);

	it.each(["bad digest", "missing final LF", "linked source", "fork", "resume"] as const)(
		"refuses a snapshot with %s without publishing a session or leaving its journal behind",
		async invalid => {
			const { ctx, storage, source } = await openSource();
			const file = source.getSessionFile()!;
			try {
				source.appendMessage({ role: "user", content: "Saved work", timestamp: 1 });
				await source.flush();
				const contents = fs.readFileSync(file);
				const prefix = invalid === "missing final LF" ? contents.subarray(0, -1) : contents;
				let revision = snapshotRevision(file, prefix);
				if (invalid === "bad digest") revision = revision.replace(/[0-9a-f]{64}$/, "0".repeat(64));
				if (invalid === "linked source") fs.linkSync(file, `${file}.link`);
				const op = invalid === "fork" || invalid === "resume" ? invalid : "clone";
				const before = ownerDirectories(ctx.owners);
				await expect(
					prepareCompanionLaunch(ctx, { op, id: source.getSessionId(), revision }, storage).then(({ manager }) =>
						manager.close(),
					),
				).rejects.toThrow(/saved session changed/i);
				expect(fs.readdirSync(ctx.bucket).filter(name => name.endsWith(".jsonl"))).toEqual([path.basename(file)]);
				expect(ownerDirectories(ctx.owners)).toEqual(before);
			} finally {
				await source.close();
			}
		},
	);

	it.each(["clone", "fork"] as const)("leaves scheduled work on the source of a Companion %s", async op => {
		const { ctx, storage, source } = await openSource();
		const id = source.getSessionId();
		const prompt = { id: 1, text: "Original only", dueAt: 2000, createdAt: 1000 };
		let closed = false;
		try {
			source.appendCustomEntry(SCHEDULED_PROMPTS_CUSTOM_TYPE, { nextId: 2, prompts: [prompt] });
			const leaf = source.appendMessage({ role: "user", content: "Saved work", timestamp: 1200 });
			const revision = (await companionJournalRevision(source))!;
			if (op === "fork") {
				await source.close();
				closed = true;
			}
			const { manager } = await prepareCompanionLaunch(ctx, { op, id, revision }, storage);
			try {
				expect(readScheduledPrompts(manager.getEntriesView()).prompts).toEqual([]);
				expect(readScheduledPrompts(manager.getBranch(leaf)).prompts).toEqual([]);
				expect(readScheduledPrompts(source.getEntriesView()).prompts).toEqual([prompt]);
			} finally {
				await manager.close();
			}
		} finally {
			if (!closed) await source.close();
		}
	});

	it.each(["clone", "fork"] as const)("copies only journaled uploads in a Companion %s", async op => {
		const { ctx, storage, source } = await openSource();
		let closed = false;
		try {
			const committed = "journaled-upload-canary";
			const removed = "removed-from-queue-canary";
			const queued = "never-journaled-upload-canary";
			const file = (name: string, text: string) => ({ name, data: Buffer.from(text).toString("base64") });
			const batch = await persistCompanionFiles(
				[file("café.txt", committed), file("removed.txt", removed)],
				source,
				name => name,
			);
			const pending = await persistCompanionFiles([file("pending.txt", queued)], source, name => name);
			const [kept, dropped] = batch.references.filter(part => typeof part !== "string" && part.type === "mention");
			const [waiting] = pending.references.filter(part => typeof part !== "string" && part.type === "mention");
			if (!kept || !dropped || !waiting) throw new Error("Expected local upload references");
			const relative = (url: string) => url.slice("local://".length);
			const richText = flattenRichText([`${COMPANION_FILE_HEADING}\n`, kept]);
			source.appendMessage({ role: "user", content: richTextToLlmText(richText), richText, timestamp: 1 });
			await source.flush();
			const sourceFile = source.getSessionFile()!;
			const revision =
				op === "clone"
					? snapshotRevision(sourceFile, fs.readFileSync(sourceFile))
					: (await companionJournalRevision(source))!;
			const originalRoot = resolveLocalRoot(source);
			const ordinary = "upload-tool-results/result.txt";
			await Bun.write(path.join(originalRoot, ordinary), "ordinary local artifact");

			const id = source.getSessionId();
			if (op === "fork") {
				await source.close();
				closed = true;
			} else {
				const richText = flattenRichText([`${COMPANION_FILE_HEADING}\n`, waiting]);
				source.appendMessage({ role: "user", content: richTextToLlmText(richText), richText, timestamp: 2 });
				await source.flush();
			}
			const sourceBeforeCopy = fs.readFileSync(sourceFile);
			const { manager: clone } = await prepareCompanionLaunch(ctx, { op, id, revision }, storage);
			try {
				const cloneRoot = resolveLocalRoot(clone);
				expect(await Bun.file(path.join(cloneRoot, relative(kept.url))).text()).toBe(committed);
				expect(await Bun.file(path.join(cloneRoot, ordinary)).text()).toBe("ordinary local artifact");
				expect(await Bun.file(path.join(cloneRoot, relative(dropped.url))).exists()).toBe(false);
				expect(fs.existsSync(path.join(cloneRoot, path.dirname(relative(waiting.url))))).toBe(false);
				expect(await Bun.file(path.join(originalRoot, relative(dropped.url))).text()).toBe(removed);
				expect(await Bun.file(path.join(originalRoot, relative(waiting.url))).text()).toBe(queued);
				expect(fs.readFileSync(sourceFile)).toEqual(sourceBeforeCopy);
			} finally {
				await clone.close();
			}
		} finally {
			if (!closed) await source.close();
		}
	});

	it("still refuses a link inside a never-journaled upload batch", async () => {
		const { ctx, storage, source } = await openSource();
		try {
			const pending = await persistCompanionFiles([{ name: "pending.txt", data: "cXVldWVk" }], source, name => name);
			const [waiting] = pending.references.filter(part => typeof part !== "string" && part.type === "mention");
			if (!waiting) throw new Error("Expected a local upload reference");
			const uploaded = path.join(resolveLocalRoot(source), waiting.url.slice("local://".length));
			fs.symlinkSync(uploaded, path.join(path.dirname(uploaded), "linked.txt"));
			await source.flush();
			const file = source.getSessionFile()!;
			const revision = snapshotRevision(file, fs.readFileSync(file));
			const before = ownerDirectories(ctx.owners);
			await expect(
				prepareCompanionLaunch(ctx, { op: "clone", id: source.getSessionId(), revision }, storage).then(
					({ manager }) => manager.close(),
				),
			).rejects.toThrow(/artifacts include a link or special file/i);
			expect(ownerDirectories(ctx.owners)).toEqual(before);
			expect(fs.readdirSync(ctx.bucket).filter(name => name.endsWith(".jsonl"))).toEqual([path.basename(file)]);
		} finally {
			await source.close();
		}
	});
});

describe.skipIf(!process.getuid)("protected Companion tuning journals", () => {
	const dirs = useTempAgentDir("omp-companion-tuning-");
	const kickoff = {
		op: "start-tuning",
		prompt: "Inspect the host configuration",
		tuning: { mode: "get_new_model", provider: "anthropic", model: "advisor/v1" },
	} as const;

	beforeEach(() => {
		spyOn(os, "homedir").mockReturnValue(fs.realpathSync(dirs.dir));
	});
	afterEach(() => {
		spyOn(os, "homedir").mockRestore();
	});

	function setup(granted = true) {
		const root = getSessionsDir();
		const owners = path.join(root, ".companion-owners");
		const cwd = path.join(os.homedir(), ".arbalest", "tuning", "target-v1");
		fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
		fs.mkdirSync(owners, { recursive: true, mode: 0o700 });
		const identity = (dir: string) => {
			const stat = fs.lstatSync(dir, { bigint: true });
			return `${stat.dev}:${stat.ino}`;
		};
		if (granted)
			fs.writeFileSync(path.join(cwd, ".companion-tuning-workspace"), `${identity(cwd)}\n`, { mode: 0o600 });
		const storage = new FileSessionStorage(root);
		const ctx = {
			omp: fs.realpathSync(process.execPath),
			profile: dirs.dir,
			profileName: undefined,
			cwd,
			root,
			owners,
			bucket: SessionManager.getDefaultSessionDir(cwd, undefined, storage),
			context: [dirs.dir, cwd, root, owners].map(identity).join(":"),
		};
		return { ctx, storage };
	}

	it("refuses normal launches anywhere in the tuning namespace and protected launches without a grant", async () => {
		const { ctx, storage } = setup(false);
		await expect(prepareCompanionLaunch(ctx, { op: "new" }, storage)).rejects.toThrow(/protected tuning session/);
		await expect(prepareCompanionLaunch(ctx, kickoff, storage)).rejects.toThrow(/workspace is unavailable/);
	});

	it.each(["fork-tuning", "clone-tuning"] as const)("keeps the approved advisor through %s and resume", async op => {
		const { ctx, storage } = setup();
		const source = await prepareCompanionLaunch(ctx, kickoff, storage);
		const id = source.manager.getSessionId();
		let closed = false;
		try {
			source.manager.appendModelChange("different/history-model");
			source.manager.appendMessage({ role: "user", content: "Saved work", timestamp: 500 });
			const revision = (await companionJournalRevision(source.manager))!;
			await expect(prepareCompanionLaunch(ctx, { op: "clone", id, revision }, storage)).rejects.toThrow(
				/protected tuning session/,
			);
			if (op === "fork-tuning") {
				await source.manager.close();
				closed = true;
			}
			const copy = await prepareCompanionLaunch(ctx, { op, id, revision }, storage);
			const copiedId = copy.manager.getSessionId();
			let copiedRevision: string;
			try {
				expect(copiedId).not.toBe(id);
				copiedRevision = (await companionJournalRevision(copy.manager))!;
			} finally {
				await copy.manager.close();
			}
			const resumed = await prepareCompanionLaunch(
				ctx,
				{ op: "resume-tuning", id: copiedId, revision: copiedRevision },
				storage,
			);
			try {
				expect(resumed.tuning).toMatchObject({ ...kickoff.tuning, id: copiedId });
			} finally {
				await resumed.manager.close();
			}
		} finally {
			if (!closed) await source.manager.close();
		}
	});

	it("refuses a supervisor restart when the saved advisor changes, even if the new advisor is valid", async () => {
		const { ctx, storage } = setup();
		const { manager, tuning } = await prepareCompanionLaunch(ctx, kickoff, storage);
		if (!tuning) {
			await manager.close();
			throw new Error("Expected a protected tuning identity");
		}
		await manager.close();
		const notice = {
			op: "restart-tuning",
			id: tuning.id,
			file: tuning.file,
			timestamp: tuning.timestamp,
			prompt: kickoff.prompt,
		} as const;
		expect(() => companionRestartRequest({ ...notice, op: "restart" }, tuning)).toThrow(/approved managed session/);
		expect(() => companionRestartRequest({ ...notice, id: "different-session" }, tuning)).toThrow(
			/approved managed session/,
		);
		const restart = companionRestartRequest(notice, tuning);
		expect(restart).not.toHaveProperty("prompt");
		const reopened = await prepareCompanionLaunch(ctx, restart, storage);
		try {
			expect(reopened.tuning).toMatchObject(kickoff.tuning);
		} finally {
			await reopened.manager.close();
		}

		const record = path.join(ctx.owners, `tuning-${tuning.id}.json`);
		fs.chmodSync(record, 0o600);
		fs.writeFileSync(record, JSON.stringify({ ...tuning, model: "advisor/v2" }));
		fs.chmodSync(record, 0o400);
		await expect(prepareCompanionLaunch(ctx, restart, storage)).rejects.toThrow(/identity.*changed/);
	});
});

it.skipIf(!process.getuid)("rejects an upgrade if the trusted launcher moved after the first check", () => {
	using temp = TempDir.createSync("omp-companion-upgrade-");
	const dir = fs.realpathSync(temp.path());
	const running = path.join(dir, "omp-running");
	const approved = path.join(dir, "omp-approved");
	const newer = path.join(dir, "omp-newer");
	const launcher = path.join(dir, "omp");
	fs.writeFileSync(running, "", { mode: 0o700 });
	fs.writeFileSync(approved, "", { mode: 0o700 });
	fs.writeFileSync(newer, "", { mode: 0o700 });
	fs.symlinkSync(approved, launcher);

	expect(verifyCompanionUpgrade(launcher, approved)).toBe(approved);
	expect(companionRestartExecutable(running, launcher, approved)).toBe(approved);
	expect(companionRestartExecutable(running, launcher)).toBe(running);
	expect(() => verifyCompanionUpgrade(launcher, launcher)).toThrow(/does not match the approved launcher/);
	expect(() => verifyCompanionUpgrade(undefined, approved)).toThrow(/does not match the approved launcher/);

	fs.unlinkSync(launcher);
	fs.symlinkSync(newer, launcher);
	expect(() => verifyCompanionUpgrade(launcher, approved)).toThrow(/does not match the approved launcher/);
	expect(companionRestartExecutable(running, launcher, approved)).toBe(running);
	fs.unlinkSync(running);
	// Neither a stale upgrade nor a plain restart may execute the removed path.
	expect(companionRestartExecutable(running, launcher, approved)).toBe(newer);
	expect(companionRestartExecutable(running, launcher)).toBe(newer);
	// Even if the former running path comes back as a link, it is not the old executable.
	fs.symlinkSync(approved, running);
	expect(companionRestartExecutable(running, launcher)).toBe(newer);
	fs.unlinkSync(launcher);
	expect(() => companionRestartExecutable(running, launcher, approved)).toThrow(/approved launcher are unavailable/);
});
