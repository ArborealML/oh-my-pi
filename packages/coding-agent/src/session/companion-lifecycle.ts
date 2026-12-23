import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import {
	CONFIG_DIR_NAME,
	getActiveProfile,
	getAgentDir,
	getProfileRootDir,
	getSessionsDir,
	profileOwningPath,
	setAgentDir,
	setProfile,
	setProjectDir,
} from "@oh-my-pi/pi-utils/dirs";
import { ownershipRoot, reserveOwner } from "./companion-ownership";
import type { SessionHeader } from "./session-entries";
import type { SessionManager } from "./session-manager";
import type { FileSessionStorage } from "./session-storage";

const CONTROL = "--companion-lifecycle";
const LAUNCH_TIMEOUT = 15_000;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const REVISION = /^\d+:\d+:\d+:-?\d+:-?\d+$/;
const OWNER_DIR = ".companion-owners";

type Request = { op: "new" } | { op: "resume" | "fork" | "archive" | "delete"; id: string; revision: string };
type LaunchRequest = Extract<Request, { op: "new" }> | (Extract<Request, { id: string }> & { op: "resume" | "fork" });
type Result = { result: string } | { error: string };

interface Config {
	omp: string;
	profile: string;
	profileName: string | undefined;
	cwd: string;
	root: string;
	context: string;
}

interface BoundConfig extends Config {
	owners: string;
}

interface Context extends BoundConfig {
	bucket: string;
}

class LifecycleRefused extends Error {}

interface Handoff {
	config: Config;
	request: LaunchRequest;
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

function configFromEnv(): Config {
	const required = (key: string) => {
		const value = process.env[key];
		if (!value || !path.isAbsolute(value)) throw new Error(`Set ${key} to an absolute path`);
		return value;
	};
	const profile = required("OMP_COMPANION_MANAGED_PROFILE");
	return {
		omp: required("OMP_COMPANION_MANAGED_OMP"),
		profile,
		profileName: profileOwningPath(profile) ?? getActiveProfile(),
		cwd: required("OMP_COMPANION_MANAGED_CWD"),
		root: required("OMP_COMPANION_MANAGED_SESSIONS"),
		context: process.env.OMP_COMPANION_MANAGED_CONTEXT ?? "",
	};
}

function validateContext(config: Config, activate = false): BoundConfig {
	const { omp, profile, profileName, cwd, root, context } = config;
	if (fs.realpathSync(process.execPath) !== omp) throw new Error("Use the configured built OMP executable");
	const defaults = [path.join(getProfileRootDir(undefined), "agent"), path.join(homedir(), CONFIG_DIR_NAME, "agent")];
	if (defaults.some(dir => dir === profile || (fs.existsSync(dir) && fs.realpathSync(dir) === profile))) {
		throw new Error("The default OMP profile cannot be managed by Companion");
	}
	const owners = ownershipRoot(root);
	if (!owners) throw new Error("The OMP profile has not opted in to durable ownership");
	const identities = [profile, cwd, root, owners].map(dir => {
		const stat = canonicalDirectory(dir);
		if (dir !== cwd && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o022n) !== 0n)) {
			throw new Error("The managed profile and ownership directory must be writable only by the host account");
		}
		return `${stat.dev}:${stat.ino}`;
	});
	if (identities.join(":") !== context)
		throw new Error("The managed profile or project changed; restart the hub after reviewing the host configuration");
	if (activate) {
		if (profileName) setProfile(profileName);
		else setAgentDir(profile);
	}
	if (getActiveProfile() !== profileName || getAgentDir() !== profile || getSessionsDir() !== root) {
		throw new Error("OMP session storage does not match the hub's approved profile");
	}
	return { ...config, owners };
}

// Session imports can load the profile's .env on first use. Do not load them
// until the host-approved profile and project have been validated and applied.
async function sessionContext(config: BoundConfig): Promise<Context> {
	const { sessionDirForCwd } = await import("./session-paths");
	const bucket = sessionDirForCwd(config.cwd, config.root);
	if (fs.lstatSync(bucket, { throwIfNoEntry: false })) canonicalDirectory(bucket);
	return { ...config, bucket };
}

function parseRequest(op: string | undefined, id: string | undefined, revision: string | undefined): Request {
	if (op === "new" && id === "" && revision === "") return { op };
	if (
		(op === "resume" || op === "fork" || op === "archive" || op === "delete") &&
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
	return req.op === "new" || req.op === "resume" || req.op === "fork";
}

interface Target {
	file: string;
	header: SessionHeader;
}

function requireRevision(ctx: Context, req: Extract<Request, { id: string }>, file: string): void {
	const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (
		!stat?.isFile() ||
		stat.nlink !== 1n ||
		path.dirname(file) !== ctx.bucket ||
		fs.realpathSync(file) !== file ||
		fileRevision(stat) !== req.revision
	) {
		throw new LifecycleRefused("The saved session changed; refresh before retrying");
	}
}

async function resolveTarget(ctx: Context, req: Extract<Request, { id: string }>): Promise<Target> {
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

function copyArtifacts(from: string, to: string): void {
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
	});
}

