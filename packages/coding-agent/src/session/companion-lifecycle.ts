import { Console } from "node:console";
import * as fs from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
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
import { bindStartupDotenvReader } from "@oh-my-pi/pi-utils/dotenv-pin";
import { isExecutable } from "@oh-my-pi/pi-utils/executable";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { peekFileEnds, peekFileSync } from "@oh-my-pi/pi-utils/peek-file";
import { ConcatSink, readJsonl } from "@oh-my-pi/pi-utils/stream";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { CompanionSettingsFiles } from "../config/companion-settings-files";
import { LOCAL_ROOT_DIR } from "./artifacts-dir-entries";
import { type JournalIdentity, journalEntryMatches, journalHeaderMatches } from "./companion-checkpoint";
import { ownerBusy, ownershipRoot } from "./companion-ownership";
import type { ProviderScope } from "./companion-provider-actions";
import { ProviderError, serveCompanionProviders } from "./companion-providers";
import {
	activateTuningAdvisor,
	hasTuningSession,
	parseTuningIdentity,
	parseTuningSession,
	readTuningSession,
	requireTuningWorkspace,
	saveTuningSession,
	type TuningIdentity,
	type TuningSession,
	tuningWorkspaceRoot,
} from "./companion-tuning";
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
const MAX_START_PROMPT_BYTES = 65_536;
// A JSON string can use six bytes to encode a single byte of prompt text.
const MAX_START_REQUEST_BYTES = MAX_START_PROMPT_BYTES * 6 + 1024;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const REVISION = /^\d+:\d+:\d+:-?\d+:-?\d+$/;
const SNAPSHOT_REVISION = /^snapshot:(\d+):(\d+):(\d+):([0-9a-f]{64})$/;
const JOURNAL_COPY_CHUNK = 64 * 1024;
const SAVED_SESSION_CHANGED = "The saved session changed; refresh before retrying";
const OWNER_DIR = ".companion-owners";
const PROVIDER_PRIVATE_ENV = ["OMP_BRIDGE_TOKEN", "OMP_HUB_TOKEN", "PI_BRIDGE_TOKEN", "PI_HUB_TOKEN"];

type CopyOperation = "fork" | "clone" | "fork-tuning" | "clone-tuning";
type SavedLaunch = "resume" | "resume-tuning" | CopyOperation;
type SavedRequest<Op = SavedLaunch | "archive" | "delete"> = { op: Op; id: string; revision: string };
type LaunchSelection = { op: "new" } | { op: "start" } | { op: "start-tuning" } | SavedRequest<SavedLaunch>;
type Request = LaunchSelection | SavedRequest<"archive" | "delete">;
type StartRequestBody = { prompt: string } & ({ model?: never; effort?: never } | { model: string; effort?: string });
type LaunchRequest =
	| { op: "new" }
	| ({ op: "start" } & StartRequestBody)
	| { op: "start-tuning"; prompt: string; tuning: TuningIdentity }
	| SavedRequest<SavedLaunch>;
type RestartIdentity = { id: string; file: string; timestamp: string; restore?: boolean };
type RestartRequest = RestartIdentity & ({ op: "restart" } | { op: "restart-tuning"; tuning: TuningSession });
type RestartNotice = RestartIdentity & { op: RestartRequest["op"]; upgrade?: string };
type TerminalRequest = LaunchRequest | RestartRequest;
type Result = { result: string } | { error: string };
type ReadyResult = { result: string; tuning?: TuningSession } | { error: string };
type LaunchResult = Result | { uncertain: true };
type NoticeName = "report" | "admission" | "restart";
type Decision = "accepted" | "cancelled";

interface Config {
	omp: string;
	launcher?: string;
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
	launchDir?: string;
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
				if (!journalHeaderMatches(record, live)) return false;
				index = 0;
				continue;
			}
			if (index >= count || !journalEntryMatches(record, entries[index++])) return false;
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
		launcher: process.env.OMP_COMPANION_LAUNCHER === undefined ? undefined : required("OMP_COMPANION_LAUNCHER"),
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
	// Attest each process at startup. A later installation may remove its old
	// executable from disk without changing the identity of the running process.
	if (activate && fs.realpathSync(process.execPath) !== omp)
		throw new Error("Use the configured built OMP executable");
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
	return op === "fork" || op === "clone" || op === "fork-tuning" || op === "clone-tuning";
}

function isTuning(op: string | undefined): boolean {
	return (
		op === "start-tuning" ||
		op === "resume-tuning" ||
		op === "fork-tuning" ||
		op === "clone-tuning" ||
		op === "restart-tuning"
	);
}

function requireOperationWorkspace(
	config: Config,
	op: Request["op"] | RestartRequest["op"] | undefined,
): string | undefined {
	const root = tuningWorkspaceRoot();
	const inNamespace = config.cwd === root || config.cwd.startsWith(root + path.sep);
	const tuning = isTuning(op);
	const administrative = op === undefined || op === "archive" || op === "delete";
	if ((!administrative && tuning !== inNamespace) || (tuning && config.forkSource)) {
		throw new LifecycleRefused("Use a protected tuning session in an approved tuning workspace.");
	}
	if (inNamespace) return requireTuningWorkspace(root, config.cwd);
}

