import { afterEach, expect, it } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { renderToStaticMarkup } from "react-dom/server";
import { type FrozenMarkdownPrefix, Markdown, renderStreamingMarkdown } from "../src/components/transcript/Markdown";
import { registerMermaidRenderer, upgradeMermaidBlocks } from "../src/components/transcript/mermaid";

afterEach(() => {
	registerMermaidRenderer(null);
});

function render(text: string): string {
	return renderToStaticMarkup(<Markdown text={text} />);
}

it("preserves tree-shaped soft breaks in paragraphs and tight list items", () => {
	expect(render("Tree\n├── First\n└── Last")).toContain("Tree<br>├── First<br>└── Last");
	expect(render("- Decision:\n  │   └── detail")).toContain("<li>Decision:<br>│   └── detail</li>");
});

it("strips allowed text and advisory wrappers, but escapes unsafe markup and entities", () => {
	const html = render(
		'<advisory severity="info">Keep this advice.</advisory>\n<span>&lt;▃&gt;</span> <text>inline</text> <img src=x>',
	);
	for (const text of ["Keep this advice.", "&lt;▃&gt; inline", "&lt;img src=x&gt;"]) expect(html).toContain(text);
	expect(html).not.toMatch(/(?:<|&lt;)\/?(?:span|text|advisory)|<img src=x/);
});

it("rejects unsafe links even after browser normalization, but retains safe hrefs", () => {
	const html = render(
		"[ctl](\u0001javascript:alert(1)) [plain](javascript:alert(1)) [ok](https://example.com) [mail](mailto:a@b.test) [rel](#anchor)",
	);
	expect(html).not.toContain("javascript:alert(1)");
	for (const href of ["https://example.com", "mailto:a@b.test", "#anchor"]) expect(html).toContain(`href="${href}"`);
});

it("typesets all delimiter forms as MathML and marks display mode", () => {
	const inline = render(`${"ordinary prose ".repeat(400)}then $E=mc^2$ and \\(x^2\\)`);
	for (const tex of ["E=mc^2", "x^2"]) expect(inline).toContain(`encoding="application/x-tex">${tex}</annotation>`);
	expect(inline).toContain("<math");
	expect(inline).not.toMatch(/display="block"|katex-html|katex-strut/);
	expect(render("$$E=mc^2$$ and \\[y^2\\]").match(/display="block"/g)).toHaveLength(2);
});

it("preserves rows in display blocks with or without preceding prose", () => {
	const matrix = "$$\n\\begin{pmatrix}a & b \\\\ c & d\\end{pmatrix}\n$$";
	for (const input of [matrix, `prose\n${matrix}\ntail`]) {
		const html = render(input);
		expect(html).toContain('display="block"');
		expect(html).toContain("\\begin{pmatrix}a &amp; b \\\\ c &amp; d\\end{pmatrix}");
	}
	expect(render("prose\n\n$$\na\n\nb\n$$")).toContain('display="block"');
	expect(render("prose\n$$\na\n\nb\n$$")).not.toContain("<math");
});

it.each([
	["it costs $5 and $10, or \\$20", "it costs $5 and $10, or $20"],
	["run `$PATH` and `$5$`", "run <code>$PATH</code> and <code>$5$</code>"],
	["$x `code` y$", "$x <code>code</code> y$"],
	["the price is $5 and growth is $x^2$", "the price is $5 and growth is $x^2$"],
	["streaming $x^2", "streaming $x^2"],
	["streaming \\(x and \\[y", "streaming (x and [y"],
	["before\n   $$\nunclosed", "before<br>   $$<br>unclosed"],
	["$$x$", "$$x$"],
	["total $$x$ pending", "total $$x$ pending"],
])("leaves non-math or incomplete math literal: %s", (input, text) => {
	const html = render(input);
	expect(html).not.toContain("<math");
	expect(html).toContain(`<p>${text}</p>`);
});

it("can typeset after escaped currency, treats a TeX row break as body text, and survives invalid math", () => {
	expect(render("the price is \\$5 and growth is $x^2$")).toContain('encoding="application/x-tex">x^2</annotation>');
	const row = render(String.raw`\(a \\) b\) tail`);
	expect(row).toContain(String.raw`a \\) b`);
	expect(row).toContain("tail");
	const invalid = render("$\\frac$ and **bold**");
	expect(invalid).toContain("\\frac");
	expect(invalid).toContain("<strong>bold</strong>");
});

