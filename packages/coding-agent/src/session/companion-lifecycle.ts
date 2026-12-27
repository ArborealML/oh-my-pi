import * as fs from "node:fs";
import * as path from "node:path";
import {
	getActiveProfile,
	getAgentDir,
	getCompanionSessionsDir,
	getProfileSessionsDir,
	getSessionsDir,
	profileOwningPath,
	setAgentDir,
	setCompanionSessionsScope,
	setProfile,
	setProjectDir,
} from "@oh-my-pi/pi-utils/dirs";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { peekFileEnds, peekFileSync } from "@oh-my-pi/pi-utils/peek-file";
import { readJsonl } from "@oh-my-pi/pi-utils/stream";
import { ownerBusy, ownershipRoot } from "./companion-ownership";
import {
	type FileEntry,
	SESSION_TITLE_SLOT_BYTES,
	type SessionEntry,
	type SessionHeader,
	sessionEntryLeafId,
} from "./session-entries";
import type { SessionManager } from "./session-manager";
import type { FileSessionStorage } from "./session-storage";
import { parseTitleSlotLine } from "./session-title-slot";

const CONTROL = "--companion-lifecycle";
const LAUNCH_TIMEOUT = 15_000;
const STOP_GRACE = 1_000;
const RESTART_GRACE = 5_000;
const POLL_MS = 50;
const STARTUP_FAILED = "Managed OMP startup failed. Check the host configuration.";
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const REVISION = /^\d+:\d+:\d+:-?\d+:-?\d+$/;
const OWNER_DIR = ".companion-owners";

type CopyOperation = "fork" | "clone";
type Request = { op: "new" } | { op: "resume" | CopyOperation | "archive" | "delete"; id: string; revision: string };
type LaunchRequest =
	| Extract<Request, { op: "new" }>
	| (Extract<Request, { id: string }> & { op: "resume" | CopyOperation });
type RestartRequest = { op: "restart"; id: string; file: string; timestamp: string };
type TerminalRequest = LaunchRequest | RestartRequest;
type Result = { result: string } | { error: string };
type Decision = "accepted" | "cancelled";

interface Config {
	omp: string;
	profile: string;
	profileName: string | undefined;
	cwd: string;
	root: string;
	context: string;
	forkSource?: { root: string; identity: string };
}

interface BoundConfig extends Config {
	owners: string;
}

interface SelectionContext {
	cwd: string;
	root: string;
	bucket: string;
}

interface Context extends BoundConfig, SelectionContext {
	source?: SelectionContext;
}

class LifecycleRefused extends Error {}

interface Handoff {
	config: Config;
	request: TerminalRequest;
	bridgeToken: string;
	hubPort: string | undefined;
}

function canonicalDirectory(dir: string, privateDir = false): fs.BigIntStats {
	const stat = fs.lstatSync(dir, { bigint: true });
	if (
		!stat.isDirectory() ||
		fs.realpathSync(dir) !== dir ||
		(privateDir && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o077n) !== 0n))
	) {
		throw new Error("Invalid managed session directory");
	}
	return stat;
}

function privateDirectory(dir: string): string {
	try {
		fs.mkdirSync(dir, { mode: 0o700 });
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
	}
	canonicalDirectory(dir, true);
	return dir;
}

