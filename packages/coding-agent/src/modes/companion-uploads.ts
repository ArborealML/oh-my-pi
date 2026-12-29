import * as fs from "node:fs/promises";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { base64ImageDataFailureReason, parseImageMetadata, SUPPORTED_IMAGE_MIME_TYPES } from "@oh-my-pi/pi-utils/mime";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { COMPANION_ATTACHMENT_BYTES, COMPANION_MAX_ATTACHMENTS, type CompanionFile } from "./companion-files";

export const UPLOAD_CHUNK = 768 * 1024;
export const SUBMIT_FILE_NAME_BYTES = 1024;
const UPLOAD_IDLE_MS = 60_000;
const OUT_OF_ORDER = "The attachment upload is incomplete or out of order.";

export type InputAttachments = { images?: ImageContent[]; files?: CompanionFile[] };
export type AttachmentOffer =
	| { kind: "image"; mime: string; size: number }
	| { kind: "file"; name: string; size: number };
export type UploadScope = { id: string; revision: string; branch: string };
export type UploadMode = "submit" | "steer" | "followup";

export type UploadAction = { id: string; request: string; command?: string } & (
	| { type: "uploadstart"; index: number; revision: string; branch: string; attachment: AttachmentOffer }
	| { type: "uploadchunk"; index: number; offset: number; data: string }
	| { type: "uploadcancel" }
	| { type: "queuepreviewnext"; index: number; offset: number }
	| { type: "uploadsubmit"; revision: string; text: string; mode: UploadMode }
);