const EMPTY: FrozenMarkdownPrefix = { source: "", html: "" };
const PARAGRAPHS = "one *emphasis*\n\ntwo `code`\n\nthree";
const STREAM_DOCS = {
	paragraphs: `${PARAGRAPHS}\n`,
	lists: "- a\n- b\n\nprose\n\n1. a\n\n2. b\n\n3) c",
	"loose lists": "- a\n\n- b\n\n* c\n\n+ d",
	"nested list": "- item\n\n  continued\n\n  ```\n  code\n\n  more\n  ```\n\nafter",
	fenced: "Intro.\n\n```ts\na\n\nb\n```\n\n~~~\nx\n\ny\n~~~\n\nend",
	indented: "Intro.\n\n    a\n\n    b\n\nprose\n\n\tc\n\n\td\n\nend",
	blockquotes: "> a\n>\n> b\n\n> c\n\nlazy\n> d\ncontinued\n\nend",
	"HTML blocks": "<div>\n\ninside\n\n</div>\n\ntext\n\n<!-- c\n\nc -->\n\nend",
	tables: "| a | b |\n|---|---|\n| 1 | 2 |\n\nend",
	headings: "# H1\n\ntext\n\nSetext\n===\n\n---\n\n## H2\n\nend",
	"display math": "Intro\n\n$$\na\n\nb\n$$\n\ntext\n\n\\[\nx\n\ny\n\\]\n\nend",
	mermaid: "Intro\n\n```mermaid\ngraph TD\n  A --> B\n```\n\nAfter",
	images: "Look: ![chart](https://example.com/chart.png \"Demo\")\n\nDone",
	"unclosed math": `Intro\n\n$$\nx = 1\n\n${PARAGRAPHS}`,
	references: "See [the docs][d].\n\nMiddle.\n\n[d]: https://example.com\n\nAfter [d].",
	whitespace: "a\n\n\u00a0\n\nb\n\n \n\nc\n\n\u00a0x\n\nd",
	CRLF: "a\r\n\r\nb\r\n\r\nc",
};

it.each(Object.entries(STREAM_DOCS))("matches one-shot rendering at each streamed prefix: %s", (_name, doc) => {
	let prefix = EMPTY;
	for (let len = 1; len <= doc.length; len++) {
		const text = doc.slice(0, len);
		const streamed = renderStreamingMarkdown(text, prefix);
		expect(`<div class="tr-md">${streamed.html}</div>`).toBe(render(text));
		prefix = streamed.prefix;
	}
});

it("freezes settled blocks, but invalidates them when text is rewritten", () => {
	const { prefix } = renderStreamingMarkdown(`${PARAGRAPHS}\n\nTail`, EMPTY);
	expect(prefix.source).toBe(`${PARAGRAPHS}\n\n`);
	const rewritten = renderStreamingMarkdown("uno\n\ntwo", prefix);
	expect(`<div class="tr-md">${rewritten.html}</div>`).toBe(render("uno\n\ntwo"));
});

it("renders safe markdown images, marks host-local paths, and strips unsafe image schemes", () => {
	const pngData = "data:image/png;base64,iVBORw0KGgo=";
	const html = render(
		[
			`![ok](https://example.com/a.png "Caption")`,
			`![inline](${pngData})`,
			`![local](/home/claire/out/diagram.png)`,
			`![file](file:///tmp/shot.webp)`,
			`![xss](javascript:alert(1))`,
			`![svg](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)`,
		].join("\n\n"),
	);
	expect(html).toContain('class="tr-md-img" src="https://example.com/a.png"');
	expect(html).toContain('<span class="tr-md-img-cap">Caption</span>');
	expect(html).toContain(`src="${pngData}"`);
	expect(html).toContain('class="tr-img-local" title="/home/claire/out/diagram.png">local (local file)');
	expect(html).toContain('class="tr-img-local" title="/tmp/shot.webp">file (local file)');
	expect(html).not.toContain("javascript:alert");
	expect(html).not.toContain("image/svg+xml");
	expect(html).toContain("<p>xss</p>");
	expect(html).toContain("<p>svg</p>");
});

it("emits mermaid containers and upgrades settled blocks with SVG, theme updates, and syntax error fallback", async () => {
	const html = render("```mermaid\ngraph TD\n  A --> B\n```\n\n```mermaid\nbad syntax\n```");
	expect(html).toContain('class="tr-mermaid" data-mermaid="1"');
	expect(html).toContain("A --&gt; B");

	const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
	const root = document.querySelector(".tr-md") as unknown as HTMLElement;
	let activeTheme: "dark" | "light" = "dark";
	const renderedCalls: Array<{ source: string; theme: string }> = [];

	registerMermaidRenderer(
		async (source, theme) => {
			renderedCalls.push({ source, theme });
			if (source.includes("bad syntax")) throw new Error("Parse error on line 1");
			return `<svg data-theme="${theme}"><text>${source}</text></svg>`;
		},
		{ get: () => activeTheme, subscribe: () => () => {} },
	);

	// Respects maxChildIndex (streaming): only first block upgraded when limit is 1.
	upgradeMermaidBlocks(root, { maxChildIndex: 1 });
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(renderedCalls).toHaveLength(1);
	expect(root.querySelectorAll(".tr-mermaid-svg")).toHaveLength(1);
	expect(root.querySelector(".tr-mermaid-svg")?.innerHTML).toContain('data-theme="dark"');

	// Upgrading all renders the second block and surfaces a syntax error without dropping source.
	upgradeMermaidBlocks(root);
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(renderedCalls).toHaveLength(2);
	expect(root.querySelector(".tr-mermaid-err")?.textContent).toContain("mermaid syntax error: Parse error on line 1");

	// Theme switch re-renders valid diagrams in the new theme.
	activeTheme = "light";
	upgradeMermaidBlocks(root);
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(root.querySelector(".tr-mermaid-svg")?.innerHTML).toContain('data-theme="light"');
});