interface JournalSnapshot {
	dev: bigint;
	ino: bigint;
	size: number;
	hash: string;
}

function parseSnapshotRevision(revision: string): JournalSnapshot | undefined {
	if (revision.length > 160) return;
	const match = SNAPSHOT_REVISION.exec(revision);
	if (!match || match[0] !== revision) return;
	const size = Number(match[3]);
	if (!Number.isSafeInteger(size) || size === 0) return;
	return { dev: BigInt(match[1]!), ino: BigInt(match[2]!), size, hash: match[4]! };
}

function parseRequest(op: string | undefined, id: string | undefined, revision: string | undefined): Request {
	if (id === "" && revision === "") {
		if (op === "new") return { op };
		if (op === "start") return { op };
		if (op === "start-tuning") return { op };
	} else if (
		id &&
		ID.test(id) &&
		revision &&
		revision.length <= 160 &&
		(REVISION.test(revision) || ((op === "clone" || op === "clone-tuning") && parseSnapshotRevision(revision)))
	) {
		if (op === "resume" || op === "resume-tuning" || isCopy(op)) return { op, id, revision };
		if (op === "archive" || op === "delete") return { op, id, revision };
	}
	throw new Error("Invalid managed session request");
}

function isLaunch(req: Request): req is LaunchSelection {
	return req.op !== "archive" && req.op !== "delete";
}

async function readStartBody(input: ReadableStream<Uint8Array>): Promise<unknown> {
	const sink = new ConcatSink();
	let bytes = 0;
	for await (const chunk of input) {
		bytes += chunk.byteLength;
		if (bytes > MAX_START_REQUEST_BYTES) throw new LifecycleRefused("The approved start request is too large");
		sink.append(chunk);
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sink.flush()));
	} catch {
		// JSON parse errors may quote the private prompt.
		throw new LifecycleRefused("The approved start request is not valid JSON");
	}
}

function requireStartPrompt(prompt: unknown): string {
	if (typeof prompt !== "string") throw new LifecycleRefused("The approved start request needs a text prompt");
	if (Buffer.byteLength(prompt) > MAX_START_PROMPT_BYTES)
		throw new LifecycleRefused("The approved start prompt exceeds 65536 UTF-8 bytes");
	const leading = prompt.trimStart();
	if (!leading || /^(?:[!/]|\${1,2}(?:\s|$)|\?(?!\?))/u.test(leading)) {
		throw new LifecycleRefused("The approved prompt must contain text and must not start with a command");
	}
	return prompt;
}

/** Read the approved start operation's private request body through EOF. */
export async function readCompanionStart(input: ReadableStream<Uint8Array>): Promise<StartRequestBody> {
	const value = await readStartBody(input);
	if (!isRecord(value) || Object.keys(value).some(key => key !== "prompt" && key !== "model" && key !== "effort")) {
		throw new LifecycleRefused("The approved start request has invalid fields.");
	}
	const prompt = requireStartPrompt(value.prompt);
	const { model, effort } = value;
	if (model === undefined) {
		if (effort !== undefined) throw new LifecycleRefused("The approved effort needs an approved model.");
		return { prompt };
	}
	if (typeof model !== "string" || !/^[^/\s]+\/\S+$/u.test(model) || /\s$/u.test(model)) {
		throw new LifecycleRefused("The approved model must use its exact provider/id.");
	}
	if (effort === undefined) return { prompt, model };
	if (typeof effort !== "string" || !effort) throw new LifecycleRefused("The approved effort must be a selector.");
	return { prompt, model, effort };
}

/** Read the protected launch's kickoff and advisor from private stdin, never argv. */
export async function readCompanionTuningStart(input: ReadableStream<Uint8Array>): Promise<{
	prompt: string;
	tuning: TuningIdentity;
}> {
	const value = await readStartBody(input);
	const tuning = parseTuningIdentity(value);
	if (!isRecord(value) || Object.keys(value).length !== 4 || !tuning) {
		throw new LifecycleRefused("The approved tuning request needs a valid mode and an advisor outside AIR.");
	}
	return { prompt: requireStartPrompt(value.prompt), tuning };
}

function canonicalExecutable(file: string | undefined): string | undefined {
	if (!file || !path.isAbsolute(file)) return;
	try {
		const canonical = fs.realpathSync(file);
		if (isExecutable(canonical)) return canonical;
	} catch {
		// A path that no longer resolves is not executable.
	}
}

/** A hub installation notice may name only the current target of the locally configured launcher. */
export function verifyCompanionUpgrade(launcher: string | undefined, executable: string): string {
	if (canonicalExecutable(launcher) === executable) return executable;
	throw new LifecycleRefused("The installed OMP executable does not match the approved launcher");
}

