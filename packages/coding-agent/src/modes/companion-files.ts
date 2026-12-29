import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { resolveLocalRoot } from "../internal-urls/local-root";
import { truncateHeadBytes } from "../tools/streaming-output";
import type { MediaFileSession } from "../utils/media-file";

export const COMPANION_MAX_ATTACHMENTS = 4;
export const COMPANION_ATTACHMENT_BYTES = 6 * 1024 * 1024;
export const COMPANION_FILE_HEADING = "Attached files:";

export interface CompanionFile {
	name: string;
	data: string;
}

function attachmentName(name: string): string {
	const safe = path.win32
		.basename(name)
		.normalize("NFC")
		.replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, "_")
		.replace(/^[._-]+|[._-]+$/g, "");
	const suffix = path.extname(safe);
	const extension = truncateHeadBytes(suffix, 16).text;
	const stem = truncateHeadBytes(path.basename(safe, suffix), 64 - Buffer.byteLength(extension)).text;
	return `${stem || "file"}${extension}`;
}

/** Keep uploads alongside the session's native media so normal tools can open their local:// links. */
export async function persistCompanionFiles(
	files: readonly CompanionFile[],
	session: MediaFileSession,
	mask: (text: string) => string,
): Promise<{ references: RichTextPart[]; discard(): Promise<void> }> {
	const root = resolveLocalRoot({
		getArtifactsDir: () => session.getArtifactsDir(),
		getSessionId: () => session.getSessionId(),
	});
	let directory: string | undefined;
	const discard = async () => {
		if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
	};
	try {
		await fs.mkdir(root, { recursive: true, mode: 0o700 });
		// mkdtemp creates a private directory. A new directory per batch and a numbered
		// prefix keep even identical, case-folded, or reserved file names separate.
		directory = await fs.mkdtemp(path.join(root, "upload-"));
		const folder = path.basename(directory);
		const references: RichTextPart[] = [];
		for (const [index, file] of files.entries()) {
			const name = attachmentName(file.name);
			const label = mask(name) === name ? name : "file";
			const stored = `${index + 1}-${label}`;
			await fs.writeFile(path.join(directory, stored), Buffer.from(file.data, "base64"), {
				flag: "wx",
				mode: 0o600,
			});
			references.push("\n", { type: "mention", category: "local", label, url: `local://${folder}/${stored}` });
		}
		return { references, discard };
	} catch {
		await discard();
		throw new Error("The terminal could not save the attached files.");
	}
}