function fileRevision(stat: fs.BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

type JournalIdentity = Pick<SessionHeader, "id" | "cwd" | "timestamp">;

interface JournalProof extends JournalIdentity {
	revision: string;
	bodyRevision: number;
	count: number;
	last: SessionEntry | undefined;
	matches: Promise<boolean>;
}

// Key by the live entries array so a proof does not keep a closed or replaced journal in memory.
const journalProofs = new WeakMap<readonly SessionEntry[], JournalProof>();

async function journalBranchMatches(
	file: string,
	size: number,
	live: JournalIdentity,
	entries: readonly SessionEntry[],
	count: number,
	isCurrent: () => boolean,
): Promise<boolean> {
	const start = await peekFileEnds(file, SESSION_TITLE_SLOT_BYTES, 1, (head, tail) => {
		if (tail[0] !== 0x0a) return undefined;
		const newline = head.indexOf(0x0a);
		if (newline !== -1 && parseTitleSlotLine(new TextDecoder().decode(head.subarray(0, newline)))) {
			return newline + 1;
		}
		return 0;
	});
	if (start === undefined || !isCurrent()) return false;

	// Match the replay records in order. Checking all records, including off-branch ones,
	// also rules out a missing ancestor or a later duplicate ID replacing that ancestor.
	// Stream the file without retaining its payloads or hydrating the live session's cold entries.
	let index = -1;
	try {
		for await (const record of readJsonl<FileEntry>(Bun.file(file).slice(start, size).stream())) {
			if (!isCurrent()) return false;
			if (index === -1) {
				if (
					record?.type !== "session" ||
					record.version === undefined ||
					!Number.isInteger(record.version) ||
					record.version < 2 || // Older journals acquire new IDs and parents on reopen.
					record.id !== live.id ||
					record.cwd !== live.cwd ||
					record.timestamp !== live.timestamp
				) {
					return false;
				}
				index = 0;
				continue;
			}
			const expected = entries[index++];
			if (
				index > count ||
				!expected?.id ||
				!record ||
				record.type === "session" ||
				record.type !== expected.type ||
				record.id !== expected.id ||
				record.parentId !== expected.parentId ||
				record.activeLeafId !== expected.activeLeafId
			) {
				return false;
			}
		}
	} catch (error) {
		if (error instanceof SyntaxError) return false;
		throw error;
	}
	return index === count && isCurrent();
}

/** Attest the journal of the current live branch without changing its leaf or taking ownership. */
export async function companionJournalRevision(manager: SessionManager): Promise<string | undefined> {
	const file = manager.getSessionFile();
	const id = manager.getSessionId();
	const cwd = manager.getCwd();
	const timestamp = manager.getHeader()?.timestamp;
	const entries = manager.getEntriesView();
	const bodyRevision = manager.bodyRevision;
	const count = entries.length;
	const last = entries.at(-1);
	const leaf = manager.getLeafId();
	const head = manager.getLeafEntry();
	if (
		!file ||
		!timestamp ||
		(last ? sessionEntryLeafId(last) : null) !== leaf ||
		(head?.id ?? null) !== leaf ||
		manager.getAdditionalDirectories().length !== 0
	) {
		return;
	}
	const sameBody = () =>
		manager.getEntriesView() === entries &&
		manager.bodyRevision === bodyRevision &&
		entries.length === count &&
		entries.at(-1) === last;
	await manager.flush();
	const before = await fs.promises.lstat(file, { bigint: true });
	if (!before.isFile() || before.nlink !== 1n || (await fs.promises.realpath(file)) !== file || !sameBody()) return;

	const revision = fileRevision(before);
	let proof = journalProofs.get(entries);
	if (
		proof?.revision !== revision ||
		proof.bodyRevision !== bodyRevision ||
		proof.count !== count ||
		proof.last !== last ||
		proof.id !== id ||
		proof.cwd !== cwd ||
		proof.timestamp !== timestamp
	) {
		// Share checks for the same snapshot. File growth alone cannot prove the old prefix is intact.
		const identity = { id, cwd, timestamp };
		const matches: Promise<boolean> = journalBranchMatches(
			file,
			Number(before.size),
			identity,
			entries,
			count,
			() => {
				return journalProofs.get(entries)?.matches === matches && sameBody();
			},
		).catch(error => {
			if (journalProofs.get(entries)?.matches === matches) journalProofs.delete(entries);
			throw error;
		});
		proof = { ...identity, revision, bodyRevision, count, last, matches };
		journalProofs.set(entries, proof);
	}
	if (!(await proof.matches)) return;

	const after = await fs.promises.lstat(file, { bigint: true });
	if (
		fileRevision(after) === revision &&
		manager.getSessionId() === id &&
		manager.getSessionFile() === file &&
		manager.getCwd() === cwd &&
		manager.getHeader()?.timestamp === timestamp &&
		manager.getAdditionalDirectories().length === 0 &&
		sameBody() &&
		manager.getLeafId() === leaf &&
		manager.getLeafEntry() === head
	) {
		return revision;
	}
}

function configFromEnv(): Config {
	const required = (key: string) => {
		const value = process.env[key];
		if (!value || !path.isAbsolute(value)) throw new Error(`Set ${key} to an absolute path`);
		return value;
	};
	const profile = required("OMP_COMPANION_MANAGED_PROFILE");
	const source = process.env.OMP_COMPANION_MANAGED_FORK_SOURCE;
	const identity = process.env.OMP_COMPANION_MANAGED_FORK_CONTEXT;
	if (
		(source !== undefined || identity !== undefined) &&
		(!source || !path.isAbsolute(source) || !/^\d+:\d+$/.test(identity ?? ""))
	) {
		throw new Error("Invalid managed fork source");
	}
	return {
		omp: required("OMP_COMPANION_MANAGED_OMP"),
		profile,
		profileName: profileOwningPath(profile),
		cwd: required("OMP_COMPANION_MANAGED_CWD"),
		root: required("OMP_COMPANION_MANAGED_SESSIONS"),
		context: process.env.OMP_COMPANION_MANAGED_CONTEXT ?? "",
		forkSource: source && identity ? { root: source, identity } : undefined,
	};
}

function validateContext(config: Config, activate = false): BoundConfig {
	const { omp, profile, profileName, cwd, root, context, forkSource } = config;
	if (fs.realpathSync(process.execPath) !== omp) throw new Error("Use the configured built OMP executable");
	if (!process.getuid) throw new Error("Managed OMP sessions are not supported on this host");
	const uid = BigInt(process.getuid());
	const owners = ownershipRoot(root);
	if (!owners) throw new Error("The managed session store has not opted in to durable ownership");
	const trustedDirectory = (dir: string) => {
		const stat = canonicalDirectory(dir);
		if (stat.uid !== uid || (stat.mode & 0o022n) !== 0n) {
			throw new Error("Managed session directories must be writable only by the host account");
		}
		return stat;
	};
	const identities = [
		trustedDirectory(profile),
		canonicalDirectory(cwd),
		trustedDirectory(root),
		trustedDirectory(owners),
	];
	if (identities.map(stat => `${stat.dev}:${stat.ino}`).join(":") !== context)
		throw new Error("The managed profile or project changed; restart the hub after reviewing the host configuration");
	const privateRoot = getCompanionSessionsDir(profile);
	if (root === privateRoot) trustedDirectory(path.dirname(privateRoot));
	if (activate) {
		setProfile(profileName);
		if (!profileName && getAgentDir() !== profile) setAgentDir(profile);
		if (root === privateRoot) setCompanionSessionsScope();
	}
	if (getActiveProfile() !== profileName || getAgentDir() !== profile || getSessionsDir() !== root) {
		throw new Error("OMP session storage does not match the hub's approved profile");
	}
	if (forkSource) {
		const stat = canonicalDirectory(forkSource.root);
		if (
			profileName !== undefined ||
			root !== privateRoot ||
			root === forkSource.root ||
			getProfileSessionsDir() !== forkSource.root ||
			`${stat.dev}:${stat.ino}` !== forkSource.identity ||
			ownershipRoot(forkSource.root)
		) {
			throw new LifecycleRefused("The original session store changed. Review the host configuration.");
		}
	}
	return { ...config, owners };
}

// Session imports can load the profile's .env on first use. Do not load them
// until the host-approved profile and project have been validated and applied.
async function sessionContext(config: BoundConfig): Promise<Context> {
	const { sessionDirForCwd } = await import("./session-paths");
	const bucket = sessionDirForCwd(config.cwd, config.root);
	if (fs.lstatSync(bucket, { throwIfNoEntry: false })) canonicalDirectory(bucket);
	const source = config.forkSource && {
		cwd: config.cwd,
		root: config.forkSource.root,
		bucket: sessionDirForCwd(config.cwd, config.forkSource.root),
	};
	if (source) canonicalDirectory(source.bucket);
	return { ...config, bucket, source };
}

function isCopy(op: string | undefined): op is CopyOperation {
	return op === "fork" || op === "clone";
}

function parseRequest(op: string | undefined, id: string | undefined, revision: string | undefined): Request {
	if (op === "new" && id === "" && revision === "") return { op };
	if (
		(op === "resume" || isCopy(op) || op === "archive" || op === "delete") &&
		id &&
		ID.test(id) &&
		revision &&
		revision.length <= 160 &&
		REVISION.test(revision)
	) {
		return { op, id, revision };
	}
	throw new Error("Invalid managed session request");
}

function isLaunch(req: Request): req is LaunchRequest {
	return req.op === "new" || req.op === "resume" || isCopy(req.op);
}

interface Target {
	file: string;
	header: SessionHeader;
}

function savedRevision(ctx: SelectionContext, file: string): string {
	const stat =
		path.dirname(file) === ctx.bucket ? fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }) : undefined;
	if (!stat?.isFile() || stat.nlink !== 1n || fs.realpathSync(file) !== file) {
		throw new LifecycleRefused("The saved session changed; refresh before retrying");
	}
	return fileRevision(stat);
}

