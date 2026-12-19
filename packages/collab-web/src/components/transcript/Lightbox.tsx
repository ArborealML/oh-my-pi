import { Download, ExternalLink, X, ZoomIn, ZoomOut } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";

export type LightboxItem =
	| { kind: "image"; src: string; alt?: string; mimeType?: string; data?: string }
	| { kind: "svg"; svgHtml: string; title?: string };

type LightboxListener = (item: LightboxItem | null) => void;

let activeListener: LightboxListener | null = null;

/**
 * Open an image or SVG diagram inside the mounted `<LightboxHost />`.
 * Returns `false` when no host is mounted (e.g. standalone HTML export),
 * allowing callers to fall back to opening a blob tab.
 */
export function openLightbox(item: LightboxItem): boolean {
	if (!activeListener) return false;
	activeListener(item);
	return true;
}

function makeBlobUrl(item: LightboxItem): string | null {
	try {
		if (item.kind === "svg") {
			return URL.createObjectURL(new Blob([item.svgHtml], { type: "image/svg+xml;charset=utf-8" }));
		}
		if (item.data && item.mimeType) {
			const bin = atob(item.data);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
			return URL.createObjectURL(new Blob([bytes], { type: item.mimeType }));
		}
		return item.src;
	} catch {
		return null;
	}
}

function defaultFilename(item: LightboxItem): string {
	if (item.kind === "svg") return "diagram.svg";
	const ext = item.mimeType?.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
	return `image.${ext}`;
}

export function LightboxHost(): ReactNode {
	const [item, setItem] = useState<LightboxItem | null>(null);
	const [zoom, setZoom] = useState<"fit" | "actual" | "wide">("fit");

	useEffect(() => {
		const listener: LightboxListener = next => {
			setZoom("fit");
			setItem(next);
		};
		activeListener = listener;
		return () => {
			if (activeListener === listener) activeListener = null;
		};
	}, []);

	useEffect(() => {
		if (!item) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setItem(null);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [item]);

	if (!item) return null;

	const title = item.kind === "svg" ? (item.title ?? "Mermaid diagram") : (item.alt ?? "Image");

	const handleOpenTab = () => {
		const url = makeBlobUrl(item);
		if (!url) return;
		window.open(url, "_blank", "noopener");
		if (url.startsWith("blob:")) setTimeout(() => URL.revokeObjectURL(url), 60_000);
	};

	const handleDownload = () => {
		const url = makeBlobUrl(item);
		if (!url) return;
		const a = document.createElement("a");
		a.href = url;
		a.download = defaultFilename(item);
		document.body.appendChild(a);
		a.click();
		a.remove();
		if (url.startsWith("blob:")) setTimeout(() => URL.revokeObjectURL(url), 10_000);
	};

	const cycleZoom = () => {
		setZoom(z => (z === "fit" ? "actual" : z === "actual" ? "wide" : "fit"));
	};

	return (
		<div
			className="tr-lightbox"
			role="dialog"
			aria-modal="true"
			aria-label={title}
			onClick={e => {
				if (e.target === e.currentTarget) setItem(null);
			}}
		>
			<div className="tr-lightbox-bar">
				<span className="tr-lightbox-title">{title}</span>
				<div className="tr-lightbox-actions">
					<button
						type="button"
						className="tr-lightbox-btn"
						onClick={cycleZoom}
						title={zoom === "fit" ? "Zoom in" : "Cycle zoom"}
					>
						{zoom === "fit" ? <ZoomIn size={14} /> : <ZoomOut size={14} />}
						<span>{zoom === "fit" ? "Fit" : zoom === "actual" ? "100%" : "150%"}</span>
					</button>
					<button type="button" className="tr-lightbox-btn" onClick={handleOpenTab} title="Open in new tab">
						<ExternalLink size={14} />
					</button>
					<button type="button" className="tr-lightbox-btn" onClick={handleDownload} title="Download">
						<Download size={14} />
					</button>
					<button
						type="button"
						className="tr-lightbox-btn tr-lightbox-close"
						onClick={() => setItem(null)}
						aria-label="Close preview"
					>
						<X size={15} />
					</button>
				</div>
			</div>
			<div
				className={`tr-lightbox-stage tr-lightbox-stage--${zoom}`}
				onClick={e => {
					if (e.target === e.currentTarget) setItem(null);
				}}
			>
				{item.kind === "image" ? (
					<img className="tr-lightbox-img" src={item.src} alt={item.alt ?? "image"} />
				) : (
					<div className="tr-lightbox-svg" dangerouslySetInnerHTML={{ __html: item.svgHtml }} />
				)}
			</div>
		</div>
	);
}
