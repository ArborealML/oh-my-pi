import { beforeAll, expect, it } from "bun:test";
import { signal, type TextEdit, UiNode } from "@oh-my-pi/pi-tui";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { CompanionAnswerRejected, CompanionBridge, type CompanionDialog } from "../../../src/modes/companion-bridge";
import { ExtensionUiController } from "../../../src/modes/controllers/extension-ui-controller";
import { initTheme } from "../../../src/ui/theme/service";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";

beforeAll(() => initTheme());

const image = { type: "image", mimeType: "image/png", data: "AAAA" } as const;
const illustratedFields = `<form>
	<pre class="mermaid">graph TD; A --> B</pre>
	<label>Message<textarea name="message"></textarea></label>
	<fieldset><legend>Database</legend>
	<label><input type="radio" name="db" value="sqlite" checked>SQLite</label>
	<label><input type="radio" name="db" value="postgres">PostgreSQL</label>
	</fieldset></form>`;

function harness() {
	const ctx = createInteractiveModeContext({
		async handleImagePaste() {
			ctx.promptPasteTarget!.attachImage(image, { width: 20, height: 10 });
			return true;
		},
	});
	const mounts = new Set<{ current: CompanionDialog | undefined }>();
	const bridge = {
		presentDialog(dialog?: CompanionDialog) {
			const mount = { current: dialog };
			mounts.add(mount);
			return Object.assign(() => mounts.delete(mount), {
				update: (current?: CompanionDialog) => {
					mount.current = current;
				},
			});
		},
	};
	const controller = new ExtensionUiController(ctx, () => bridge as unknown as CompanionBridge);
	return {
		ctx,
		controller,
		page: () => [...mounts].at(-1)?.current,
		choose(label: string, text?: string) {
			const page = [...mounts].at(-1)?.current;
			if (!page) throw new Error("No dialog is open");
			const index = page.options.findIndex(option => option === label || option.startsWith(`${label}\n`));
			if (index < 0) throw new Error(`Missing ${label}: ${page.options.join(", ")}`);
			page.answer(index, text);
		},
	};
}

it("invalidates a typed input after a local edit and does not confuse empty submit with cancel", async () => {
	const h = harness();
	const terminal = attachTerminal(h.ctx);
	const first = h.controller.showHookInput("Name");
	const before = h.page()!;
	terminal.type("local");
	expect(h.page()?.input?.value).toBe("local");
	expect(() => before.answer(0, "stale")).toThrow(/changed/i);
	h.page()!.answer(null);
	expect(await first).toBeUndefined();
	const next = h.controller.showHookInput("New name");
	h.choose("Submit", "");
	expect(await next).toBe("");
	expect(h.page()).toBeUndefined();
});

it("retires the published dialog on local dismissal and opens the queued question", async () => {
	const h = harness();
	attachTerminal(h.ctx);
	const first = h.controller.showHookInput("First");
	const old = h.page()!;
	const second = h.controller.showHookInput("Second");
	h.controller.hideHookInput();
	expect(await first).toBeUndefined();
	expect(h.page()?.title).toBe("Second");
	expect(() => old.answer(0, "late")).toThrow();
	h.choose("Submit", "second answer");
	expect(await second).toBe("second answer");
});

it("accepts multiline edits and does not offer a secret text input", async () => {
	const h = harness();
	attachTerminal(h.ctx);
	const editor = h.controller.showHookEditor("Edit", "old\nlines");
	expect(h.page()?.input).toEqual({ value: "old\nlines", multiline: true });
	h.choose("Submit", "new\nlines");
	expect(await editor).toBe("new\nlines");
	const abort = new AbortController();
	const secret = h.controller.showHookInput("Secret", undefined, { secret: true, signal: abort.signal });
	expect(h.page()).toBeUndefined();
	abort.abort();
	expect(await secret).toBeUndefined();
});