function requireRevision(ctx: SelectionContext, req: { revision: string }, file: string): void {
	if (savedRevision(ctx, file) !== req.revision) {
		throw new LifecycleRefused("The saved session changed; refresh before retrying");
	}
}

function requireRestartHeader(ctx: SelectionContext, req: RestartRequest, header: SessionHeader | undefined): void {
	if (
		!header ||
		!ID.test(req.id) ||
		!req.file.endsWith(".jsonl") ||
		header.id !== req.id ||
		header.timestamp !== req.timestamp ||
		header.cwd !== ctx.cwd ||
		(header.additionalDirectories !== undefined &&
			(!Array.isArray(header.additionalDirectories) || header.additionalDirectories.length !== 0))
	) {
		throw new LifecycleRefused("The saved managed session identity changed");
	}
}

async function resolveTarget(ctx: SelectionContext, req: Extract<Request, { id: string }>): Promise<Target> {
	// Load only once the approved profile is active.
	const [{ readSessionHeaderPrefix }, { parseSessionFileName }] = await Promise.all([
		import("./session-header-id"),
		import("./session-listing"),
	]);
	// Look for duplicate/replaced identities across the entire profile. Do not let the
	// client choose a path, an ID prefix, or a different continuation as the fallback.
	let target: Target | undefined;
	let hasContinuation = false;
	const dirs = [ctx.root];
	for (const entry of fs.readdirSync(ctx.root, { withFileTypes: true })) {
		if (entry.isDirectory() && entry.name !== OWNER_DIR) dirs.push(path.join(ctx.root, entry.name));
	}
	for (const dir of dirs) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (!entry.name.endsWith(".jsonl")) continue;
			const file = path.join(dir, entry.name);
			const namedId = parseSessionFileName(file)?.id;
			const header = entry.isFile() ? (await readSessionHeaderPrefix(file))?.header : undefined;
			if (namedId === req.id && header?.id !== req.id)
				throw new LifecycleRefused("The saved session identity changed");
			if (!header) continue;
			if (header.continuationOf === req.id) hasContinuation = true;
			if (header.id !== req.id) continue;
			if (target || (namedId !== undefined && namedId !== req.id))
				throw new LifecycleRefused("The saved session identity is ambiguous");
			target = { file, header };
		}
	}
	if (
		!target ||
		path.dirname(target.file) !== ctx.bucket ||
		target.header.cwd !== ctx.cwd ||
		(target.header.additionalDirectories !== undefined &&
			(!Array.isArray(target.header.additionalDirectories) || target.header.additionalDirectories.length !== 0))
	) {
		throw new LifecycleRefused("The saved session is outside the approved project or no longer exists");
	}
	// Ordinary resume can follow a winning child. Remote selection is stricter:
	// any child makes the older target ambiguous, even if the child is inactive.
	if (hasContinuation) {
		throw new LifecycleRefused(
			"The conversation continued in another session; refresh and select that session explicitly",
		);
	}
	if ((req.op === "archive" || req.op === "delete") && target.header.continuationOf) {
		throw new LifecycleRefused("The session is part of a continuation chain; manage it from the host instead");
	}
	requireRevision(ctx, req, target.file);
	return target;
}

