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
import { ownershipRoot } from "./companion-ownership";
import type { SessionHeader } from "./session-entries";
import type { SessionManager } from "./session-manager";
import type { FileSessionStorage } from "./session-storage";

const CONTROL = "--companion-lifecycle";
const LAUNCH_TIMEOUT = 15_000;
const STARTUP_STOP_GRACE = 1_000;
const POLL_MS = 50;
const STARTUP_FAILED = "Managed OMP startup failed. Check the host configuration.";
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const REVISION = /^\d+:\d+:\d+:-?\d+:-?\d+$/;
const OWNER_DIR = ".companion-owners";

type Request = { op: "new" } | { op: "resume" | "fork" | "archive" | "delete"; id: string; revision: string };
type LaunchRequest = Extract<Request, { op: "new" }> | (Extract<Request, { id: string }> & { op: "resume" | "fork" });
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

function requireRevision(ctx: SelectionContext, req: Extract<Request, { id: string }>, file: string): void {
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
					if (!entry.isFile() && !entry.isDirectory())
						throw new LifecycleRefused("The original session artifacts include a link or special file.");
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

	const source = ctx.source ?? ctx;
	const initial = await resolveTarget(source, req);
	const release = ctx.source
		? undefined
		: storage.claimSession(req.id, initial.file, {
				draftCwd: ctx.cwd,
				draftDirectories: [],
				requireExisting: true,
			});
	if (!ctx.source && !release) throw new LifecycleRefused("The managed session is in use; open its terminal instead");
	try {
		validateContext(ctx);
		const target = await resolveTarget(source, req);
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

		fs.mkdirSync(ctx.bucket, { recursive: true });
		canonicalDirectory(ctx.bucket);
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
				copyArtifacts(target.file, file, !!ctx.source);
				requireRevision(source, req, target.file);
				const manager = await SessionManager.forkFrom(target.file, ctx.cwd, ctx.bucket, storage, {
					copyArtifacts: false,
					sessionFile: file,
					sessionId: id,
					suppressBreadcrumb: true,
					repairInterruptedTail: true,
					verifySource: () => {
						validateContext(ctx);
						requireRevision(source, req, target.file);
					},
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
		release?.();
	}
}

function reportToLauncher(dir: string, result: Result): void {
	const staged = path.join(dir, `report-${process.pid}.tmp`);
	try {
		fs.writeFileSync(staged, JSON.stringify(result), { mode: 0o600, flag: "wx" });
		fs.renameSync(staged, path.join(dir, "report"));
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
	let prepared: Prepared | undefined;
	let ready = false;
	const { request } = handoff;
	let storage: FileSessionStorage | undefined;
	try {
		const config = validateContext(handoff.config, true);
		if (config.forkSource && request.op !== "fork") throw new Error("A source store requires Fork");
		requireLaunchDirectory(config, dir);
		if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("OMP did not start in the approved terminal");
		fs.unlinkSync(handoffPath);
		setProjectDir(config.cwd);
		// Storage and CLI modules load the active profile's settings.
		const [ctx, { FileSessionStorage }] = await Promise.all([sessionContext(config), import("./session-storage")]);
		storage = new FileSessionStorage(ctx.root);
		prepared = await prepareCompanionLaunch(ctx, request, storage);
		const { manager } = prepared;
		const sessionId = manager.getSessionId();
		const sessionFile = manager.getSessionFile();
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

async function supervise(dir: string): Promise<void> {
	requireLaunchDirectory(validateContext(configFromEnv(), true), dir);
	const deadline = performance.now() + LAUNCH_TIMEOUT;
	let pty: Bun.Terminal | undefined;
	let child: Bun.Subprocess | undefined;
	try {
		try {
			// This terminal has no viewer. Drain its output without keeping a transcript.
			pty = new Bun.Terminal({ cols: 100, rows: 30, data() {} });
			child = Bun.spawn([process.execPath, CONTROL, "terminal", path.join(dir, "request")], { terminal: pty });
		} catch {
			reportToLauncher(dir, { error: "OMP could not open a pseudo-terminal on the host." });
		}
		let decision = readDecision(dir);
		const report = path.join(dir, "report");
		while (!decision && performance.now() < deadline) {
			if (child && (child.exitCode !== null || child.signalCode !== null)) {
				child = undefined;
				// Preserve a precise refusal already written by the child. Replace a ready
				// report if the terminal died before the launcher had accepted it.
				const result = fs.existsSync(report) ? (JSON.parse(fs.readFileSync(report, "utf8")) as Result) : undefined;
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
		if (decision === "accepted") await child?.exited;
	} finally {
		try {
			if (child && child.exitCode === null && child.signalCode === null) {
				child.kill("SIGTERM");
				if ((await Promise.race([child.exited, Bun.sleep(STARTUP_STOP_GRACE).then(() => null)])) === null) {
					child.kill("SIGKILL");
					await child.exited;
				}
			}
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
		fs.writeFileSync(
			path.join(dir, "request"),
			JSON.stringify({ config: ctx, request, bridgeToken, hubPort: process.env.OMP_HUB_PORT } satisfies Handoff),
			{ mode: 0o600, flag: "wx" },
		);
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
				const timer = setTimeout(grace.resolve, STARTUP_STOP_GRACE + 1_000).unref();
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
	if (args.length === 2 && args[1]) {
		if (args[0] === "supervise") return supervise(args[1]);
		if (args[0] === "terminal") return terminal(args[1], bootstrap);
	}
	try {
		const check = args.length === 1 && args[0] === "check";
		if (!check && args.length !== 3) throw new Error("Invalid managed session request");
		const request = check ? undefined : parseRequest(args[0], args[1], args[2]);
		const configured = configFromEnv();
		if (configured.forkSource && request?.op !== "fork") throw new Error("A source store requires Fork");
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