it("shares only opted-in command dialogs and does not request a wait notification", async () => {
	const h = harness();
	attachTerminal(h.ctx);
	const local = h.controller.showHookEditor("Local draft", "private", undefined, { kind: "user" });
	expect(h.page()).toBeUndefined();
	h.controller.hideHookEditor();
	expect(await local).toBeUndefined();
	const command = h.controller.showHookEditor("Objective", undefined, undefined, {
		promptStyle: true,
		kind: "companion",
	});
	expect(h.page()?.humanWait).toBe(false);
	h.choose("Submit", "First line\nSecond line");
	expect(await command).toBe("First line\nSecond line");
	const confirm = h.controller.showHookConfirm("Drop?", "Confirm", undefined, { kind: "companion" });
	expect(h.page()?.humanWait).toBe(false);
	h.page()!.answer(null);
	expect(await confirm).toBe(false);
});

it("returns to the ask options when the custom-answer editor is cancelled", async () => {
	const h = harness();
	attachTerminal(h.ctx);
	const result = h.controller.showAskDialog([
		{ id: "database", question: "Which database?", options: [{ label: "SQLite" }, { label: "PostgreSQL" }] },
	]);
	const options = h.page()!;
	const other = options.options.findIndex(label => /other/i.test(label));
	options.answer(other);
	const editor = h.page()!;
	expect(editor.input?.multiline).toBe(true);
	expect(() => options.answer(0)).toThrow(/changed/i);
	editor.answer(null);
	await Promise.resolve();
	await Promise.resolve();
	h.choose("PostgreSQL");
	expect(await result).toMatchObject({ kind: "submit", results: [{ selectedOptions: ["PostgreSQL"] }] });
});

it("keeps hidden form values on the host and preserves decline separately from cancellation", async () => {
	const h = harness();
	attachTerminal(h.ctx);
	const html = `<form><input type="hidden" name="key" value="server-only">
		<label>Message<textarea name="message">before</textarea></label>
		<fieldset><legend>Database</legend>
		<label><input type="radio" name="db" value="sqlite" checked>SQLite</label>
		<label><input type="radio" name="db" value="postgres">PostgreSQL</label>
		<label><input type="radio" name="db" value="disabled" disabled>Unavailable</label>
		</fieldset></form>`;
	const form = h.controller.showDeclinableFormDialog(html);
	expect(JSON.stringify(h.page())).not.toContain("server-only");
	h.choose("Message");
	expect(h.page()?.input).toEqual({ value: "before", multiline: true });
	h.choose("Submit", "after\ntext");
	h.choose("Database");
	expect(h.page()?.options).not.toContain("Unavailable");
	h.choose("PostgreSQL");
	h.choose("Submit");
	expect(await form).toEqual({ data: { key: "server-only", message: "after\ntext", db: "postgres" } });
	const declined = h.controller.showDeclinableFormDialog(html);
	h.choose("Decline");
	expect(await declined).toBe("decline");
	const cancelled = h.controller.showDeclinableFormDialog(html);
	h.page()!.answer(null);
	expect(await cancelled).toBe("cancel");
});

it("rejects a changed option note while the illustrated form is hidden and lets the same editor retry", async () => {
	const h = harness();
	const terminal = attachTerminal(h.ctx);
	const abort = new AbortController();
	try {
		const result = h.controller.showFormDialog(illustratedFields, { signal: abort.signal });
		h.choose("Database");
		h.choose("Add an option note");
		h.choose("[Selected] SQLite");
		terminal.type("original");
		const editor = h.page()!;
		terminal.press("alt+h");
		expect(() => editor.answer(0, "updated")).toThrow(CompanionAnswerRejected);
		expect(h.page()?.input?.value).toBe("original");
		terminal.press("alt+h");
		editor.answer(0, "updated");
		h.choose("Done");
		h.choose("Submit");
		expect(await result).toMatchObject({ notes: [{ option: "SQLite", text: "updated" }] });
	} finally {
		abort.abort();
		terminal.dispose();
	}
});

