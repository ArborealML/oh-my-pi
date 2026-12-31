import { SgrState } from "@oh-my-pi/pi-tui/text/ansi";
import { escapeLength } from "@oh-my-pi/pi-utils/ansi-escape";

const ESC = "\x1b";
const STYLE_BYTES = 64 * 1024;
const SGR_BYTES = 96;

/** A short CSI can end in the next native output chunk, including in its parameters. */
export function incompleteBashCsi(text: string, at: number): boolean {
	return text.length - at < SGR_BYTES && text[at + 1] === "[" && /^[0-?]*[ -/]*$/u.test(text.slice(at + 2));
}

interface StyleRun {
	at: number;
	params: string;
}

export interface BashPreviewStyle {
	plain: string;
	runs: readonly StyleRun[];
}

// In-process only: do not add style data to a tool update, its details, or its recorded result.
// If an update's details are replaced by another boundary, the preview falls back to plain text.
const liveStyles = new WeakMap<object, BashPreviewStyle>();

export function rememberBashPreviewStyle(details: object | undefined, style: BashPreviewStyle | undefined): void {
	if (details && style) liveStyles.set(details, style);
}

export function bashPreviewStyle(details: object): BashPreviewStyle | undefined {
	return liveStyles.get(details);
}

/** Keep a bounded source snapshot only after the command writes its first escape. */
export class BashPreviewStyles {
	#source: string | undefined;
	#bytes: number;

	constructor(prefix: string) {
		this.#source = prefix;
		this.#bytes = Buffer.byteLength(prefix);
	}

	push(chunk: string): void {
		if (this.#source === undefined) return;
		this.#bytes += Buffer.byteLength(chunk);
		this.#source = this.#bytes <= STYLE_BYTES ? this.#source + chunk : undefined;
	}

	snapshot(plain: string): BashPreviewStyle | undefined {
		const source = this.#source;
		if (!source || !plain) return undefined;
		let at = 0;
		let cursor = 0;
		const runs: StyleRun[] = [];
		for (let start = source.indexOf(ESC); start >= 0; start = source.indexOf(ESC, cursor)) {
			if (!plain.startsWith(source.slice(cursor, start), at)) return undefined;
			at += start - cursor;
			const length = escapeLength(source, start);
			if (!length) return undefined;
			cursor = start + length;
			if (length > SGR_BYTES || source[start + 1] !== "[" || source[cursor - 1] !== "m") continue;
			const params = colorParams(source.slice(start + 2, cursor - 1));
			if (params !== undefined) runs.push({ at, params });
		}
		// The normal sink owns masking, column caps, elision and newline handling.
		// Use style positions only if all visible text matches the sink snapshot.
		if (
			runs.length === 0 ||
			plain.length !== at + source.length - cursor ||
			!plain.startsWith(source.slice(cursor), at)
		)
			return undefined;
		return { plain, runs };
	}
}

function colorParams(params: string): string | undefined {
	if (!/^[0-9]{0,3}(?:;[0-9]{0,3})*$/u.test(params)) return undefined;
	const fields = params.split(";");
	const codes: number[] = [];
	for (let i = 0; i < fields.length; i++) {
		const code = Number(fields[i]);
		codes.push(code);
		if (code === 38 || code === 48) {
			const mode = Number(fields[++i]);
			const count = mode === 5 ? 1 : mode === 2 ? 3 : 0;
			if (!count || i + count >= fields.length) return undefined;
			codes.push(mode);
			for (let left = count; left > 0; left--) {
				const field = fields[++i];
				const value = Number(field);
				if (!field || value > 255) return undefined;
				codes.push(value);
			}
		} else if (
			code !== 0 &&
			code !== 1 &&
			code !== 22 &&
			!(code >= 30 && code <= 37) &&
			code !== 39 &&
			!(code >= 40 && code <= 47) &&
			code !== 49 &&
			!(code >= 90 && code <= 97) &&
			!(code >= 100 && code <= 107)
		) {
			return undefined;
		}
	}
	const canonical = codes.join(";");
	return canonical.length + 3 <= SGR_BYTES ? canonical : undefined;
}

/** Reapply known styles to the exact masked tail sent to Companion. */
export function renderBashPreviewStyle(
	style: BashPreviewStyle,
	plain: string,
	output: string,
	mask: (text: string) => string,
): string | undefined {
	if (style.plain !== plain || !output) return undefined;
	const start = plain.length - output.length;
	let i = 0;
	let prefix = "";
	if (start > 0) {
		const state = new SgrState();
		for (; i < style.runs.length && style.runs[i]!.at < start; i++) state.apply(style.runs[i]!.params);
		prefix = state.open();
	}
	let bytes = Buffer.byteLength(output) + prefix.length;
	let cursor = start;
	let styled = prefix;
	const escapes = prefix ? [prefix.slice(1)] : [];
	for (; i < style.runs.length; i++) {
		const { at, params } = style.runs[i]!;
		const escape = `[${params}m`;
		bytes += escape.length + 1;
		if (bytes > STYLE_BYTES) return undefined;
		escapes.push(escape);
		styled += plain.slice(cursor, at) + ESC + escape;
		cursor = at;
	}
	if (escapes.length === 0) return undefined;
	// Checking plain text cannot detect a secret in an SGR's numeric payload.
	const parameters = escapes.join("\n");
	return mask(parameters) === parameters ? styled + plain.slice(cursor) : undefined;
}