function unsigned(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseUploadAction(
	frame: Record<string, unknown>,
	id: string,
	request: string,
): UploadAction | undefined {
	const { type, branch, revision, attachment, index, offset, data, mode, text } = frame;
	if (type === "uploadcancel") return { type, id, request };
	if (
		type === "uploadsubmit" &&
		typeof revision === "string" &&
		typeof text === "string" &&
		(mode === "submit" || mode === "steer" || mode === "followup")
	)
		return { type, id, request, revision, text, mode };
	if (!unsigned(index)) return;
	if (type === "queuepreviewnext" && unsigned(offset)) return { type, id, request, index, offset };
	if (type === "uploadchunk" && unsigned(offset) && typeof data === "string" && data.length <= (UPLOAD_CHUNK / 3) * 4)
		return { type, id, request, index, offset, data };
	if (type !== "uploadstart" || typeof revision !== "string" || typeof branch !== "string" || !isRecord(attachment))
		return;
	const { kind, mime, name, size } = attachment;
	if (!unsigned(size)) return;
	if (kind === "image" && size > 0 && typeof mime === "string" && SUPPORTED_IMAGE_MIME_TYPES.has(mime))
		return { type, id, request, index, revision, branch, attachment: { kind, mime, size } };
	if (
		kind === "file" &&
		typeof name === "string" &&
		name.length <= SUBMIT_FILE_NAME_BYTES &&
		name.trim() &&
		Buffer.byteLength(name) <= SUBMIT_FILE_NAME_BYTES
	)
		return { type, id, request, index, revision, branch, attachment: { kind, name, size } };
}

export function sameUploadScope(a: UploadScope, b: UploadScope): boolean {
	return a.id === b.id && a.revision === b.revision && a.branch === b.branch;
}

export class UploadBatch {
	#items: AttachmentOffer[] = [];
	#offset = 0;
	#files = 0;
	#fileBytes = 0;
	#sawFile = false;
	#temp?: Promise<TempDir>;
	#writing?: Promise<void>;
	#timeout?: NodeJS.Timeout;
	#discarded = false;

	constructor(
		readonly scope: UploadScope,
		readonly expire: () => void,
	) {
		this.#touch();
	}

	#touch(): void {
		clearTimeout(this.#timeout);
		this.#timeout = setTimeout(this.expire, UPLOAD_IDLE_MS).unref();
	}

	#ordinaryFile(size: number): void {
		if (++this.#files > COMPANION_MAX_ATTACHMENTS) throw new Error("Attach up to four non-image files.");
		this.#fileBytes += Math.ceil(size / 3) * 4;
		if (this.#fileBytes > COMPANION_ATTACHMENT_BYTES)
			throw new Error("Non-image files exceed the 6 MiB encoded upload limit.");
	}

	start(index: number, offer: AttachmentOffer): void {
		if (
			index !== this.#items.length ||
			this.#writing ||
			(index && this.#offset !== this.#items[index - 1].size) ||
			(this.#sawFile && offer.kind === "image")
		)
			throw new Error(OUT_OF_ORDER);
		if (offer.kind === "file") {
			this.#sawFile = true;
			if (offer.size === 0) this.#ordinaryFile(0);
		}
		this.#items.push(offer);
		this.#offset = 0;
		this.#touch();
	}

	async chunk(index: number, offset: number, data: string): Promise<number> {
		const item = this.#items[index];
		if (!item || index !== this.#items.length - 1 || this.#writing || offset !== this.#offset || offset >= item.size)
			throw new Error(OUT_OF_ORDER);
		const length = Math.min(UPLOAD_CHUNK, item.size - offset);
		const pad = (3 - (length % 3)) % 3;
		if (
			data.length !== Math.ceil(length / 3) * 4 ||
			!data.endsWith("=".repeat(pad)) ||
			data.endsWith("=".repeat(pad + 1)) ||
			base64ImageDataFailureReason(data)
		)
			throw new Error("The attachment contains an invalid Base64 chunk.");
		if (offset === 0) {
			const detected = parseImageMetadata(Buffer.from(data.slice(0, 16), "base64"))?.mimeType;
			if (item.kind === "image" && detected !== item.mime)
				throw new Error("Image data does not match its PNG, JPEG, GIF, or WebP type.");
			if (item.kind === "file" && !detected) this.#ordinaryFile(item.size);
		}
		const temp = (this.#temp ??= TempDir.create("arbalest-upload-"));
		this.#touch();
		const writing = (this.#writing = temp.then(dir => fs.appendFile(dir.join(String(index)), data, { mode: 0o600 })));
		try {
			await writing;
			this.#offset += length;
			if (!this.#discarded) this.#touch();
			return this.#offset;
		} finally {
			this.#writing = undefined;
		}
	}

	async take(token: string): Promise<InputAttachments> {
		clearTimeout(this.#timeout);
		try {
			const last = this.#items.at(-1);
			if (!last || this.#writing || this.#offset !== last.size) throw new Error(OUT_OF_ORDER);
			const dir = await this.#temp;
			const images: ImageContent[] = [];
			const files: CompanionFile[] = [];
			for (const [index, item] of this.#items.entries()) {
				const data = item.size && dir ? await Bun.file(dir.join(String(index))).text() : "";
				if (item.kind === "image") images.push({ type: "image", mimeType: item.mime, data });
				else files.push({ name: item.name.includes(token) ? "file" : item.name, data });
			}
			return { images: images.length ? images : undefined, files: files.length ? files : undefined };
		} finally {
			await this.discard();
		}
	}

	async discard(): Promise<void> {
		this.#discarded = true;
		clearTimeout(this.#timeout);
		// A write already in progress may still hold a file on Windows.
		await this.#writing?.catch(() => {});
		const dir = await this.#temp?.catch(() => undefined);
		await dir?.remove().catch(() => {});
	}
}

type PreviewPart = { offer: AttachmentOffer; data: string };

function rawSize(data: string): number {
	return Math.floor(((data.length - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)) * 3) / 4);
}

export class QueueUploadPreview {
	readonly #parts: PreviewPart[];
	#index = 0;
	#offset = 0;
	#timeout?: NodeJS.Timeout;

	constructor(
		readonly scope: UploadScope,
		readonly targets: readonly string[],
		images: readonly ImageContent[],
		files: readonly CompanionFile[],
		readonly expire: () => void,
	) {
		this.#parts = images.map<PreviewPart>(({ mimeType, data }) => ({
			offer: { kind: "image", mime: mimeType, size: rawSize(data) },
			data,
		}));
		for (const { name, data } of files)
			this.#parts.push({ offer: { kind: "file", name, size: rawSize(data) }, data });
		this.#skipEmpty();
		this.#touch();
	}

	get offers(): AttachmentOffer[] {
		return this.#parts.map(part => part.offer);
	}
	get complete(): boolean {
		return this.#index === this.#parts.length;
	}

	#touch(): void {
		clearTimeout(this.#timeout);
		this.#timeout = setTimeout(this.expire, UPLOAD_IDLE_MS).unref();
	}

	#skipEmpty(): void {
		while (this.#parts[this.#index]?.offer.size === 0) this.#index++;
	}

	chunk(index: number, offset: number): string {
		const part = this.#parts[index];
		if (!part || index !== this.#index || offset !== this.#offset) throw new Error(OUT_OF_ORDER);
		const length = Math.min(UPLOAD_CHUNK, part.offer.size - offset);
		const start = (offset / 3) * 4;
		const chars = Math.ceil(length / 3) * 4;
		const data = part.data.slice(start, start + chars).padEnd(chars, "=");
		this.#offset += length;
		if (this.#offset === part.offer.size) {
			this.#index++;
			this.#offset = 0;
			this.#skipEmpty();
		}
		this.#touch();
		return data;
	}

	discard(): void {
		clearTimeout(this.#timeout);
	}
}