/** Reopen the journal even if the requested upgrade was superseded or removed. */
export function companionRestartExecutable(running: string, launcher?: string, upgrade?: string): string {
	if (upgrade === undefined && canonicalExecutable(running) === running) return running;
	const current = canonicalExecutable(launcher);
	if (upgrade !== undefined) {
		if (current === upgrade) return current;
		if (canonicalExecutable(running) === running) return running;
	}
	if (current !== undefined) return current;
	throw new LifecycleRefused(
		"OMP could not restart. The previous executable and the approved launcher are unavailable.",
	);
}

interface Target {
	file: string;
	header: SessionHeader;
}

function savedFile(ctx: SelectionContext, file: string): fs.BigIntStats {
	const stat =
		path.dirname(file) === ctx.bucket ? fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }) : undefined;
	if (!stat?.isFile() || stat.nlink !== 1n || fs.realpathSync(file) !== file) {
		throw new LifecycleRefused(SAVED_SESSION_CHANGED);
	}
	return stat;
}

function requireRevision(ctx: SelectionContext, req: { revision: string }, file: string): void {
	if (fileRevision(savedFile(ctx, file)) !== req.revision) throw new LifecycleRefused(SAVED_SESSION_CHANGED);
}

function requireSnapshotFile(stat: fs.BigIntStats, snapshot: JournalSnapshot): void {
	if (
		!stat.isFile() ||
		stat.nlink !== 1n ||
		stat.dev !== snapshot.dev ||
		stat.ino !== snapshot.ino ||
		stat.size < snapshot.size
	) {
		throw new LifecycleRefused(SAVED_SESSION_CHANGED);
	}
}

async function copyJournalSnapshot(file: string, destination: string, snapshot: JournalSnapshot): Promise<void> {
	await using input = await fs.promises.open(
		file,
		fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
	);
	requireSnapshotFile(await input.stat({ bigint: true }), snapshot);
	await using output = await fs.promises.open(destination, "wx", 0o600);
	const hash = new Bun.CryptoHasher("sha256");
	const buffer = Buffer.allocUnsafe(Math.min(JOURNAL_COPY_CHUNK, snapshot.size));
	let remaining = snapshot.size;
	while (remaining > 0) {
		const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, remaining), null);
		if (bytesRead === 0 || (bytesRead === remaining && buffer[bytesRead - 1] !== 0x0a)) {
			throw new LifecycleRefused(SAVED_SESSION_CHANGED);
		}
		hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
		for (let offset = 0; offset < bytesRead;) {
			const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, null);
			if (bytesWritten === 0) throw new Error("Could not write the clone snapshot");
			offset += bytesWritten;
		}
		remaining -= bytesRead;
	}
	if (hash.digest("hex") !== snapshot.hash) throw new LifecycleRefused(SAVED_SESSION_CHANGED);
	requireSnapshotFile(await input.stat({ bigint: true }), snapshot);
}

function matchesApprovedHeader(ctx: SelectionContext, id: string, header: SessionHeader | undefined): boolean {
	return (
		header?.id === id &&
		header.cwd === ctx.cwd &&
		(header.additionalDirectories === undefined ||
			(Array.isArray(header.additionalDirectories) && header.additionalDirectories.length === 0))
	);
}

function requireRestartHeader(ctx: SelectionContext, req: RestartIdentity, header: SessionHeader | undefined): void {
	if (
		!ID.test(req.id) ||
		!req.file.endsWith(".jsonl") ||
		!matchesApprovedHeader(ctx, req.id, header) ||
		header?.timestamp !== req.timestamp
	) {
		throw new LifecycleRefused("The saved managed session identity changed");
	}
}

