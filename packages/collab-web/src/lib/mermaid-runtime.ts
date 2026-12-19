/**
 * Local-first Mermaid runtime for the collab-web browser bundle.
 * Lazy-loads the bundled `mermaid` package (zero external CDN requests) on the
 * first diagram, serializes `initialize` + `render` calls, and tracks OMP's
 * light/dark theme toggle.
 */

import { type MermaidTheme, registerMermaidRenderer } from "../components/transcript/mermaid";

type MermaidApi = (typeof import("mermaid"))["default"];

let mermaidPromise: Promise<MermaidApi> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let nextDiagramId = 0;

function loadMermaid(): Promise<MermaidApi> {
	if (!mermaidPromise) {
		mermaidPromise = import("mermaid").then(mod => mod.default);
	}
	return mermaidPromise;
}

function resolveTheme(): MermaidTheme {
	if (typeof document !== "undefined" && document.documentElement.dataset.theme === "light") {
		return "light";
	}
	return "dark";
}

async function renderDiagram(source: string, theme: MermaidTheme): Promise<string> {
	const mermaid = await loadMermaid();
	const id = `omp-mmd-${++nextDiagramId}`;
	mermaid.initialize({
		startOnLoad: false,
		securityLevel: "strict",
		theme: theme === "dark" ? "dark" : "default",
		fontFamily: "var(--font-ui)",
		themeVariables:
			theme === "dark"
				? {
						background: "#09090a",
						primaryColor: "#17171a",
						primaryTextColor: "#ededef",
						primaryBorderColor: "#3a3a44",
						lineColor: "#a0a0a8",
						secondaryColor: "#0e0e10",
						tertiaryColor: "#141418",
					}
				: {
						background: "#ffffff",
						primaryColor: "#f4f4f6",
						primaryTextColor: "#141416",
						primaryBorderColor: "#c8c8d0",
						lineColor: "#52525b",
					},
	});
	try {
		const { svg } = await mermaid.render(id, source);
		return svg;
	} finally {
		// Mermaid creates a temporary container (and sometimes an error SVG) on document.body.
		document.getElementById(`d${id}`)?.remove();
	}
}

export function installCollabMermaid(): void {
	registerMermaidRenderer(
		(source, theme) => {
			const job = renderQueue.then(
				() => renderDiagram(source, theme),
				() => renderDiagram(source, theme),
			);
			renderQueue = job.then(
				() => undefined,
				() => undefined,
			);
			return job;
		},
		{
			get: resolveTheme,
			subscribe(onChange) {
				if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
					return () => {};
				}
				let last = resolveTheme();
				const observer = new MutationObserver(() => {
					const next = resolveTheme();
					if (next !== last) {
						last = next;
						onChange(next);
					}
				});
				observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
				return () => observer.disconnect();
			},
		},
	);
}