async function removeSaved(
	ctx: Context,
	req: Extract<Request, { id: string }>,
	storage: FileSessionStorage,
): Promise<void> {
	const initial = await resolveTarget(ctx, req);
	const verify = async () => {
		validateContext(ctx);
		const target = await resolveTarget(ctx, req);
		if (target.file !== initial.file)
			throw new LifecycleRefused("The saved session changed; refresh before retrying");
	};
	if (req.op === "delete") {
		await storage.deleteSessionWithArtifacts(initial.file, { verify });
		return;
	}

	using reservation = reserveOwner(ctx.owners, req.id);
	if (!reservation) throw new Error("Close the managed session before archiving it");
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
	req: LaunchRequest,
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

	const initial = await resolveTarget(ctx, req);
	const release = storage.claimSession(req.id, initial.file, {
		draftCwd: ctx.cwd,
		draftDirectories: [],
		requireExisting: true,
	});
	if (!release) throw new LifecycleRefused("The managed session is in use; open its terminal instead");
	try {
		validateContext(ctx);
		const target = await resolveTarget(ctx, req);
		if (target.file !== initial.file)
			throw new LifecycleRefused("The saved session changed; refresh before retrying");
		// Transfer imports session settings, which must see the bound profile.
		const { appendTransferNotice, lastSessionTransfer } = await import("./session-transfer");
		if (req.op === "resume") {
			const manager = await SessionManager.open(target.file, ctx.bucket, storage, {
				initialCwd: ctx.cwd,
				throwIfMissing: true,
				suppressBreadcrumb: true,
			});
			try {
				if (manager.getSessionId() !== req.id || manager.getCwd() !== ctx.cwd || manager.isOwnedElsewhere()) {
					throw new Error("Could not acquire the exact managed session");
				}
				requireRevision(ctx, req, target.file);
				if (lastSessionTransfer(manager.getEntries())?.kind === "departed") {
					throw new LifecycleRefused("This session moved away. Choose Fork to continue in a new session.");
				}
				return { manager };
			} catch (error) {
				await manager.close();
				throw error;
			}
		}

		const id = mintSessionId();
		const timestamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
		const file = path.join(ctx.bucket, `${timestamp}_${id}.jsonl`);
		const releaseFork = storage.claimSession(id, file, { draftCwd: ctx.cwd, draftDirectories: [] });
		if (!releaseFork) throw new Error("Could not reserve the fork identity");
		try {
			if (
				fs.lstatSync(file, { throwIfNoEntry: false }) ||
				fs.lstatSync(file.slice(0, -6), { throwIfNoEntry: false })
			) {
				throw new Error("The fork destination already exists");
			}
			try {
				copyArtifacts(target.file, file);
				requireRevision(ctx, req, target.file);
				const manager = await SessionManager.forkFrom(target.file, ctx.cwd, ctx.bucket, storage, {
					copyArtifacts: false,
					sessionFile: file,
					sessionId: id,
					suppressBreadcrumb: true,
					repairInterruptedTail: true,
				});
				try {
					const marker = lastSessionTransfer(manager.getEntries());
					if (marker?.kind === "departed") {
						await appendTransferNotice(manager, { kind: "forked", source: target.file, to: marker.to });
					}
					return { manager, initialRevision: fileRevision(fs.lstatSync(file, { bigint: true })) };
				} catch (error) {
					await manager.close();
					throw error;
				}
			} catch (error) {
				if (!fs.lstatSync(file, { throwIfNoEntry: false }))
					fs.rmSync(file.slice(0, -6), { recursive: true, force: true });
				throw error;
			}
		} finally {
			releaseFork();
		}
	} finally {
		release();
	}
}

