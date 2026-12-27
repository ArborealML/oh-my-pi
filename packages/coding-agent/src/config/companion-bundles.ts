import * as fs from "node:fs";
import * as path from "node:path";
import { isEexist, isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import type { BundledExtension } from "../extensibility/extensions/bundled";
import { writeFileAtomically } from "../utils/atomic-file";
import type { ExtensionInventory, ExtensionRow } from "./companion-extension-types";
import { CompanionSettingsFiles, MAX_COMPANION_SETTINGS_BYTES } from "./companion-settings-files";

const MAX_ENTRIES = 4096;
const MAX_CATALOG = 32;
const MAX_SOURCE_BYTES = MAX_COMPANION_SETTINGS_BYTES - 256;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RECEIPT_HEADER =
	/^omp-companion-bundle\/1 ([a-z0-9-]+) ([a-f0-9]{64}) ([a-f0-9]{64}|-)(?: ([a-f0-9-]{36}) ([0-9]{1,20}) ([0-9]{1,20}))?$/;
const STAGE_NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const PERMISSIONS =
	"This build includes this extension. It runs with full host access. Start a new session to use changes.";

type Action = "Install" | "Update" | "Roll back" | "Track installed version" | "Finish install";

interface InstallStage {
	nonce: string;
	dev: bigint;
	ino: bigint;
}

interface Receipt {
	hash: string;
	previous?: string;
	stage?: InstallStage;
}

interface Slot {
	file: string;
	files: CompanionSettingsFiles;
	receipt?: Receipt;
}

class BundleStale extends Error {}

function hash(source: string): string {
	return Bun.CryptoHasher.hash("sha256", source, "hex");
}

function aliases(name: string): readonly string[] {
	return name === "air" ? [name, `omp-${name}`, "pi-air"] : [name, `omp-${name}`];
}

interface Inventory {
	stems: ReadonlyMap<string, string[]>;
	count: number;
}

/** The CLI installer also treats same-stem JS/TS files and directory names as collisions. */
function scan(dir: string, candidates: { has(name: string): boolean }): Inventory | undefined {
	let handle: fs.Dir;
	try {
		handle = fs.opendirSync(dir);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	try {
		const stems = new Map<string, string[]>();
		for (let i = 0; ; i++) {
			const entry = handle.readSync();
			if (!entry) return { stems, count: i };
			if (i === MAX_ENTRIES) throw new Error("Extension inventory is too large");
			const stem = entry.name.toLowerCase().replace(/\.(?:js|ts)$/, "");
			if (!candidates.has(stem)) continue;
			const matches = stems.get(stem);
			if (matches) matches.push(entry.name);
			else stems.set(stem, [entry.name]);
		}
	} finally {
		handle.closeSync();
	}
}

function matching(list: Inventory | undefined, names: readonly string[]): string[] {
	return list ? names.flatMap(name => list.stems.get(name) ?? []) : [];
}

function trustedText(files: CompanionSettingsFiles, file: string): string | undefined {
	const text = files.text(file);
	if (text !== undefined && (fs.lstatSync(file).mode & 0o022) !== 0) throw new Error("Writable bundle file");
	return text;
}

function slot(inventory: ExtensionInventory, name: string, index: number): Slot {
	const { profile, uid, gid } = inventory.scope;
	// Keep both receipts outside the extension loader's directory, with a non-module suffix.
	const file = path.join(profile, `.companion-bundle-${name}.${index}.receipt`);
	const files = new CompanionSettingsFiles(uid, gid);
	const text = trustedText(files, file);
	if (!files.unchanged()) throw new Error("Bundle receipt changed");
	if (text === undefined) return { file, files };
	const end = text.indexOf("\n");
	const header = end < 0 || end > 255 ? null : RECEIPT_HEADER.exec(text.slice(0, end));
	if (!header || header[1] !== name) throw new Error("Unrecognized bundle receipt");
	const previous = text.slice(end + 1);
	if (header[3] === "-") {
		const nonce = header[4];
		if (previous !== "" || (nonce !== undefined && !STAGE_NONCE.test(nonce))) {
			throw new Error("Unrecognized bundle receipt");
		}
		const stage = nonce === undefined ? undefined : { nonce, dev: BigInt(header[5]), ino: BigInt(header[6]) };
		return { file, files, receipt: { hash: header[2], stage } };
	}
	if (
		header[4] !== undefined ||
		header[2] === header[3] ||
		Buffer.byteLength(previous) > MAX_SOURCE_BYTES ||
		hash(previous) !== header[3]
	) {
		throw new Error("Bundle backup changed");
	}
	return { file, files, receipt: { hash: header[2], previous } };
}

function row(name: string, status: string, actions?: readonly Action[]): ExtensionRow {
	const delegation =
		name === "auto-approve"
			? " By default, the model can approve or deny tool use on your behalf."
			: name === "ask-proxy"
				? " By default, the model can answer questions on your behalf."
				: "";
	const entry = {
		id: `bundle:${name}`,
		label: name,
		group: "Extensions / Bundled",
		description: `${status} ${PERMISSIONS}${delegation}`,
		source: "global" as const,
	};
	return actions
		? { entry: { ...entry, kind: "action", options: actions } }
		: { entry: { ...entry, kind: "readonly", reason: status } };
}

/** Flush the receipt's directory entry before replacing the active source. */
function syncDirectory(dir: string): void {
	const fd = fs.openSync(dir, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function stagePath(file: string, nonce: string): string {
	return `${file}.${nonce}.tmp`;
}

async function withInstallStage(
	file: string,
	source: string,
	publish: (temp: string, stage: InstallStage) => Promise<void>,
): Promise<void> {
	const nonce = crypto.randomUUID();
	const temp = stagePath(file, nonce);
	const handle = await fs.promises.open(temp, "wx", 0o600);
	let stat: fs.BigIntStats | undefined;
	try {
		try {
			stat = await handle.stat({ bigint: true });
			await handle.writeFile(source, "utf8");
			await handle.chmod(0o600);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await publish(temp, { nonce, dev: stat.dev, ino: stat.ino });
	} finally {
		const staged = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
		if (stat && staged?.dev === stat.dev && staged.ino === stat.ino) fs.rmSync(temp, { force: true });
	}
}

function isInstallFile(
	stat: fs.BigIntStats | undefined,
	stage: InstallStage,
	uid: bigint,
	links: bigint,
): stat is fs.BigIntStats {
	return (
		stat !== undefined &&
		stat.isFile() &&
		stat.uid === uid &&
		stat.dev === stage.dev &&
		stat.ino === stage.ino &&
		stat.nlink === links &&
		(stat.mode & 0o777n) === 0o600n &&
		stat.size <= MAX_SOURCE_BYTES
	);
}

/** Read only the exact owned pair recorded before publishing. Arbitrary links remain untrusted. */
function matchesInterruptedInstall(
	file: string,
	temp: string,
	stage: InstallStage,
	uid: bigint,
	digest: string,
): boolean {
	const live = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	const staged = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
	if (!isInstallFile(live, stage, uid, 2n) || !isInstallFile(staged, stage, uid, 2n)) return false;
	const fd = fs.openSync(temp, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (!isInstallFile(opened, stage, uid, 2n) || opened.ctimeNs !== staged.ctimeNs || opened.size !== staged.size) {
			return false;
		}
		const hasher = new Bun.CryptoHasher("sha256");
		let remaining = Number(opened.size);
		const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
		while (remaining > 0) {
			const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
			if (read === 0) return false;
			hasher.update(buffer.subarray(0, read));
			remaining -= read;
		}
		const after = fs.fstatSync(fd, { bigint: true });
		return (
			isInstallFile(after, stage, uid, 2n) &&
			after.size === opened.size &&
			after.mtimeNs === opened.mtimeNs &&
			after.ctimeNs === opened.ctimeNs &&
			hasher.digest("hex") === digest
		);
	} finally {
		fs.closeSync(fd);
	}
}

function recoveryRow(
	inventory: ExtensionInventory,
	name: string,
	dir: string,
	file: string,
	stat: fs.BigIntStats,
	slots: readonly Slot[],
	sourceHash: string,
): ExtensionRow {
	const { scope, files } = inventory;
	if (!files.exists(file)) throw new BundleStale();
	// A later install can reuse the inode in a previous receipt. Only the
	// recorded staging name and verified bytes identify the interrupted pair.
	let pending: string | undefined;
	for (const { receipt, file: record, files: witness } of slots) {
		if (!receipt?.stage || !isInstallFile(stat, receipt.stage, scope.uid, 2n)) continue;
		const staged = stagePath(file, receipt.stage.nonce);
		if (!files.exists(staged) || !matchesInterruptedInstall(file, staged, receipt.stage, scope.uid, receipt.hash))
			continue;
		if (pending || !files.exists(record) || !witness.unchanged()) throw new BundleStale();
		pending = staged;
	}
	if (!pending || !files.unchanged()) throw new BundleStale();
	const temp = pending;
	const names = aliases(name);
	const result = row(name, "Installation stopped before cleanup. Finish the install to remove the temporary copy.", [
		"Finish install",
	]);
	result.revisionKey = sourceHash;
	result.apply = async value => {
		if (value !== "Finish install") return "invalid";
		try {
			scope.verify();
			const found = matching(scan(dir, new Set(names)), names);
			if (found.length !== 1 || found[0] !== path.basename(file)) return "stale";
			scope.verify();
		} catch {
			return "stale";
		}
		try {
			fs.unlinkSync(temp);
			syncDirectory(dir);
			return undefined;
		} catch (error) {
			return isEnoent(error) ? "stale" : "unavailable";
		}
	};
	return result;
}

function bundleRow(
	inventory: ExtensionInventory,
	bundle: BundledExtension,
	dir: string,
	stems: Inventory | undefined,
): ExtensionRow {
	const { name, source } = bundle;
	const { scope, files } = inventory;
	if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return row(name, "This bundle is too large to manage safely.");
	const names = aliases(name);
	const matches = matching(stems, names);
	if (matches.length > 1) return row(name, "More than one profile extension matches this bundle.");
	const existing = matches[0];
	if (existing !== undefined && !/\.(?:js|ts)$/.test(existing))
		return row(name, "A profile extension already uses this name.");
	const file = path.join(dir, existing ?? `${name}.js`);
	const sourceHash = hash(source);
	const first = slot(inventory, name, 0);
	const second = slot(inventory, name, 1);
	const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (stat?.nlink === 2n && existing === `${name}.js`) {
		return recoveryRow(inventory, name, dir, file, stat, [first, second], sourceHash);
	}
	const current = trustedText(files, file);
	if ((existing === undefined) !== (current === undefined)) throw new Error("Bundle inventory changed");
	if (current !== undefined && Buffer.byteLength(current) > MAX_SOURCE_BYTES) {
		return row(name, "The installed source is too large to manage safely.");
	}
	const currentHash = current === source ? sourceHash : current === undefined ? undefined : hash(current);
	const firstActive = first.receipt !== undefined && first.receipt.hash === currentHash;
	const secondActive = second.receipt !== undefined && second.receipt.hash === currentHash;
	if (firstActive && secondActive) return row(name, "The installed version cannot be verified.");
	// A receipt belongs to the exact active bytes. Publishing into the other slot leaves the active
	// receipt intact if we stop before the live file changes. No repair write is needed on next read.
	const reinstallSecond = current === undefined && second.receipt?.hash === sourceHash;
	if (reinstallSecond && first.receipt?.hash === sourceHash)
		return row(name, "The installed version cannot be verified.");
	const [next, kept] = firstActive || reinstallSecond ? [second, first] : [first, second];
	const receipt = firstActive || secondActive ? kept.receipt : undefined;
	if (receipt) {
		files.exists(kept.file);
		if (!kept.files.unchanged()) throw new Error("Bundle receipt changed");
	}
	const previous = receipt?.previous;
	let actions: readonly Action[];
	let status: string;
	if (current === undefined) {
		// Both directory entries must remain discoverable if cleanup is interrupted.
		if (stems && stems.count > MAX_ENTRIES - 2) return row(name, "Not enough room in the extension inventory.");
		actions = ["Install"];
		status = "Not installed in this profile.";
	} else if (current !== source && !receipt) {
		return row(name, "The installed source does not match a verified bundle version.");
	} else if (current !== source) {
		actions = previous === undefined ? ["Update"] : ["Update", "Roll back"];
		status = "A different bundled version is available.";
	} else if (previous !== undefined) {
		actions = ["Roll back"];
		status = "Installed. A previous version is available.";
	} else if (!receipt) {
		actions = ["Track installed version"];
		status = "Installed. Track this version to allow future updates.";
	} else {
		return row(name, "The bundled version is installed.");
	}
	const result = row(name, status, actions);
	result.revisionKey = sourceHash;
	result.apply = async value => {
		if (typeof value !== "string" || !actions.some(action => action === value)) return "invalid";
		const installing = value === "Install";
		const payload = value === "Roll back" ? previous : source;
		if (payload === undefined) return "invalid";
		const payloadHash = value === "Roll back" ? hash(payload) : sourceHash;
		const priorHash = value === "Update" ? currentHash : undefined;
		let directory = stems !== undefined;
		const namesToCheck = new Set(names);
		const created = new CompanionSettingsFiles(scope.uid, scope.gid);
		const assertScope = () => {
			try {
				scope.verify();
				if (created.unchanged()) return;
			} catch {
				// The approved scope can no longer be verified.
			}
			throw new BundleStale();
		};
		const verify = (witness: CompanionSettingsFiles) => {
			assertScope();
			try {
				if (kept.files.unchanged() && witness.unchanged()) {
					const live = scan(dir, namesToCheck);
					if (installing && live && live.count >= MAX_ENTRIES) throw new BundleStale();
					const found = matching(live, names);
					if ((live !== undefined) === directory && found.length === matches.length && found[0] === existing)
						return;
				}
			} catch {
				// An extension path can no longer be verified.
			}
			throw new BundleStale();
		};
		try {
			assertScope();
			if (!directory) {
				verify(next.files);
				try {
					fs.mkdirSync(dir, { mode: 0o700 });
				} catch (error) {
					if (isEexist(error)) throw new BundleStale();
					throw error;
				}
				directory = true;
				created.directory(dir);
			}
			const publishReceipt = async (stage?: InstallStage) => {
				const pending = stage ? ` ${stage.nonce} ${stage.dev} ${stage.ino}` : "";
				const record = `omp-companion-bundle/1 ${name} ${payloadHash} ${priorHash ?? "-"}${pending}\n${priorHash ? current : ""}`;
				await writeFileAtomically(next.file, record, undefined, () => verify(next.files));
				const published = new CompanionSettingsFiles(scope.uid, scope.gid);
				if (trustedText(published, next.file) !== record) throw new BundleStale();
				syncDirectory(scope.profile);
				return published;
			};
			if (installing) {
				await withInstallStage(file, payload, async (temp, stage) => {
					const staged = new CompanionSettingsFiles(scope.uid, scope.gid);
					staged.exists(temp);
					const stat = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
					if (!isInstallFile(stat, stage, scope.uid, 1n)) throw new BundleStale();
					const published = await publishReceipt(stage);
					if (!staged.unchanged()) throw new BundleStale();
					verify(published);
					// Publish complete bytes without replacing even a late-arriving destination.
					try {
						fs.linkSync(temp, file);
					} catch (error) {
						if (isEexist(error)) throw new BundleStale();
						throw error;
					}
				});
			} else {
				const published = await publishReceipt();
				if (value === "Track installed version") return undefined;
				assertScope();
				await writeFileAtomically(file, payload, undefined, () => verify(published));
			}
			syncDirectory(dir);
			return undefined;
		} catch (error) {
			return error instanceof BundleStale ? "stale" : "unavailable";
		}
	};
	return result;
}

/** Inspect the compiled catalog and owned profile files without importing any extension code. */
export function bundledRows(inventory: ExtensionInventory, catalog: readonly BundledExtension[]): ExtensionRow[] {
	if (inventory.scope.workspace || catalog.length === 0 || catalog.length > MAX_CATALOG) return [];
	const counts = new Map<string, number>();
	for (const { name } of catalog) {
		if (!NAME.test(name)) continue;
		for (const alias of aliases(name)) counts.set(alias, (counts.get(alias) ?? 0) + 1);
	}
	const dir = path.join(inventory.scope.profile, "extensions");
	let stems: Inventory | undefined;
	let safe = true;
	try {
		inventory.files.directory(inventory.scope.profile);
		// Do not observe absence of the directory: Install may create it before checking the scope again.
		if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
			inventory.files.directory(dir);
			stems = scan(dir, counts);
			if (!stems) safe = false;
		}
	} catch {
		safe = false;
	}
	const rows: ExtensionRow[] = [];
	const seen = new Set<string>();
	for (const item of catalog) {
		const { name } = item;
		if (!NAME.test(name) || seen.has(name)) continue;
		seen.add(name);
		if (aliases(name).some(alias => (counts.get(alias) ?? 0) > 1)) {
			rows.push(row(name, "More than one bundled extension uses this name."));
			continue;
		}
		try {
			if (safe) {
				rows.push(bundleRow(inventory, item, dir, stems));
				continue;
			}
		} catch {
			// Unsafe paths, edited receipts and read errors must never be disclosed or overwritten.
		}
		rows.push(row(name, "The profile extension could not be verified safely."));
	}
	return rows;
}