it.each(["Message", "Other", "Note"] as const)(
	"keeps a pasted image in a remotely rewritten illustrated form %s",
	async box => {
		const h = harness();
		const terminal = attachTerminal(h.ctx);
		const abort = new AbortController();
		try {
			const result = h.controller.showFormDialog(illustratedFields, { signal: abort.signal, acceptImages: true });
			if (box === "Message") h.choose("Message");
			else {
				h.choose("Database");
				if (box === "Other") h.choose("Other (type your own)");
				else {
					h.choose("Add an option note");
					h.choose("[Selected] SQLite");
				}
			}
			terminal.paste("before ");
			terminal.paste("");
			terminal.paste(" after");
			const local = h.page()!.input!.value;
			const marker = local.slice("before ".length, -" after".length);
			h.choose("Submit", `see ${marker} for details`);
			if (box === "Note") h.choose("Done");
			h.choose("Submit");
			const answer = await result;
			if (box === "Note") {
				expect(answer?.notes).toMatchObject([
					{ option: "SQLite", text: "see [Image #1, 20x10] for details", images: [image] },
				]);
			} else {
				const name = box === "Message" ? "message" : "db";
				expect(answer?.data[name]).toBe("see [Image #1, 20x10] for details");
				expect(answer?.images?.get(name)).toEqual([image]);
			}
		} finally {
			abort.abort();
			terminal.dispose();
		}
	},
);

it("rejects remote edits that remove or duplicate an image marker without losing the answer or its image", async () => {
	const h = harness();
	const terminal = attachTerminal(h.ctx);
	const abort = new AbortController();
	try {
		const result = h.controller.showFormDialog(illustratedFields, { signal: abort.signal, acceptImages: true });
		h.choose("Message");
		terminal.paste("");
		const editor = h.page()!;
		const marker = editor.input!.value;
		expect(() => editor.answer(0, "no image")).toThrow(/image/i);
		expect(() => editor.answer(0, `${marker} ${marker}`)).toThrow(/image/i);
		expect(h.page()?.input?.value).toBe(marker);
		editor.answer(0, `${marker} appended`);
		h.choose("Submit");
		const answer = await result;
		expect(answer?.data.message).toBe("[Image #1, 20x10] appended");
		expect(answer?.images?.get("message")).toEqual([image]);
	} finally {
		abort.abort();
		terminal.dispose();
	}
});

it("rejects a stale overview after the terminal edits a long answer with the same preview", async () => {
	const h = harness();
	const terminal = attachTerminal(h.ctx);
	const abort = new AbortController();
	try {
		const result = h.controller.showFormDialog(illustratedFields, { signal: abort.signal });
		const text = "界".repeat(1_000);
		h.choose("Message");
		h.choose("Submit", text);
		const old = h.page()!;
		const submit = old.options.indexOf("Submit");
		expect(submit).toBeGreaterThanOrEqual(0);
		terminal.type("!");
		expect(h.page()?.options).toEqual(old.options);
		expect(() => old.answer(submit)).toThrow(CompanionAnswerRejected);
		expect(() => old.answer(null)).toThrow(CompanionAnswerRejected);
		h.choose("Submit");
		expect(await result).toEqual({ data: { message: `${text}!`, db: "sqlite" } });
	} finally {
		abort.abort();
		terminal.dispose();
	}
});

