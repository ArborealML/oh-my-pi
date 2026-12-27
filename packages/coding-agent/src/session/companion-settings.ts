import { bindStartupDotenvReader } from "@oh-my-pi/pi-utils/dotenv-pin";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { CompanionSettingValue } from "../config/companion-catalog";
import { CompanionSettingsFiles } from "../config/companion-settings-files";

const REQUEST_MAX = 16 * 1024;
const RESPONSE_MAX = 2 * 1024 * 1024;
// OMP's dotenv loader may mirror these names to their legacy PI aliases.
const CREDENTIALS = ["OMP_BRIDGE_TOKEN", "OMP_HUB_TOKEN", "PI_BRIDGE_TOKEN", "PI_HUB_TOKEN"];

interface Request {
	workspace: boolean;
	edit?: { revision: string; id: string; value?: CompanionSettingValue };
}

interface SettingsContext {
	profile: string;
	cwd: string;
	uid: bigint;
	gid: bigint;
	context: string;
	verify(): void;
}

function parseRequest(raw: unknown): Request | undefined {
	if (
		!isRecord(raw) ||
		typeof raw.workspace !== "boolean" ||
		Object.keys(raw).some(k => k !== "workspace" && k !== "edit")
	) {
		return undefined;
	}
	if (!Object.hasOwn(raw, "edit")) return { workspace: raw.workspace };
	const edit = raw.edit;
	if (!isRecord(edit) || Object.keys(edit).some(k => k !== "revision" && k !== "id" && k !== "value"))
		return undefined;
	const { revision, id, value } = edit;
	if (typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision) || typeof id !== "string" || id === "") {
		return undefined;
	}
	if (!Object.hasOwn(edit, "value")) return { workspace: raw.workspace, edit: { revision, id } };
	if (
		typeof value !== "boolean" &&
		typeof value !== "string" &&
		(typeof value !== "number" || !Number.isFinite(value))
	) {
		return undefined;
	}
	return { workspace: raw.workspace, edit: { revision, id, value } };
}

async function readRequest(): Promise<Request | undefined> {
	const reader = Bun.stdin.stream().getReader();
	const line = new Uint8Array(REQUEST_MAX);
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return undefined;
			const end = value.indexOf(10);
			const count = end === -1 ? value.byteLength : end;
			if (size + count >= REQUEST_MAX || (end !== -1 && end !== value.byteLength - 1)) return undefined;
			line.set(value.subarray(0, count), size);
			size += count;
			if (end !== -1) {
				const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line.subarray(0, size));
				return parseRequest(JSON.parse(text));
			}
		}
	} catch {
		return undefined;
	} finally {
		await reader.cancel().catch(() => {});
	}
}

/** The first line identifies a settings-aware executable before the hub sends any settings data. */
export async function runCompanionSettings(bind: (workspace: boolean) => SettingsContext): Promise<void> {
	for (const key of CREDENTIALS) delete process.env[key];
	process.stdout.write("OMP-SETTINGS/1\n");
	const request = await readRequest();
	if (!request) {
		process.stdout.write('{"error":"invalid"}\n');
		return;
	}
	let context: SettingsContext;
	try {
		context = bind(request.workspace);
	} catch {
		process.stdout.write('{"error":"unavailable"}\n');
		return;
	}
	try {
		const dotenv = new CompanionSettingsFiles(context.uid, context.gid);
		bindStartupDotenvReader(file => dotenv.text(file));
		const verify = () => {
			context.verify();
			if (!dotenv.unchanged()) throw new Error("Environment changed");
		};
		const { Settings } = await import("../config/settings");
		const { buildCompanionSettingsEntries, validateCompanionSettingsEdit, buildCompanionExtensionRows } =
			await import("../config/companion-catalog");
		for (const key of CREDENTIALS) delete process.env[key];
		verify();
		const result = await Settings.companionSettings(
			{ ...context, verify, workspace: request.workspace },
			request.edit,
			buildCompanionSettingsEntries,
			validateCompanionSettingsEdit,
			buildCompanionExtensionRows,
		);
		const line = `${JSON.stringify(result)}\n`;
		process.stdout.write(Buffer.byteLength(line) <= RESPONSE_MAX ? line : '{"error":"failed"}\n');
	} catch {
		process.stdout.write(request.edit ? '{"error":"failed"}\n' : '{"error":"unavailable"}\n');
	}
}