function copyArtifacts(from: string, to: string, readOnlySource = false): void {
	const source = from.slice(0, -6);
	const stat = fs.lstatSync(source, { throwIfNoEntry: false });
	if (!stat) return;
	if (!stat.isDirectory() || fs.realpathSync(source) !== source)
		throw new Error("The session artifact directory changed");
	fs.cpSync(source, to.slice(0, -6), {
		recursive: true,
		force: false,
		errorOnExist: true,
		verbatimSymlinks: true,
		filter: readOnlySource
			? file => {
					const entry = fs.lstatSync(file);
					if (
						(!entry.isFile() && !entry.isDirectory()) ||
						(entry.isFile() && entry.nlink !== 1) ||
						fs.realpathSync(file) !== file
					) {
						throw new LifecycleRefused("The original session artifacts include a link or special file.");
					}
					return true;
				}
			: undefined,
	});
}

async function removeSaved(
	ctx: Context,
	req: Extract<Request, { id: string }>,
	storage: FileSessionStorage,
): Promise<void> {
	const initial = await resolveTarget(ctx, req);
	const release = storage.claimSession(req.id, initial.file, { requireExisting: true });
	if (!release) throw new LifecycleRefused("Close the session before changing it");
	using _owner = { [Symbol.dispose]: release };
	const verify = async () => {
		validateContext(ctx);
		const target = await resolveTarget(ctx, req);
		if (target.file !== initial.file)
			throw new LifecycleRefused("The saved session changed; refresh before retrying");
	};
	if (req.op === "delete") {
		await storage.deleteSessionWithArtifacts(initial.file, { ownedSessionId: req.id, verify });
		return;
	}
	await verify();
	const base = path.basename(initial.file);
	if (fs.readdirSync(ctx.bucket).some(name => name.startsWith(`${base}.`) && name.endsWith(".bak"))) {
		throw new Error("The session has recoverable OMP backups; archive it from the host to avoid reviving a backup");
	}
	const archives = privateDirectory(path.join(ctx.owners, "archive"));
	const entry = path.join(archives, `session-${req.id}`);
	if (fs.existsSync(entry)) {
		canonicalDirectory(entry, true);
		if (fs.readdirSync(entry).some(name => name.endsWith(".jsonl"))) {
			throw new Error("An archive already holds this session identity");
		}
		// An interrupted copy never hid the original. Discard just this target's
		// incomplete archive while holding its ownership lock.
		fs.rmSync(entry, { recursive: true });
	}
	fs.mkdirSync(entry, { mode: 0o700 });
	const destination = path.join(entry, base);
	try {
		copyArtifacts(initial.file, destination);
		// Publish the transcript last. If copying fails or the process dies before
		// this rename, the original transcript and its artifacts are still intact.
		requireRevision(ctx, req, initial.file);
		fs.renameSync(initial.file, destination);
	} catch (error) {
		fs.rmSync(entry, { recursive: true, force: true });
		throw error;
	}
	try {
		fs.rmSync(initial.file.slice(0, -6), { recursive: true, force: true });
	} catch (error) {
		process.stderr.write(`Archived session; could not remove original artifact copies: ${String(error)}\n`);
	}
}

interface Prepared {
	manager: SessionManager;
	initialRevision?: string;
}