it("keeps the Companion overview answerable after a long UTF-8 answer and submits the full value", async () => {
	type State = { decision?: { id: string; options: string[]; input?: { value: string } }; notice?: string };
	const states: State[] = [];
	let arrived = Promise.withResolvers<void>();
	let peer: Bun.ServerWebSocket<undefined> | undefined;
	const server = Bun.serve<undefined>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (!server.upgrade(request)) return new Response(null, { status: 400 });
		},
		websocket: {
			open(socket) {
				peer = socket;
			},
			message(_socket, message) {
				if (typeof message !== "string") return;
				const frame = JSON.parse(message) as { type: string; state: State };
				if (frame.type !== "state") return;
				states.push(frame.state);
				arrived.resolve();
				arrived = Promise.withResolvers<void>();
			},
		},
	});
	const id = "form-test";
	const bridge = new CompanionBridge(
		{ port: server.port!, token: "TestCompanionBearerToken0123456789012345" },
		{
			view: () => ({
				id,
				title: "Form test",
				project: "/test",
				busy: false,
				terminalOnly: false,
				transitioning: false,
				navigation: 0,
				transcriptEpoch: 0,
				messages: [],
				partial: null,
			}),
			commands: () => [],
			async submit() {},
			mask: text => text,
		},
	);
	const ctx = createInteractiveModeContext();
	const terminal = attachTerminal(ctx);
	const abort = new AbortController();
	try {
		const controller = new ExtensionUiController(ctx, () => bridge);
		const result = controller.showFormDialog(illustratedFields, { signal: abort.signal });
		bridge.start();
		const receive = async () => {
			while (!states.length) await arrived.promise;
			return states.shift()!;
		};
		const choose = (decision: NonNullable<State["decision"]>, label: string, text?: string) => {
			const choice = decision.options.findIndex(option => option.split("\n", 1)[0] === label);
			expect(choice).toBeGreaterThanOrEqual(0);
			peer!.send(
				JSON.stringify({ type: "answer", id, request: crypto.randomUUID(), decision: decision.id, choice, text }),
			);
		};
		choose((await receive()).decision!, "Message");
		const editor = (await receive()).decision!;
		expect(editor.input?.value).toBe("");
		const text = "界".repeat(1_000);
		choose(editor, "Submit", text);
		const overview = await receive();
		expect(overview.notice).toBeUndefined();
		expect(overview.decision?.options.join("\n")).not.toContain(text);
		choose(overview.decision!, "Submit");
		expect(await result).toEqual({ data: { message: text, db: "sqlite" } });
	} finally {
		abort.abort();
		bridge.close();
		server.stop(true);
		terminal.dispose();
	}
});

it("keeps a form with password fields in the terminal even when it has explanatory media", async () => {
	const h = harness();
	attachTerminal(h.ctx);
	const abort = new AbortController();
	const result = h.controller.showFormDialog(
		`<form><input type="hidden" name="proof" value="host-only">
		<pre class="mermaid">graph TD; A --> B</pre>
		<label>Password<input name="password" type="password" value="private"></label>
		<label>Notes<input name="notes"></label></form>`,
		{ signal: abort.signal },
	);
	expect(h.page()).toBeUndefined();
	abort.abort();
	expect(await result).toBeUndefined();
});

it("pairs each deck card and its note editor with its own diagram", async () => {
	const h = harness();
	const terminal = attachTerminal(h.ctx);
	const first = "graph TD; Start --> Review";
	const second = "sequenceDiagram\n A->>B: Ready";
	const result = h.controller.showFormDialog(`<form><p>Review both checks.</p><booldeck yes="Keep" no="Drop">
		<card name="review"><p>Keep the review?</p><pre class="mermaid">${first}</pre></card>
		<card name="ready"><p>Mark as ready?</p><p>Only once reviewed.</p><pre class="mermaid">${second}</pre></card>
		</booldeck></form>`);
	const review = h.page()!;
	expect(review.context).toContain("Review both checks.");
	expect(review.media).toMatchObject([{ kind: "mermaid", source: first }]);
	h.choose("Add note");
	const stale = h.page()!;
	expect(stale.media).toMatchObject([{ kind: "mermaid", source: first }]);
	terminal.type("local");
	expect(() => stale.answer(0, "lost")).toThrow(/changed/i);
	h.choose("Submit", `${h.page()!.input!.value} and remote`);
	h.choose("Keep");
	expect(h.page()?.title).toContain("Mark as ready?");
	expect(h.page()?.context).toContain("Only once reviewed.");
	expect(h.page()?.media).toMatchObject([{ kind: "mermaid", source: second }]);
	expect(() => review.answer(1)).toThrow(/changed/i);
	h.choose("Back");
	expect(h.page()?.media).toMatchObject([{ kind: "mermaid", source: first }]);
	h.choose("Add note");
	expect(h.page()?.input?.value).toBe("local and remote");
	h.choose("Submit", "local and remote");
	h.choose("Keep");
	h.choose("Drop");
	h.choose("Submit");
	expect(await result).toEqual({
		data: { review: true, ready: false },
		notes: [{ name: "review", question: "Keep the review?", option: "Keep", value: true, text: "local and remote" }],
	});
});