async function resolveTarget(
	ctx: SelectionContext,
	req: Extract<Request, { id: string }>,
	snapshot?: JournalSnapshot,
): Promise<Target> {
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
	if (!target || path.dirname(target.file) !== ctx.bucket || !matchesApprovedHeader(ctx, req.id, target.header)) {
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
	if (snapshot) requireSnapshotFile(savedFile(ctx, target.file), snapshot);
	else requireRevision(ctx, req, target.file);
	return target;
}

// Companion puts each upload batch in a flat local/upload-<mkdtemp suffix> directory.
const UPLOAD_BATCH = /^upload-[A-Za-z0-9]{6}$/u;

function journaledUploadPaths(history: readonly SessionEntry[]): ReadonlySet<string> {
	const paths = new Set<string>();
	for (const entry of history) {
		const richText =
			entry.type === "message" && entry.message.role === "user"
				? entry.message.richText
				: entry.type === "custom_message" && entry.attribution === "user" && isRecord(entry.details)
					? entry.details.richText
					: undefined;
		if (!Array.isArray(richText)) continue;
		for (const part of richText) {
			if (!isRecord(part) || part.type !== "mention" || part.category !== "local" || typeof part.url !== "string") {
				continue;
			}
			const match = /^local:\/\/([^/]+)\/([1-9]\d*-[^/\\]+)$/u.exec(part.url);
			if (match && UPLOAD_BATCH.test(match[1])) {
				paths.add(match[1]);
				paths.add(path.join(match[1], match[2]));
			}
		}
	}
	return paths;
}

function requirePlainArtifact(file: string): fs.Stats {
	const entry = fs.lstatSync(file);
	if (
		(!entry.isFile() && !entry.isDirectory()) ||
		(entry.isFile() && entry.nlink !== 1) ||
		fs.realpathSync(file) !== file
	) {
		throw new LifecycleRefused("The original session artifacts include a link or special file.");
	}
	return entry;
}

function verifySkippedArtifacts(dir: string): void {
	for (const name of fs.readdirSync(dir)) {
		const file = path.join(dir, name);
		if (requirePlainArtifact(file).isDirectory()) verifySkippedArtifacts(file);
	}
}

function copyArtifacts(from: string, to: string, history?: readonly SessionEntry[]): void {
	const source = from.slice(0, -6);
	const stat = fs.lstatSync(source, { throwIfNoEntry: false });
	if (!stat) return;
	if (!stat.isDirectory() || fs.realpathSync(source) !== source)
		throw new Error("The session artifact directory changed");
	const local = history ? path.join(source, LOCAL_ROOT_DIR) + path.sep : "";
	const uploadPrefix = `${local}upload-`;
	let committedUploads: ReadonlySet<string> | undefined;
	fs.cpSync(source, to.slice(0, -6), {
		recursive: true,
		force: false,
		errorOnExist: true,
		verbatimSymlinks: true,
		filter: history
			? file => {
					const entry = requirePlainArtifact(file);
					if (!file.startsWith(uploadPrefix)) return true;
					const relative = file.slice(local.length);
					const separator = relative.indexOf(path.sep);
					if (separator < 0 && !entry.isDirectory()) return true;
					const batch = separator < 0 ? relative : relative.slice(0, separator);
					if (!UPLOAD_BATCH.test(batch)) return true;
					committedUploads ??= journaledUploadPaths(history);
					if (committedUploads.has(relative)) return true;
					// Skipping a batch must not bypass the read-only copy's link refusal.
					if (entry.isDirectory()) verifySkippedArtifacts(file);
					return false;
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
	tuning?: TuningSession;
}

function newPrepared(
	ctx: Context,
	manager: SessionManager,
	protection?: { workspace: string; identity: TuningIdentity },
): Prepared {
	const file = manager.getSessionFile()!;
	const initialRevision = fileRevision(fs.lstatSync(file, { bigint: true }));
	const tuning =
		protection &&
		saveTuningSession(
			ctx.owners,
			{
				id: manager.getSessionId(),
				file,
				timestamp: manager.getHeader()!.timestamp,
				workspace: protection.workspace,
			},
			protection.identity,
		);
	return { manager, initialRevision, tuning };
}

/** Prepare a launch in the approved profile before starting the interactive terminal. */
export async function prepareCompanionLaunch(
	ctx: Context,
	req: TerminalRequest,
	storage: FileSessionStorage,
): Promise<Prepared> {
	const workspace = requireOperationWorkspace(ctx, req.op);
	// The manager imports profile-scoped settings. Bind before loading it.
	const { mintSessionId, SessionManager } = await import("./session-manager");
	if (req.op === "new" || req.op === "start" || req.op === "start-tuning") {
		const identity = req.op === "start-tuning" ? parseTuningIdentity(req.tuning) : undefined;
		if (workspace && !identity) throw new LifecycleRefused("The approved tuning advisor is unavailable.");
		fs.mkdirSync(ctx.bucket, { recursive: true });
		canonicalDirectory(ctx.bucket);
		const manager = SessionManager.create(ctx.cwd, ctx.bucket, storage);
		try {
			if (manager.isOwnedElsewhere()) throw new Error("Could not reserve a new session identity");
			await manager.ensureOnDisk();
			return newPrepared(ctx, manager, workspace && identity ? { workspace, identity } : undefined);
		} catch (error) {
			await manager.close();
			throw error;
		}
	}

	const restarting = req.op === "restart" || req.op === "restart-tuning";
	const source = isCopy(req.op) ? (ctx.source ?? ctx) : ctx;
	const cloning = req.op === "clone" || req.op === "clone-tuning";
	const readOnlySource = cloning || source !== ctx;
	const snapshot = cloning ? parseSnapshotRevision(req.revision) : undefined;
	const file = restarting ? req.file : (await resolveTarget(source, req, snapshot)).file;
	// Shutdown may append or atomically rewrite the journal. Pin its new revision
	// only in the replacement terminal, after the supervisor reaped the old one.
	const revision = restarting ? fileRevision(savedFile(ctx, file)) : req.revision;
	const claim = () =>
		storage.claimSession(req.id, file, { draftCwd: ctx.cwd, draftDirectories: [], requireExisting: true });
	let release = readOnlySource ? undefined : claim();
	if (!release && restarting) {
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
		let header: SessionHeader;
		if (restarting) {
			// The header reader imports environment handling; load it only after profile binding.
			const { readSessionHeaderPrefix } = await import("./session-header-id");
			requireRevision(ctx, { revision }, file);
			const saved = (await readSessionHeaderPrefix(file))?.header;
			requireRestartHeader(ctx, req, saved);
			header = saved!;
		} else {
			const target = await resolveTarget(source, req, snapshot);
			if (target.file !== file) throw new LifecycleRefused(SAVED_SESSION_CHANGED);
			header = target.header;
		}
		if (!workspace && hasTuningSession(ctx.owners, req.id)) {
			throw new LifecycleRefused("Open this saved session in its protected tuning workspace.");
		}
		const expected = req.op === "restart-tuning" ? parseTuningSession(req.tuning) : undefined;
		if (
			req.op === "restart-tuning" &&
			(!expected ||
				expected.id !== req.id ||
				expected.file !== file ||
				expected.timestamp !== header.timestamp ||
				expected.workspace !== workspace)
		) {
			throw new LifecycleRefused("The saved tuning session identity changed before restart.");
		}
		const tuning = workspace
			? readTuningSession(ctx.owners, { id: req.id, file, timestamp: header.timestamp, workspace }, expected)
			: undefined;
		// Transfer imports session settings, which must see the bound profile.
		const { appendTransferNotice, lastSessionTransfer } = await import("./session-transfer");
		if (req.op === "resume" || req.op === "resume-tuning" || restarting) {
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
				if (restarting) requireRestartHeader(ctx, req, manager.getHeader() ?? undefined);
				if (lastSessionTransfer(manager.getEntries())?.kind === "departed") {
					throw new LifecycleRefused("This session moved away. Choose Fork to continue in a new session.");
				}
				if (tuning) readTuningSession(ctx.owners, tuning, tuning);
				return { manager, tuning };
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
				const requireSource = () => {
					if (snapshot) requireSnapshotFile(savedFile(source, file), snapshot);
					else requireRevision(source, req, file);
				};
				requireSource();
				// Keep the staged journal outside the store's lookup buckets. The
				// supervisor also removes the launch directory if it stops this terminal.
				await using staging = snapshot
					? await TempDir.create(path.join(ctx.launchDir ?? ctx.owners, "clone-snapshot-"))
					: undefined;
				const forkSource = staging?.join("source.jsonl") ?? file;
				if (snapshot) {
					await copyJournalSnapshot(file, forkSource, snapshot);
					// The header reader can load the profile's environment; defer it until profile binding.
					const { readSessionHeaderPrefix } = await import("./session-header-id");
					if (!matchesApprovedHeader(source, req.id, (await readSessionHeaderPrefix(forkSource))?.header)) {
						throw new LifecycleRefused("The saved managed session identity changed");
					}
				}
				const manager = await SessionManager.forkFrom(forkSource, ctx.cwd, ctx.bucket, storage, {
					copyArtifacts: false,
					sessionFile: forkFile,
					sessionId: id,
					suppressBreadcrumb: true,
					repairInterruptedTail: true,
					resetScheduledPrompts: true,
					verifySource: history => {
						validateContext(ctx);
						requireSource();
						if (tuning) readTuningSession(ctx.owners, tuning, tuning);
						copyArtifacts(file, forkFile, history);
						requireSource();
					},
				});
				try {
					const marker = lastSessionTransfer(manager.getEntries());
					if (marker?.kind === "departed") {
						await appendTransferNotice(manager, { kind: "forked", source: file, to: marker.to });
					}
					return newPrepared(ctx, manager, tuning && { workspace: tuning.workspace, identity: tuning });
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

function publishNotice(dir: string, name: NoticeName, value: ReadyResult | RestartNotice): void {
	const staged = path.join(dir, `${name}-${process.pid}.tmp`);
	fs.writeFileSync(staged, JSON.stringify(value), { mode: 0o600, flag: "wx" });
	fs.renameSync(staged, path.join(dir, name));
}

function reportToLauncher(dir: string, result: ReadyResult, name: "report" | "admission" = "report"): void {
	try {
		publishNotice(dir, name, result);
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
	let dispatched = false;
	let admitted = false;
	const { request } = handoff;
	const starting = request.op === "start" || request.op === "start-tuning";
	let storage: FileSessionStorage | undefined;
	try {
		const config = validateContext(handoff.config, true);
		if (config.forkSource && !isCopy(request.op)) throw new Error("A source store requires Fork or Clone");
		requireOperationWorkspace(config, request.op);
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
		prepared = await prepareCompanionLaunch({ ...ctx, launchDir: dir }, request, storage);
		const { manager, tuning } = prepared;
		const sessionId = manager.getSessionId();
		const sessionFile = manager.getSessionFile();
		const timestamp = manager.getHeader()?.timestamp;
		let restartArmed = false;
		const matches = (actual: SessionManager) =>
			actual === manager &&
			actual.getSessionId() === sessionId &&
			actual.getSessionFile() === sessionFile &&
			actual.getCwd() === ctx.cwd &&
			(!tuning || actual.getHeader()?.timestamp === timestamp) &&
			actual.getAdditionalDirectories().length === 0 &&
			!actual.isOwnedElsewhere();
		const verifyTuning = () => {
			if (tuning) {
				requireOperationWorkspace(ctx, request.op);
				readTuningSession(ctx.owners, tuning, tuning);
			}
		};
		validateContext(ctx);
		verifyTuning();
		if (tuning) activateTuningAdvisor(tuning);
		await bootstrap();
		// Keep the interactive graph out of check, archive and delete.
		const [{ runRootCommand }, { parseArgs }] = await Promise.all([import("../main"), import("../cli/args")]);
		// An interactive restart or nested OMP must not replay or inherit the private launch.
		process.argv.splice(2);
		delete process.env.OMP_COMPANION_LAUNCHER;
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("OMP_COMPANION_MANAGED_") || key === "OMP_BRIDGE_TOKEN" || key === "OMP_HUB_TOKEN") {
				delete process.env[key];
			}
		}
		const approvedStart = starting
			? {
					prompt: request.prompt,
					selection:
						request.op === "start" && request.model !== undefined
							? {
									model: request.model,
									effort: request.effort,
									refuse(message: string): never {
										throw new LifecycleRefused(message);
									},
								}
							: undefined,
					waitForAcceptance: () => waitForCompanionStartAcceptance(dir),
					dispatched: () => {
						dispatched = true;
					},
					admit: () => {
						admitted = true;
						reportToLauncher(dir, { result: sessionId }, "admission");
					},
				}
			: undefined;
		const startup =
			request.op === "new" || starting
				? { resumed: false as const, approvedStart }
				: {
						resumed: true as const,
						restore: (request.op === "restart" || request.op === "restart-tuning") && request.restore === true,
					};
		await runRootCommand(parseArgs([]), [], {
			companionLaunch: {
				manager,
				...startup,
				bridge: { token: handoff.bridgeToken, port: handoff.hubPort },
				matches,
				ready: actual => {
					validateContext(ctx);
					verifyTuning();
					if (!matches(actual)) throw new Error("OMP did not start the exact approved session");
					reportToLauncher(dir, { result: sessionId, tuning });
					ready = true;
				},
				restart: (actual, upgrade, restore) => {
					if (approvedStart && !admitted)
						throw new LifecycleRefused("Wait for the approved prompt to start before restarting OMP");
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
					verifyTuning();
					if (upgrade === undefined) companionRestartExecutable(config.omp, config.launcher);
					const restart: RestartNotice = {
						op: tuning ? "restart-tuning" : "restart",
						id: sessionId,
						file: sessionFile,
						timestamp,
						upgrade: upgrade === undefined ? undefined : verifyCompanionUpgrade(config.launcher, upgrade),
						restore,
					};
					const revision = fileRevision(savedFile(ctx, sessionFile));
					const header = peekFileSync(sessionFile, 1024 * 1024, sessionHeaderFromPrefix)?.header;
					requireRestartHeader(ctx, restart, header);
					requireRevision(ctx, { revision }, sessionFile);
					publishNotice(dir, "restart", restart);
					restartArmed = true;
				},
			},
		});
		if (!ready || (approvedStart && !admitted)) throw new Error("The terminal exited before startup finished");
	} catch (error) {
		// After dispatch, a missing receipt does not establish that the prompt did
		// not run. Never roll back the journal or publish a definitive refusal.
		if (ready && (!starting || dispatched)) throw error;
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
		const reason =
			error instanceof LifecycleRefused
				? error.message
				: ready && starting
					? "OMP did not start the approved prompt."
					: STARTUP_FAILED;
		reportToLauncher(dir, { error: reason }, ready ? "admission" : "report");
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

/** Do not submit the approved prompt while startup can still be cancelled by the launcher. */
export async function waitForCompanionStartAcceptance(dir: string, timeoutMs = LAUNCH_TIMEOUT): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const decision = readDecision(dir);
		if (decision === "accepted") return;
		if (decision === "cancelled" || performance.now() >= deadline) break;
		await Bun.sleep(POLL_MS);
	}
	throw new LifecycleRefused("The launcher did not accept the approved start");
}

async function waitForNotice(
	dir: string,
	name: NoticeName,
	child: Pick<Bun.Subprocess, "exited">,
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
		name === "restart" ? 500 : POLL_MS,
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

/** A ready terminal is not proof of delivery. Only its second notice settles that outcome. */
export async function waitForCompanionAdmission(
	dir: string,
	id: string,
	supervisor: Pick<Bun.Subprocess, "exited">,
	timeoutMs = LAUNCH_TIMEOUT,
): Promise<LaunchResult> {
	try {
		await waitForNotice(dir, "admission", supervisor, timeoutMs);
		const admission = readNotice<Result>(path.join(dir, "admission"));
		if (admission && ("error" in admission || admission.result === id)) return admission;
	} catch {
		// The launcher accepted. Lack of a readable receipt cannot rule out dispatch.
	} finally {
		try {
			fs.writeFileSync(path.join(dir, "admission-read"), "", { mode: 0o600, flag: "wx" });
		} catch {
			// The supervisor may already have exited. Its receipt wait is bounded.
		}
	}
	return { uncertain: true };
}

async function retainAdmissionUntilRead(dir: string): Promise<void> {
	if (!fs.existsSync(path.join(dir, "admission"))) return;
	const read = path.join(dir, "admission-read");
	const deadline = performance.now() + LAUNCH_TIMEOUT;
	while (!fs.existsSync(read) && performance.now() < deadline) await Bun.sleep(POLL_MS);
}

/** Build a fresh handoff, never carrying the one-shot start request or a downgrade. */
export function companionRestartRequest(notice: RestartNotice, tuning?: TuningSession): RestartRequest {
	const { op, id, file, timestamp, restore } = notice;
	if (
		op !== (tuning ? "restart-tuning" : "restart") ||
		(tuning && (id !== tuning.id || file !== tuning.file || timestamp !== tuning.timestamp))
	) {
		throw new LifecycleRefused("The restart does not name the approved managed session.");
	}
	const identity = { id, file, timestamp, restore };
	// An older binary must not interpret this as an ordinary restart.
	return tuning ? { ...identity, op: "restart-tuning", tuning } : { ...identity, op: "restart" };
}

async function supervise(dir: string): Promise<void> {
	requireLaunchDirectory(validateContext(configFromEnv(), true), dir);
	const deadline = performance.now() + LAUNCH_TIMEOUT;
	const requestPath = path.join(dir, "request");
	const report = path.join(dir, "report");
	const restartPath = path.join(dir, "restart");
	let pty: Bun.Terminal | undefined;
	let child: Bun.Subprocess | undefined;
	let retainAdmission = false;
	const closeTerminal = () => {
		pty?.close();
		pty = undefined;
	};
	const startTerminal = (executable: string) => {
		// This terminal has no viewer. Drain its output without keeping a transcript.
		pty = new Bun.Terminal({ cols: 100, rows: 30, data() {} });
		return Bun.spawn([executable, CONTROL, "terminal", requestPath], { terminal: pty });
	};
	try {
		// Keep only the durable launch settings. The initial request may contain a
		// one-shot prompt and must never be carried into the restart handoff.
		const {
			config,
			bridgeToken,
			hubPort,
			request: { op },
		} = readHandoff(requestPath);
		let restartConfig = { ...config, forkSource: undefined };
		const replaceTerminal = (omp: string, request: RestartRequest) => {
			const replacement = { ...restartConfig, omp };
			writeHandoff(dir, { config: replacement, request, bridgeToken, hubPort });
			const terminal = startTerminal(omp);
			restartConfig = replacement;
			return terminal;
		};
		try {
			child = startTerminal(config.omp);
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
		retainAdmission = op === "start" || op === "start-tuning";
		const protectedLaunch = isTuning(op);
		const ready = readNotice<ReadyResult>(report);
		if (!ready || !("result" in ready)) return;
		const tuning = protectedLaunch ? parseTuningSession(ready.tuning) : undefined;
		if (protectedLaunch && (!tuning || tuning.id !== ready.result)) return;
		while (child) {
			await waitForNotice(dir, "restart", child);
			const restart = readNotice<RestartNotice>(restartPath);
			if (!restart) return; // Ordinary terminal exit.
			const request = companionRestartRequest(restart, tuning);
			// Give shutdown time to flush. If a dialog wedges teardown, stop
			// exactly this child, and never start the replacement before it exits.
			if (!(await exitWithin(child, RESTART_GRACE))) await stopChild(child);
			await child.exited;
			child = undefined;
			closeTerminal();
			requireLaunchDirectory(validateContext(restartConfig), dir);
			const { upgrade } = restart;
			const omp = companionRestartExecutable(restartConfig.omp, config.launcher, upgrade);
			fs.unlinkSync(restartPath);
			fs.unlinkSync(report);
			try {
				child = replaceTerminal(omp, request);
			} catch (error) {
				// The selected binary can disappear between resolution and spawn.
				// Retry only if a different trusted binary is now available.
				if (!isEnoent(error) || canonicalExecutable(omp) === omp) throw error;
				const fallback = companionRestartExecutable(restartConfig.omp, config.launcher, upgrade);
				if (fallback === omp) throw error;
				closeTerminal();
				fs.unlinkSync(requestPath);
				child = replaceTerminal(fallback, request);
			}
			await waitForNotice(dir, "report", child, LAUNCH_TIMEOUT);
			const replacement = readNotice<ReadyResult>(report);
			if (!replacement || !("result" in replacement) || replacement.result !== request.id) return;
			if (tuning && parseTuningSession(replacement.tuning)?.id !== tuning.id) return;
		}
	} finally {
		try {
			if (child) await stopChild(child);
		} finally {
			closeTerminal();
			if (retainAdmission) await retainAdmissionUntilRead(dir);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
}

async function launch(ctx: Context, request: LaunchRequest): Promise<LaunchResult> {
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
			"OMP_COMPANION_LAUNCHER",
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
				const result = JSON.parse(fs.readFileSync(report, "utf8")) as ReadyResult;
				if ("error" in result) throw new Error(result.error);
				if (
					!ID.test(result.result) ||
					(isTuning(request.op) && parseTuningSession(result.tuning)?.id !== result.result)
				) {
					throw new Error(STARTUP_FAILED);
				}
				accepted = decide(dir, "accepted");
				if (!accepted) throw new Error(STARTUP_FAILED);
				return request.op === "start" || request.op === "start-tuning"
					? await waitForCompanionAdmission(dir, result.result, supervisor)
					: { result: result.result };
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

function bindCompanionProfile(workspace?: boolean): ProviderScope & { context: string } {
	const profile = process.env.OMP_COMPANION_MANAGED_PROFILE ?? "";
	const cwd = process.env.OMP_COMPANION_MANAGED_CWD ?? "";
	const context = process.env.OMP_COMPANION_MANAGED_CONTEXT ?? "";
	if (
		!process.getuid ||
		!process.getgid ||
		!path.isAbsolute(profile) ||
		!path.isAbsolute(cwd) ||
		(workspace !== undefined && workspace !== (profile !== cwd)) ||
		process.env.PI_CODING_AGENT_DIR !== profile
	) {
		throw new Error("Invalid managed settings scope");
	}
	const uid = BigInt(process.getuid());
	const gid = BigInt(process.getgid());
	const verifyDirectories = () => {
		const profileStat = canonicalDirectory(profile);
		const cwdStat = cwd !== profile ? canonicalDirectory(cwd) : profileStat;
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
}

/** Private built-CLI entry. Only the host supplies executable, profile, cwd and credentials. */
export async function runCompanionLifecycle(args: string[], bootstrap: () => Promise<void>): Promise<void> {
	if (args.length === 1 && args[0] === "settings") {
		const { runCompanionSettings } = await import("./companion-settings");
		return runCompanionSettings(bindCompanionProfile);
	}
	if (args.length === 1 && args[0] === "providers") {
		const write = process.stdout.write.bind(process.stdout);
		return serveCompanionProviders(Bun.stdin.stream(), write, async (action, interaction) => {
			let scope: ProviderScope;
			try {
				scope = bindCompanionProfile();
			} catch {
				throw new ProviderError("The host's approved provider profile is unavailable.");
			}
			// This one-shot process must not print or log raw provider or extension errors.
			// The protocol keeps the original stdout writer, not the discarded diagnostic streams.
			const discard = new Writable({
				write(_chunk, _encoding, done) {
					done();
				},
			});
			process.stdout.write = discard.write.bind(discard);
			process.stderr.write = discard.write.bind(discard);
			globalThis.console = Object.assign(new Console({ stdout: discard, stderr: discard }), {
				// Bun also exposes a raw console.write that bypasses Console.log.
				write: () => 0,
			});
			logger.setTransports({ file: false, console: false });
			const dotenv = new CompanionSettingsFiles(scope.uid, scope.gid);
			bindStartupDotenvReader(file => dotenv.text(file));
			for (const key of PROVIDER_PRIVATE_ENV) delete process.env[key];
			process.env.OMP_AUTH_NO_BORROW = "1";
			process.env.PI_AUTH_NO_BORROW = "1";
			// The backend imports profile-sensitive settings and dotenv modules. A
			// compatibility probe or refused identity must never initialize them.
			const { runProviderAction } = await import("./companion-provider-actions");
			for (const key of PROVIDER_PRIVATE_ENV) delete process.env[key];
			return runProviderAction(
				{
					...scope,
					verify() {
						scope.verify();
						if (!dotenv.unchanged())
							throw new ProviderError("The host's provider environment changed. Retry the request.");
					},
				},
				action,
				interaction,
			);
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
		requireOperationWorkspace(config, request?.op);
		setProjectDir(config.cwd);
		const ctx = await sessionContext(config);
		let result: LaunchResult = { result: "" };
		if (!request) result = { result: ctx.bucket };
		else if (isLaunch(request)) {
			if (request.op === "start-tuning") {
				result = await launch(ctx, { op: request.op, ...(await readCompanionTuningStart(Bun.stdin.stream())) });
			} else if (request.op === "start") {
				result = await launch(ctx, { op: request.op, ...(await readCompanionStart(Bun.stdin.stream())) });
			} else {
				result = await launch(ctx, request);
			}
		} else {
			// Storage uses the already bound profile's index and history paths.
			const { FileSessionStorage } = await import("./session-storage");
			await removeSaved(ctx, request, new FileSessionStorage(ctx.root));
		}
		process.stdout.write(`${JSON.stringify(result)}\n`);
		if (!("result" in result)) process.exitCode = 1;
	} catch (error) {
		const message =
			error instanceof Error && !("code" in error) ? error.message : "OMP could not complete the session operation";
		process.stdout.write(`${JSON.stringify({ error: message })}\n`);
		process.exitCode = 1;
	}
}
