import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";

export interface TuningIdentity {
	mode: "tune" | "get_new_model";
	provider: string;
	model: string;
}

type Advisor = Readonly<Pick<TuningIdentity, "provider" | "model">>;
let advisor: Advisor | undefined;

/** The advisor approved for this protected terminal, not a profile default. */
export function tuningAdvisor(): Advisor | undefined {
	return advisor;
}

export function activateTuningAdvisor({ provider, model }: TuningIdentity): void {
	if (advisor) throw new Error("The tuning advisor is already locked in this process.");
	advisor = Object.freeze({ provider, model });
}

export function parseTuningIdentity(value: unknown): TuningIdentity | undefined {
	if (!isRecord(value)) return;
	const { mode, provider, model } = value;
	if (
		(mode === "tune" || mode === "get_new_model") &&
		typeof provider === "string" &&
		/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(provider) &&
		provider.toLowerCase() !== "air" &&
		typeof model === "string" &&
		/^[a-zA-Z0-9][a-zA-Z0-9._/:+@-]{0,255}$/.test(model) &&
		!model.split("/").some(part => part === "" || part === "." || part === "..")
	) {
		return { mode, provider, model };
	}
}

export function tuningWorkspaceRoot(): string {
	return path.join(fs.realpathSync(os.homedir()), ".arbalest", "tuning");
}

function directoryIdentity(dir: string, forbidden: bigint): string {
	const stat = fs.lstatSync(dir, { bigint: true });
	if (
		!stat.isDirectory() ||
		stat.uid !== BigInt(process.getuid!()) ||
		(stat.mode & forbidden) !== 0n ||
		fs.realpathSync(dir) !== dir
	) {
		throw new Error("Invalid private tuning directory");
	}
	return `${stat.dev}:${stat.ino}`;
}

function readPrivateFile(file: string, limit: number, forbidden: bigint): string {
	const stat = fs.lstatSync(file, { bigint: true });
	if (
		!stat.isFile() ||
		stat.nlink !== 1n ||
		stat.uid !== BigInt(process.getuid!()) ||
		(stat.mode & forbidden) !== 0n ||
		stat.size > limit ||
		fs.realpathSync(file) !== file
	) {
		throw new Error("Invalid private tuning file");
	}
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const open = fs.fstatSync(fd, { bigint: true });
		if (open.dev !== stat.dev || open.ino !== stat.ino || open.ctimeNs !== stat.ctimeNs) {
			throw new Error("The private tuning file changed");
		}
		const length = Number(stat.size);
		const data = Buffer.allocUnsafe(length + 1);
		const size = fs.readSync(fd, data, 0, data.length, 0);
		if (size !== length) throw new Error("The private tuning file changed");
		return data.toString("utf8", 0, size);
	} finally {
		fs.closeSync(fd);
	}
}

/** Verify the same private directory and grant that the hub authorized. */
export function requireTuningWorkspace(root: string, cwd: string): string {
	try {
		if (path.dirname(cwd) !== root || !/^[a-z0-9][a-z0-9._~-]{0,112}$/.test(path.basename(cwd))) {
			throw new Error("Invalid tuning workspace name");
		}
		const parent = path.dirname(root);
		directoryIdentity(path.dirname(parent), 0o022n);
		directoryIdentity(parent, 0o022n);
		directoryIdentity(root, 0o077n);
		const identity = directoryIdentity(cwd, 0o077n);
		if (readPrivateFile(path.join(cwd, ".companion-tuning-workspace"), 128, 0o077n) !== `${identity}\n`) {
			throw new Error("The tuning workspace grant changed");
		}
		return identity;
	} catch {
		throw new Error("The private tuning workspace is unavailable or has changed.");
	}
}

interface TuningBinding {
	id: string;
	file: string;
	timestamp: string;
	workspace: string;
}

export interface TuningSession extends TuningBinding, TuningIdentity {}

function tuningFile(owners: string, id: string): string {
	return path.join(owners, `tuning-${id}.json`);
}

export function hasTuningSession(owners: string, id: string): boolean {
	return fs.lstatSync(tuningFile(owners, id), { throwIfNoEntry: false }) !== undefined;
}

export function parseTuningSession(value: unknown): TuningSession | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 7) return;
	const identity = parseTuningIdentity(value);
	const { id, file, timestamp, workspace } = value;
	if (
		identity &&
		typeof id === "string" &&
		typeof file === "string" &&
		typeof timestamp === "string" &&
		typeof workspace === "string"
	) {
		return { id, file, timestamp, workspace, ...identity };
	}
}

export function saveTuningSession(owners: string, binding: TuningBinding, identity: TuningIdentity): TuningSession {
	const session = { ...binding, mode: identity.mode, provider: identity.provider, model: identity.model };
	// The transcript and session artifacts are mutable. Keep the approved advisor
	// in a write-once host record, outside both, and bind it to this exact journal.
	fs.writeFileSync(tuningFile(owners, binding.id), JSON.stringify(session), { flag: "wx", mode: 0o400 });
	return session;
}

export function readTuningSession(owners: string, binding: TuningBinding, expected?: TuningIdentity): TuningSession {
	try {
		const session = parseTuningSession(JSON.parse(readPrivateFile(tuningFile(owners, binding.id), 16_384, 0o377n)));
		if (
			session &&
			session.id === binding.id &&
			session.file === binding.file &&
			session.timestamp === binding.timestamp &&
			session.workspace === binding.workspace &&
			(!expected ||
				(session.mode === expected.mode &&
					session.provider === expected.provider &&
					session.model === expected.model))
		) {
			return session;
		}
	} catch {
		// Do not expose private paths, metadata, or parse errors.
	}
	throw new Error("The saved tuning session identity is unavailable or has changed.");
}