it("reselects a saved Other radio answer without editing its text", async () => {
	const h = harness();
	attachTerminal(h.ctx);
	const form = h.controller.showDeclinableFormDialog(`<form><fieldset><legend>Database</legend>
		<label><input type="radio" name="db" value="sqlite">SQLite</label>
		<label><input type="radio" name="db" value="postgres">PostgreSQL</label>
		</fieldset></form>`);
	h.choose("Database");
	h.choose("Other (type your own)");
	h.choose("Submit", "DuckDB");
	h.choose("Database");
	h.choose("SQLite");
	h.choose("Database");
	h.choose("Other (type your own)");
	expect(h.page()?.input?.value).toBe("DuckDB");
	h.choose("Submit", "DuckDB");
	h.choose("Submit");
	expect(await form).toEqual({ data: { db: "DuckDB" } });
});

it("searches through the mounted selector and picks its source value", async () => {
	const h = harness();
	attachTerminal(h.ctx);
	const loaded = Promise.withResolvers<void>();
	const result = h.controller.showSearchSelector("Find a project", {
		debounceMs: 0,
		async search(query) {
			if (query !== "project") return { items: [] };
			loaded.resolve();
			return { items: [{ label: "Project label", value: "project-id" }] };
		},
	});
	h.choose("Edit search");
	h.choose("Submit", "project");
	await loaded.promise;
	await Promise.resolve();
	h.choose("Project label");
	expect(await result).toBe("project-id");
});

it("pastes through host interceptors into a focused custom editor without including the transcript", async () => {
	const h = harness();
	const terminal = memoryTerminal({ columns: 50, rows: 16 });
	await h.ctx.shell.start({ native: false, theme: currentTheme, driver: terminal.options });
	const abort = new AbortController();
	let view: Promise<void> | undefined;
	try {
		h.ctx.shell.transcript.append(() => new UiNode("text", { text: "unrelated transcript" }));
		const draft = signal("widget text");
		const editor = new UiNode("editor", {
			text: draft,
			onEdit: (edit: TextEdit) =>
				draft.set(draft.peek().slice(0, edit.from) + edit.text + draft.peek().slice(edit.to)),
		});
		h.ctx.shell.interceptInput(event =>
			event.type === "paste" ? [{ type: "paste", paste: { text: "intercepted" } }] : false,
		);
		const opened = Promise.withResolvers<void>();
		view = h.controller.showHookCustom<void>(() => new UiNode("col", { children: [editor] }), {
			overlay: true,
			humanWait: true,
			signal: abort.signal,
			onHandle: () => {
				h.ctx.shell.focus(editor);
				opened.resolve();
			},
		});
		await opened.promise;
		await h.ctx.shell.nextFrame();
		const page = h.page()!;
		expect(page.title).toContain("widget text");
		expect(page.title).not.toContain("unrelated transcript");
		expect(page.humanWait).toBe(true);
		h.choose("Paste", "remote");
		expect(draft()).toContain("intercepted");
		expect(draft()).not.toContain("remote");
		h.ctx.shell.focus(h.ctx.composer.field);
		expect(() => page.answer(page.options.indexOf("Paste"), "too late")).toThrow(/changed/i);
		expect(h.ctx.composer.text()).toBe("");
	} finally {
		abort.abort();
		await view?.catch(() => undefined);
		h.ctx.shell.overlays.closeAll();
		await h.ctx.shell.stop();
		h.ctx.shell.surface.dispose();
	}
});