/** Prepare a launch in the approved profile before starting the interactive terminal. */
export async function prepareCompanionLaunch(
	ctx: Context,
	req: TerminalRequest,
	storage: FileSessionStorage,
): Promise<Prepared> {
	// The manager imports profile-scoped settings. Bind before loading it.
	const { mintSessionId, SessionManager } = await import("./session-manager");
	if (req.op === "new") {
		fs.mkdirSync(ctx.bucket, { recursive: true });
		canonicalDirectory(ctx.bucket);
		const manager = SessionManager.create(ctx.cwd, ctx.bucket, storage);
		if (manager.isOwnedElsewhere()) throw new Error("Could not reserve a new session identity");
		await manager.ensureOnDisk();
		return { manager, initialRevision: fileRevision(fs.lstatSync(manager.getSessionFile()!, { bigint: true })) };
	}

	const source = isCopy(req.op) ? (ctx.source ?? ctx) : ctx;
	const readOnlySource = req.op === "clone" || source !== ctx;
	const file = req.op === "restart" ? req.file : (await resolveTarget(source, req)).file;
	// Shutdown may append or atomically rewrite the journal. Pin its new revision
	// only in the replacement terminal, after the supervisor reaped the old one.
	const revision = req.op === "restart" ? savedRevision(ctx, file) : req.revision;
	const claim = () =>
		storage.claimSession(req.id, file, { draftCwd: ctx.cwd, draftDirectories: [], requireExisting: true });
	let release = readOnlySource ? undefined : claim();
	if (!release && req.op === "restart") {
		// After a forced exit the lease daemon can still be handling the old
		// connection's close. Allow it to catch up, but do not wait out a writer.
		const deadline = performance.now() + STOP_GRACE;
		while (!release && performance.now() < deadline && !ownerBusy(ctx.owners, req.id)) {
			await Bun.sleep(POLL_MS);
			requireRevision(ctx, { revision }, file);
			release = claim();
		}
	}
	if (!readOnlySource && !release)
		throw new LifecycleRefused("The managed session is in use; open its terminal instead");
	try {
		validateContext(ctx);
		if (req.op === "restart") {
			// The header reader imports environment handling; load it only after profile binding.
			const { readSessionHeaderPrefix } = await import("./session-header-id");
			requireRevision(ctx, { revision }, file);
			requireRestartHeader(ctx, req, (await readSessionHeaderPrefix(file))?.header);
		} else if ((await resolveTarget(source, req)).file !== file) {
			throw new LifecycleRefused("The saved session changed; refresh before retrying");
		}
		// Transfer imports session settings, which must see the bound profile.
		const { appendTransferNotice, lastSessionTransfer } = await import("./session-transfer");
		if (req.op === "resume" || req.op === "restart") {
			const manager = await SessionManager.open(file, ctx.bucket, storage, {
				initialCwd: ctx.cwd,
				throwIfMissing: true,
				suppressBreadcrumb: true,
			});
			try {
				if (
					manager.getSessionId() !== req.id ||
					manager.getSessionFile() !== file ||
					manager.getCwd() !== ctx.cwd ||
					manager.getAdditionalDirectories().length !== 0 ||
					manager.isOwnedElsewhere()
				) {
					throw new Error("Could not acquire the exact managed session");
				}
				requireRevision(ctx, { revision }, file);
				if (req.op === "restart") requireRestartHeader(ctx, req, manager.getHeader() ?? undefined);
				if (lastSessionTransfer(manager.getEntries())?.kind === "departed") {
					throw new LifecycleRefused("This session moved away. Choose Fork to continue in a new session.");
				}
				return { manager };
			} catch (error) {
				await manager.close();
				throw error;
			}
		}

		fs.mkdirSync(ctx.bucket, { recursive: true });
		canonicalDirectory(ctx.bucket);
		const id = mintSessionId();
		const timestamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
		const forkFile = path.join(ctx.bucket, `${timestamp}_${id}.jsonl`);
		const releaseFork = storage.claimSession(id, forkFile, { draftCwd: ctx.cwd, draftDirectories: [] });
		if (!releaseFork) throw new Error("Could not reserve the fork identity");
		try {
			if (
				fs.lstatSync(forkFile, { throwIfNoEntry: false }) ||
				fs.lstatSync(forkFile.slice(0, -6), { throwIfNoEntry: false })
			) {
				throw new Error("The fork destination already exists");
			}
			try {
				requireRevision(source, req, file);
				copyArtifacts(file, forkFile, readOnlySource);
				requireRevision(source, req, file);
				const manager = await SessionManager.forkFrom(file, ctx.cwd, ctx.bucket, storage, {
					copyArtifacts: false,
					sessionFile: forkFile,
					sessionId: id,
					suppressBreadcrumb: true,
					repairInterruptedTail: true,
					verifySource: () => {
						validateContext(ctx);
						requireRevision(source, req, file);
					},
				});
				try {
					const marker = lastSessionTransfer(manager.getEntries());
					if (marker?.kind === "departed") {
						await appendTransferNotice(manager, { kind: "forked", source: file, to: marker.to });
					}
					return { manager, initialRevision: fileRevision(fs.lstatSync(forkFile, { bigint: true })) };
				} catch (error) {
					await manager.close();
					throw error;
				}
			} catch (error) {
				if (!fs.lstatSync(forkFile, { throwIfNoEntry: false }))
					fs.rmSync(forkFile.slice(0, -6), { recursive: true, force: true });
				throw error;
			}
		} finally {
			releaseFork();
		}
	} finally {
		release?.();
	}
}

function publishNotice(dir: string, name: "report" | "restart", value: Result | RestartRequest): void {
	const staged = path.join(dir, `${name}-${process.pid}.tmp`);
	fs.writeFileSync(staged, JSON.stringify(value), { mode: 0o600, flag: "wx" });
	fs.renameSync(staged, path.join(dir, name));
}

