/**
 * Pluggable client-side Mermaid renderer registry and DOM upgrader.
 *
 * Kept free of any direct `mermaid` import so standalone IIFE bundles
 * (`build-export-viewer.ts`) never pull Mermaid chunks unless a host registers
 * one. The collab-web entrypoint (`src/main.tsx`) registers the bundled local
 * Mermaid runtime (`src/lib/mermaid-runtime.ts`).
 */

import { openLightbox } from "./Lightbox";

export type MermaidTheme = "dark" | "light";
export type MermaidRenderFn = (source: string, theme: MermaidTheme) => Promise<string>;
export type MermaidThemeSubscriber = (onChange: (theme: MermaidTheme) => void) => () => void;

let registeredRenderer: MermaidRenderFn | null = null;
let registeredThemeGetter: (() => MermaidTheme) | null = null;
let registeredThemeSubscriber: MermaidThemeSubscriber | null = null;

/** Cache rendered SVGs by `(theme, source)` so re-mounts & theme toggles stay instant. */
const svgCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 128;

export function registerMermaidRenderer(
	render: MermaidRenderFn | null,
	theme?: { get: () => MermaidTheme; subscribe: MermaidThemeSubscriber },
): void {
	registeredRenderer = render;
	registeredThemeGetter = theme?.get ?? null;
	registeredThemeSubscriber = theme?.subscribe ?? null;
	if (!render) svgCache.clear();
}

export function getMermaidRenderer(): MermaidRenderFn | null {
	return registeredRenderer;
}

export function getCurrentMermaidTheme(): MermaidTheme {
	if (registeredThemeGetter) return registeredThemeGetter();
	if (typeof document !== "undefined") {
		if (document.documentElement.dataset.theme === "light") return "light";
	}
	return "dark";
}

export function subscribeMermaidTheme(onChange: (theme: MermaidTheme) => void): () => void {
	if (!registeredThemeSubscriber) return () => {};
	return registeredThemeSubscriber(onChange);
}

function cacheSet(key: string, svg: string): void {
	if (svgCache.size >= MAX_CACHE_ENTRIES) {
		const oldest = svgCache.keys().next().value;
		if (oldest !== undefined) svgCache.delete(oldest);
	}
	svgCache.set(key, svg);
}

function buildToolbar(
	doc: Document,
	container: HTMLElement,
	source: string,
	getSvg: () => string | null,
): HTMLDivElement {
	const bar = doc.createElement("div");
	bar.className = "tr-mermaid-bar";

	const label = doc.createElement("span");
	label.className = "tr-mermaid-label";
	label.textContent = "mermaid";
	bar.appendChild(label);

	const actions = doc.createElement("div");
	actions.className = "tr-mermaid-actions";

	const toggleBtn = doc.createElement("button");
	toggleBtn.type = "button";
	toggleBtn.className = "tr-mermaid-btn";
	toggleBtn.textContent = "Source";
	toggleBtn.addEventListener("click", () => {
		const showingSrc = container.dataset.mermaidView === "source";
		container.dataset.mermaidView = showingSrc ? "diagram" : "source";
		toggleBtn.textContent = showingSrc ? "Source" : "Diagram";
	});
	actions.appendChild(toggleBtn);

	const copyBtn = doc.createElement("button");
	copyBtn.type = "button";
	copyBtn.className = "tr-mermaid-btn";
	copyBtn.textContent = "Copy";
	copyBtn.addEventListener("click", () => {
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard.writeText(source).then(() => {
				copyBtn.textContent = "Copied";
				setTimeout(() => {
					copyBtn.textContent = "Copy";
				}, 1400);
			});
		}
	});
	actions.appendChild(copyBtn);

	const expandBtn = doc.createElement("button");
	expandBtn.type = "button";
	expandBtn.className = "tr-mermaid-btn";
	expandBtn.textContent = "Expand";
	expandBtn.addEventListener("click", () => {
		const svgHtml = getSvg();
		if (svgHtml) openLightbox({ kind: "svg", svgHtml, title: "Mermaid diagram" });
	});
	actions.appendChild(expandBtn);

	bar.appendChild(actions);
	return bar;
}

/**
 * Upgrade settled `.tr-mermaid` containers inside `root` into rendered SVGs.
 *
 * When `maxChildIndex` is provided (streaming mode), only containers belonging
 * to settled leading DOM children (`index < maxChildIndex`) are rendered so
 * half-streamed diagrams never thrash Mermaid on every token.
 */
export function upgradeMermaidBlocks(
	root: HTMLElement,
	options: { maxChildIndex?: number; isCancelled?: () => boolean } = {},
): void {
	const renderFn = registeredRenderer;
	if (!renderFn) return;

	const theme = getCurrentMermaidTheme();
	const containers = root.querySelectorAll<HTMLElement>('.tr-mermaid[data-mermaid="1"]');
	for (const container of containers) {
		if (options.maxChildIndex !== undefined) {
			let topChild: Node | null = container;
			while (topChild && topChild.parentNode !== root) topChild = topChild.parentNode;
			if (!topChild) continue;
			const idx = Array.prototype.indexOf.call(root.childNodes, topChild);
			if (idx < 0 || idx >= options.maxChildIndex) continue;
		}

		const codeEl = container.querySelector("code");
		const source = codeEl?.textContent?.trim() ?? "";
		if (!source) continue;

		const renderKey = `${theme}\0${source}`;
		if (container.dataset.mermaidRendered === renderKey) continue;
		container.dataset.mermaidRendered = renderKey;

		const doc = container.ownerDocument;
		const applySvg = (svg: string) => {
			if (options.isCancelled?.() || !container.isConnected) return;
			container.querySelector(".tr-mermaid-bar")?.remove();
			container.querySelector(".tr-mermaid-svg")?.remove();
			container.querySelector(".tr-mermaid-err")?.remove();

			const svgWrap = doc.createElement("div");
			svgWrap.className = "tr-mermaid-svg";
			svgWrap.innerHTML = svg;
			svgWrap.addEventListener("click", () => {
				openLightbox({ kind: "svg", svgHtml: svg, title: "Mermaid diagram" });
			});

			const bar = buildToolbar(doc, container, source, () => svg);
			container.prepend(svgWrap);
			container.prepend(bar);
			if (!container.dataset.mermaidView) container.dataset.mermaidView = "diagram";
		};

		const cached = svgCache.get(renderKey);
		if (cached !== undefined) {
			applySvg(cached);
			continue;
		}

		void renderFn(source, theme)
			.then(svg => {
				cacheSet(renderKey, svg);
				applySvg(svg);
			})
			.catch(err => {
				if (options.isCancelled?.() || !container.isConnected) return;
				container.dataset.mermaidView = "source";
				container.querySelector(".tr-mermaid-err")?.remove();
				const msg = doc.createElement("div");
				msg.className = "tr-mermaid-err";
				const detail = err instanceof Error ? err.message : String(err);
				msg.textContent = `mermaid syntax error: ${detail.split("\n")[0] ?? detail}`;
				container.appendChild(msg);
			});
	}
}
