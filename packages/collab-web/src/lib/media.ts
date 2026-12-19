/**
 * Safe image URL and inline base64 data-URI validation for collab-web.
 * Rejects executable schemes and unsafe `data:image/svg+xml` payloads, and
 * distinguishes remote/displayable URLs from host-local filesystem paths.
 */

const SAFE_RASTER_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/avif"]);

const DATA_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const LOCAL_ROOT_PREFIXES = [
	"/home/",
	"/Users/",
	"/tmp/",
	"/var/",
	"/etc/",
	"/opt/",
	"/mnt/",
	"/srv/",
	"/root/",
	"/private/",
];

/** True when `mimeType` is a safe raster image MIME type (never SVG/HTML). */
export function isSafeRasterMime(mimeType: string): boolean {
	return SAFE_RASTER_MIMES.has(mimeType.trim().toLowerCase());
}

/**
 * Build a validated `data:` URI for an inline base64 image block, or `null` if
 * the MIME type is unsupported or the base64 payload is empty/truncated/corrupt.
 */
export function safeImageDataUrl(mimeType: string, data: string): string | null {
	const mime = mimeType.trim().toLowerCase();
	if (!SAFE_RASTER_MIMES.has(mime)) return null;
	const compact = data.replace(/\s+/g, "");
	if (compact.length === 0) return null;
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
	return `data:${mime};base64,${compact}`;
}

export type ClassifiedImageHref =
	| { kind: "url"; src: string }
	| { kind: "local"; path: string; label: string }
	| { kind: "unsafe" };

function basenameOf(rawPath: string): string {
	const cleaned = rawPath.replace(/[?#].*$/, "").replace(/\\+/g, "/");
	const idx = cleaned.lastIndexOf("/");
	return idx >= 0 ? cleaned.slice(idx + 1) || cleaned : cleaned;
}

/**
 * Classify a Markdown image `href`:
 * - `url`: safe to put into `<img src>` (`https:`, `http:`, safe raster `data:` base64, or web-relative path)
 * - `local`: host filesystem path (`file://`, `/home/...`, `C:\...`) that a remote browser cannot fetch
 * - `unsafe`: disallowed scheme (`javascript:`, `data:text/html`, `data:image/svg+xml`, etc.)
 */
export function classifyImageHref(href: string): ClassifiedImageHref {
	const trimmed = href.trim();
	if (!trimmed) return { kind: "unsafe" };

	if (WINDOWS_ABS_PATH_RE.test(trimmed)) {
		return { kind: "local", path: trimmed, label: basenameOf(trimmed) };
	}

	if (LOCAL_ROOT_PREFIXES.some(prefix => trimmed.startsWith(prefix))) {
		return { kind: "local", path: trimmed, label: basenameOf(trimmed) };
	}

	const dataMatch = DATA_IMAGE_RE.exec(trimmed);
	if (dataMatch) {
		const safe = safeImageDataUrl(dataMatch[1]!, dataMatch[2]!);
		return safe ? { kind: "url", src: safe } : { kind: "unsafe" };
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed, "https://relative.invalid/");
	} catch {
		return { kind: "unsafe" };
	}

	if (parsed.protocol === "file:") {
		const decoded = decodeURIComponent(parsed.pathname);
		return { kind: "local", path: decoded, label: basenameOf(decoded) };
	}

	if (parsed.protocol === "https:" || parsed.protocol === "http:") {
		return { kind: "url", src: trimmed };
	}

	return { kind: "unsafe" };
}