function reportToLauncher(dir: string, result: Result): void {
	const staged = path.join(dir, "report.tmp");
	try {
		fs.writeFileSync(staged, JSON.stringify(result), { mode: 0o600, flag: "wx" });
		fs.renameSync(staged, path.join(dir, "report"));
	} catch (error) {
		// Losing the hub or launcher is not permission to stop a terminal that
		// already owns a session. The hub will reconcile on its next connection.
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
}

async function terminal(handoffPath: string, bootstrap: () => Promise<void>): Promise<void> {
	const dir = path.dirname(handoffPath);
	canonicalDirectory(dir, true);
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
	const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8")) as Handoff;
	fs.unlinkSync(handoffPath);
	let prepared: Prepared | undefined;
	let ready = false;
	const { request } = handoff;
	let storage: FileSessionStorage | undefined;
	try {
		const config = validateContext(handoff.config, true);
		if (
			path.dirname(dir) !== path.join(config.owners, "runtime") ||
			process.cwd() !== config.cwd ||
			!process.stdin.isTTY ||
			!process.stdout.isTTY
		)
			throw new Error("OMP did not start in the approved terminal");
		setProjectDir(config.cwd);
		process.env.OMP_BRIDGE_TOKEN = handoff.bridgeToken;
		if (handoff.hubPort === undefined) delete process.env.OMP_HUB_PORT;
		else process.env.OMP_HUB_PORT = handoff.hubPort;
		// Storage and CLI modules load the active profile's settings.
		const [ctx, { FileSessionStorage }] = await Promise.all([sessionContext(config), import("./session-storage")]);
		storage = new FileSessionStorage(ctx.root);
		prepared = await prepareCompanionLaunch(ctx, request, storage);
		const { manager } = prepared;
		const sessionId = manager.getSessionId();
		validateContext(ctx);
		await bootstrap();
		// Keep the interactive graph out of check, archive and delete.
		const [{ runRootCommand }, { parseArgs }] = await Promise.all([import("../main"), import("../cli/args")]);
		// Interactive restart/resume must not replay the consumed private handoff.
		process.argv.splice(2);
		await runRootCommand(parseArgs([]), [], {
			companionLaunch: {
				manager,
				resumed: request.op !== "new",
				ready: actual => {
					validateContext(ctx);
					if (
						actual !== manager ||
						actual.getSessionId() !== sessionId ||
						actual.getCwd() !== ctx.cwd ||
						actual.getAdditionalDirectories().length !== 0 ||
						actual.isOwnedElsewhere()
					) {
						throw new Error("OMP did not start the exact approved session");
					}
					ready = true;
					reportToLauncher(dir, { result: sessionId });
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
			// Discard only a new or forked journal that startup did not touch.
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
		reportToLauncher(dir, {
			error:
				error instanceof LifecycleRefused
					? error.message
					: "Managed OMP startup failed; check the host terminal and refresh sessions",
		});
		throw error;
	}
}

function tmuxPath(): string {
	const tmux = Bun.which("tmux");
	if (!tmux || !path.isAbsolute(tmux)) throw new Error("Install tmux on the host to manage Companion terminals");
	return fs.realpathSync(tmux);
}

async function launch(ctx: Context, request: LaunchRequest, tmux: string): Promise<string> {
	const bridgeToken = process.env.OMP_BRIDGE_TOKEN;
	if (!bridgeToken) throw new Error("The managed OMP terminal has no hub bridge credential");
	const runtime = privateDirectory(path.join(ctx.owners, "runtime"));
	const dir = fs.mkdtempSync(path.join(runtime, "launch-"));
	const requestPath = path.join(dir, "request");
	const pane = `companion-${path.basename(dir)}`;
	const socket = path.join(runtime, "tmux.sock");
	try {
		fs.writeFileSync(
			requestPath,
			JSON.stringify({ config: ctx, request, bridgeToken, hubPort: process.env.OMP_HUB_PORT } satisfies Handoff),
			{
				mode: 0o600,
				flag: "wx",
			},
		);
		const env = { ...process.env };
		delete env.OMP_BRIDGE_TOKEN;
		delete env.OMP_HUB_TOKEN;
		delete env.TMUX;
		delete env.TMUX_PANE;
		// Multiple command arguments make tmux exec OMP directly (no shell).
		const start = Bun.spawnSync({
			cmd: [
				tmux,
				"-S",
				socket,
				"-f",
				"/dev/null",
				"new-session",
				"-d",
				"-s",
				pane,
				"-c",
				ctx.cwd,
				"--",
				ctx.omp,
				CONTROL,
				"terminal",
				requestPath,
			],
			env,
			stdout: "ignore",
			stderr: "pipe",
			timeout: 5_000,
		});
		if (start.exitCode !== 0)
			throw new Error("Could not start the managed tmux terminal; check the host socket and tmux installation");
		const report = path.join(dir, "report");
		const deadline = performance.now() + LAUNCH_TIMEOUT;
		while (performance.now() < deadline) {
			if (fs.existsSync(report)) {
				const result = JSON.parse(fs.readFileSync(report, "utf8")) as Result;
				if ("error" in result) throw new Error(result.error);
				return result.result;
			}
			await Bun.sleep(100);
		}
		throw new Error(`OMP did not confirm startup; check tmux session ${pane} and refresh before retrying`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** Private built-CLI entry. Only the host supplies executable, profile, cwd and credentials. */
export async function runCompanionLifecycle(args: string[], bootstrap: () => Promise<void>): Promise<void> {
	if (args[0] === "terminal" && args.length === 2 && args[1]) {
		await terminal(args[1], bootstrap);
		return;
	}
	try {
		const check = args.length === 1 && args[0] === "check";
		if (!check && args.length !== 3) throw new Error("Invalid managed session request");
		const request = check ? undefined : parseRequest(args[0], args[1], args[2]);
		const tmux = request && isLaunch(request) ? tmuxPath() : undefined;
		const config = validateContext(configFromEnv(), true);
		setProjectDir(config.cwd);
		const ctx = await sessionContext(config);
		let result = "";
		if (!request) result = ctx.bucket;
		else if (isLaunch(request)) result = await launch(ctx, request, tmux!);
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
