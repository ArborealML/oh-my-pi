import { type CompanionFile, persistCompanionFiles } from "../modes/companion-files";
import type { MediaFileSession } from "../utils/media-file";

export interface OwnerEvidenceFile {
	name: string;
	path: string;
}

/** Save hub-authorized evidence with the same safe filenames and local URLs as Companion uploads. */
export async function persistOwnerEvidence(
	session: MediaFileSession,
	files: readonly CompanionFile[],
	mask: (text: string) => string = text => text,
): Promise<OwnerEvidenceFile[]> {
	if (files.length === 0) return [];
	const { references } = await persistCompanionFiles(files, session, mask);
	const evidence: OwnerEvidenceFile[] = [];
	for (const part of references) {
		if (typeof part !== "string" && part.type === "mention") {
			evidence.push({ name: part.label, path: part.url });
		}
	}
	return evidence;
}