function reportToLauncher(dir: string, result: Result): void {
	try {
		publishNotice(dir, "report", result);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

function requireLaunchDirectory(config: BoundConfig, dir: string): void {
	const runtime = path.join(config.owners, "runtime");
	if (
		process.cwd() !== config.cwd ||
		path.dirname(dir) !== runtime ||
		!/^launch-[a-zA-Z0-9]{6}$/.test(path.basename(dir))
	) {
		throw new Error("Invalid managed launch directory");
	}
	canonicalDirectory(runtime, true);
	canonicalDirectory(dir, true);
}

function readHandoff(handoffPath: string): Handoff {
	canonicalDirectory(path.dirname(handoffPath), true);
	const file = fs.lstatSync(handoffPath);
	if (
		path.basename(handoffPath) !== "request" ||
		!file.isFile() ||
		file.nlink !== 1 ||
		(file.mode & 0o077) !== 0 ||
		fs.realpathSync(handoffPath) !== handoffPath
	) {
		throw new Error("Invalid managed launch request");
	}
	return JSON.parse(fs.readFileSync(handoffPath, "utf8")) as Handoff;
}

function writeHandoff(dir: string, handoff: Handoff): void {
	fs.writeFileSync(path.join(dir, "request"), JSON.stringify(handoff), { mode: 0o600, flag: "wx" });
}

async function terminal(handoffPath: string, bootstrap: () => Promise<void>): Promise<void> {
	const dir = path.dirname(handoffPath);
	const handoff = readHandoff(handoffPath);
	let prepared: Prepared | undefined;
	let ready = false;
	const { request } = handoff;
	let storage: FileSessionStorage | undefined;
	try {
		const config = validateContext(handoff.config, true);
		if (config.forkSource && !isCopy(request.op)) throw new Error("A source store requires Fork or Clone");
		requireLaunchDirectory(config, dir);
		if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("OMP did not start in the approved terminal");
		fs.unlinkSync(handoffPath);
		setProjectDir(config.cwd);
		// Storage, lease and header modules can load the profile's environment;
		// only import them after approving and activating the profile.
		const [ctx, { FileSessionStorage }, { localLeaseHeld }, { sessionHeaderFromPrefix }] = await Promise.all([
			sessionContext(config),
			import("./session-storage"),
			import("./lease-client"),
			import("./session-header-id"),
		]);
		storage = new FileSessionStorage(ctx.root);
		prepared = await prepareCompanionLaunch(ctx, request, storage);
		const { manager } = prepared;
		const sessionId = manager.getSessionId();
		const sessionFile = manager.getSessionFile();
		const timestamp = manager.getHeader()?.timestamp;
		let restartArmed = false;
		const matches = (actual: SessionManager) =>
			actual === manager &&
			actual.getSessionId() === sessionId &&
			actual.getSessionFile() === sessionFile &&
			actual.getCwd() === ctx.cwd &&
			actual.getAdditionalDirectories().length === 0 &&
			!actual.isOwnedElsewhere();
		validateContext(ctx);
		await bootstrap();
		// Keep the interactive graph out of check, archive and delete.
		const [{ runRootCommand }, { parseArgs }] = await Promise.all([import("../main"), import("../cli/args")]);
		// An interactive restart or nested OMP must not replay or inherit the private launch.
		process.argv.splice(2);
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("OMP_COMPANION_MANAGED_") || key === "OMP_BRIDGE_TOKEN" || key === "OMP_HUB_TOKEN") {
				delete process.env[key];
			}
		}
		await runRootCommand(parseArgs([]), [], {
			companionLaunch: {
				manager,
				resumed: request.op !== "new",
				bridge: { token: handoff.bridgeToken, port: handoff.hubPort },
				matches,
				ready: actual => {
					validateContext(ctx);
					if (!matches(actual)) throw new Error("OMP did not start the exact approved session");
					reportToLauncher(dir, { result: sessionId });
					ready = true;
				},
				restart: actual => {
					// A launched copy is independent of its original source store.
					requireLaunchDirectory(validateContext({ ...config, forkSource: undefined }), dir);
					if (
						!ready ||
						!sessionFile ||
						!timestamp ||
						!matches(actual) ||
						!localLeaseHeld(ctx.root, `session:${sessionId}`)
					) {
						throw new LifecycleRefused("OMP no longer owns the exact managed session");
					}
					if (restartArmed) return;
					const restart = { op: "restart", id: sessionId, file: sessionFile, timestamp } satisfies RestartRequest;
					const revision = savedRevision(ctx, sessionFile);
					const header = peekFileSync(sessionFile, 1024 * 1024, sessionHeaderFromPrefix)?.header;
					requireRestartHeader(ctx, restart, header);
					requireRevision(ctx, { revision }, sessionFile);
					publishNotice(dir, "restart", restart);
					restartArmed = true;
				},
			},
		});
		if (!ready) throw new Error("The terminal exited before the managed session was ready");
	} catch (error) {
		if (ready) throw error;
		try {
			const manager = prepared?.manager;
			await manager?.close();
			const file = manager?.getSessionFile();
			const initialRevision = prepared?.initialRevision;
			// Discard only a new or copied journal that startup did not touch.
			// Preserve useful startup writes and any newly attached owner.
			if (file && initialRevision && storage) {
				const unchanged = () => {
					const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
					if (!current?.isFile() || fileRevision(current) !== initialRevision)
						throw new Error("Session changed during startup");
				};
				unchanged();
				await storage.deleteSessionWithArtifacts(file, { verify: unchanged });
			}
		} catch (rollback) {
			process.stderr.write(
				`Could not roll back failed managed launch; saved session retained: ${String(rollback)}\n`,
			);
		}
		reportToLauncher(dir, { error: error instanceof LifecycleRefused ? error.message : STARTUP_FAILED });
		throw error;
	}
}

/** The launcher and supervisor race to settle startup. A decision is atomic and cannot be changed. */
function decide(dir: string, decision: Decision): boolean {
	try {
		fs.symlinkSync(decision, path.join(dir, "decision"));
		return true;
	} catch (error) {
		if (isEnoent(error) || (error instanceof Error && "code" in error && error.code === "EEXIST")) return false;
		throw error;
	}
}

function readDecision(dir: string): Decision | undefined {
	try {
		const decision = fs.readlinkSync(path.join(dir, "decision"));
		if (decision === "accepted" || decision === "cancelled") return decision;
		throw new Error("Invalid managed launch decision");
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

async function waitForNotice(
	dir: string,
	name: "restart" | "report",
	child: Bun.Subprocess,
	timeoutMs?: number,
): Promise<void> {
	const file = path.join(dir, name);
	if (fs.existsSync(file)) return;
	// Notices persist until consumed. Poll the one path rather than reserving
	// a file watcher per session: exhausting the host's watcher limit (EMFILE)
	// must never terminate a healthy terminal.
	const { promise, resolve } = Promise.withResolvers<void>();
	const poll = setInterval(
		() => {
			if (fs.existsSync(file)) resolve();
		},
		name === "report" ? POLL_MS : 500,
	);
	const timer = timeoutMs === undefined ? undefined : setTimeout(resolve, timeoutMs);
	try {
		await Promise.race([promise, child.exited]);
	} finally {
		clearInterval(poll);
		clearTimeout(timer);
	}
}

async function exitWithin(child: Bun.Subprocess, timeoutMs: number): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<false>();
	const timer = setTimeout(() => resolve(false), timeoutMs);
	try {
		return (await Promise.race([child.exited, promise])) !== false;
	} finally {
		clearTimeout(timer);
	}
}

async function stopChild(child: Bun.Subprocess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	if (!(await exitWithin(child, STOP_GRACE))) {
		child.kill("SIGKILL");
		await child.exited;
	}
}

function readNotice<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

async function supervise(dir: string): Promise<void> {
	requireLaunchDirectory(validateContext(configFromEnv(), true), dir);
	const deadline = performance.now() + LAUNCH_TIMEOUT;
	const requestPath = path.join(dir, "request");
	const report = path.join(dir, "report");
	const restartPath = path.join(dir, "restart");
	let pty: Bun.Terminal | undefined;
	let child: Bun.Subprocess | undefined;
	const startTerminal = () => {
		// This terminal has no viewer. Drain its output without keeping a transcript.
		pty = new Bun.Terminal({ cols: 100, rows: 30, data() {} });
		return Bun.spawn([process.execPath, CONTROL, "terminal", requestPath], { terminal: pty });
	};
	try {
		const handoff = readHandoff(requestPath);
		const restartConfig = { ...handoff.config, forkSource: undefined };
		try {
			child = startTerminal();
		} catch {
			reportToLauncher(dir, { error: "OMP could not open a pseudo-terminal on the host." });
		}
		let decision = readDecision(dir);
		while (!decision && performance.now() < deadline) {
			if (child && (child.exitCode !== null || child.signalCode !== null)) {
				child = undefined;
				// Preserve a precise refusal already written by the child. Replace a ready
				// report if the terminal died before the launcher had accepted it.
				const result = readNotice<Result>(report);
				if (!result || "result" in result) reportToLauncher(dir, { error: STARTUP_FAILED });
			}
			await Bun.sleep(POLL_MS);
			decision = readDecision(dir);
		}
		// The launcher can disappear without acknowledging a ready report.
		// Claim cancellation before stopping the exact child we started.
		if (!decision) {
			decide(dir, "cancelled");
			decision = readDecision(dir);
		}
		if (decision !== "accepted") return;
		while (child) {
			await waitForNotice(dir, "restart", child);
			const restart = readNotice<RestartRequest>(restartPath);
			if (!restart) return; // Ordinary terminal exit.
			// Give shutdown time to flush. If a dialog wedges teardown, stop
			// exactly this child, and never start the replacement before it exits.
			if (!(await exitWithin(child, RESTART_GRACE))) await stopChild(child);
			await child.exited;
			child = undefined;
			pty?.close();
			pty = undefined;
			requireLaunchDirectory(validateContext(restartConfig), dir);
			fs.unlinkSync(restartPath);
			fs.unlinkSync(report);
			writeHandoff(dir, { ...handoff, config: restartConfig, request: restart });
			child = startTerminal();
			await waitForNotice(dir, "report", child, LAUNCH_TIMEOUT);
			const replacement = readNotice<Result>(report);
			if (!replacement || !("result" in replacement) || replacement.result !== restart.id) return;
		}
	} finally {
		try {
			if (child) await stopChild(child);
		} finally {
			pty?.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
}

async function launch(ctx: Context, request: LaunchRequest): Promise<string> {
	if (typeof Bun.Terminal !== "function") throw new Error("Update OMP to a build with terminal support");
	const bridgeToken = process.env.OMP_BRIDGE_TOKEN;
	if (!bridgeToken) throw new Error("The managed OMP terminal has no hub bridge credential");
	const runtime = privateDirectory(path.join(ctx.owners, "runtime"));
	const dir = fs.mkdtempSync(path.join(runtime, "launch-"));
	let supervisor: Bun.Subprocess | undefined;
	let accepted = false;
	let exited = false;
	try {
		writeHandoff(dir, { config: ctx, request, bridgeToken, hubPort: process.env.OMP_HUB_PORT });
		const env: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color" };
		for (const key of [
			"OMP_BRIDGE_TOKEN",
			"OMP_HUB_TOKEN",
			"TMUX",
			"TMUX_PANE",
			"STY",
			"TERM_PROGRAM",
			"TERM_PROGRAM_VERSION",
			"KITTY_WINDOW_ID",
			"WEZTERM_PANE",
			"ZELLIJ",
			"ZELLIJ_PANE_ID",
		]) {
			delete env[key];
		}
		supervisor = Bun.spawn([ctx.omp, CONTROL, "supervise", dir], {
			cwd: ctx.cwd,
			env,
			detached: true,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		void supervisor.exited.then(() => {
			exited = true;
		});
		const report = path.join(dir, "report");
		const deadline = performance.now() + LAUNCH_TIMEOUT;
		do {
			try {
				const result = JSON.parse(fs.readFileSync(report, "utf8")) as Result;
				if ("error" in result) throw new Error(result.error);
				accepted = decide(dir, "accepted");
				if (!accepted) throw new Error(STARTUP_FAILED);
				return result.result;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			if (exited) throw new Error(STARTUP_FAILED);
			await Bun.sleep(POLL_MS);
		} while (performance.now() < deadline);
		throw new Error("OMP did not confirm startup in time. Check the host configuration.");
	} finally {
		if (!accepted) {
			if (!supervisor || exited) fs.rmSync(dir, { recursive: true, force: true });
			else {
				decide(dir, "cancelled");
				const grace = Promise.withResolvers<void>();
				const timer = setTimeout(grace.resolve, STOP_GRACE + 1_000).unref();
				try {
					await Promise.race([supervisor.exited, grace.promise]);
				} finally {
					clearTimeout(timer);
				}
			}
		}
		supervisor?.unref();
	}
}

/** Private built-CLI entry. Only the host supplies executable, profile, cwd and credentials. */
export async function runCompanionLifecycle(args: string[], bootstrap: () => Promise<void>): Promise<void> {
	if (args.length === 1 && args[0] === "settings") {
		// The settings branch never imports or boots the session runtime.
		const { runCompanionSettings } = await import("./companion-settings");
		return runCompanionSettings(workspace => {
			const profile = process.env.OMP_COMPANION_MANAGED_PROFILE ?? "";
			const cwd = process.env.OMP_COMPANION_MANAGED_CWD ?? "";
			const context = process.env.OMP_COMPANION_MANAGED_CONTEXT ?? "";
			if (
				!process.getuid ||
				!process.getgid ||
				!path.isAbsolute(profile) ||
				!path.isAbsolute(cwd) ||
				(workspace ? profile === cwd : profile !== cwd) ||
				process.env.PI_CODING_AGENT_DIR !== profile
			) {
				throw new Error("Invalid managed settings scope");
			}
			const uid = BigInt(process.getuid());
			const gid = BigInt(process.getgid());
			const verifyDirectories = () => {
				const profileStat = canonicalDirectory(profile);
				const cwdStat = workspace ? canonicalDirectory(cwd) : profileStat;
				const identity = `${profileStat.dev}:${profileStat.ino}:${cwdStat.dev}:${cwdStat.ino}`;
				if (
					process.cwd() !== cwd ||
					profileStat.uid !== uid ||
					(profileStat.mode & 0o022n) !== 0n ||
					cwdStat.uid !== uid ||
					(cwdStat.mode & 0o002n) !== 0n ||
					((cwdStat.mode & 0o020n) !== 0n && cwdStat.gid !== gid) ||
					context !== identity
				) {
					throw new Error("Invalid managed settings scope");
				}
			};
			verifyDirectories();
			const profileName = profileOwningPath(profile);
			if (profileName) setProfile(profileName);
			else setAgentDir(profile);
			setProjectDir(cwd);
			const verify = () => {
				verifyDirectories();
				if (getAgentDir() !== profile || process.env.PI_CODING_AGENT_DIR !== profile) {
					throw new Error("Invalid managed settings profile");
				}
			};
			verify();
			return { profile, cwd, uid, gid, context, verify };
		});
	}
	if (args.length === 2 && args[1]) {
		if (args[0] === "supervise") return supervise(args[1]);
		if (args[0] === "terminal") return terminal(args[1], bootstrap);
	}
	try {
		const check = args.length === 1 && args[0] === "check";
		if (!check && args.length !== 3) throw new Error("Invalid managed session request");
		const request = check ? undefined : parseRequest(args[0], args[1], args[2]);
		const configured = configFromEnv();
		if (configured.forkSource && !isCopy(request?.op)) throw new Error("A source store requires Fork or Clone");
		const config = validateContext(configured, true);
		setProjectDir(config.cwd);
		const ctx = await sessionContext(config);
		let result = "";
		if (!request) result = ctx.bucket;
		else if (isLaunch(request)) result = await launch(ctx, request);
		else {
			// Storage uses the already bound profile's index and history paths.
			const { FileSessionStorage } = await import("./session-storage");
			await removeSaved(ctx, request, new FileSessionStorage(ctx.root));
		}
		process.stdout.write(`${JSON.stringify({ result })}\n`);
	} catch (error) {
		const message =
			error instanceof Error && !("code" in error) ? error.message : "OMP could not complete the session operation";
		process.stdout.write(`${JSON.stringify({ error: message })}\n`);
		process.exitCode = 1;
	}
}
