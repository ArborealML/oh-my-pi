import { beforeAll, expect, it } from "bun:test";
import { signal, type TextEdit, UiNode } from "@oh-my-pi/pi-tui";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { CompanionBridge, CompanionDialog } from "../../../src/modes/companion-bridge";
import { ExtensionUiController } from "../../../src/modes/controllers/extension-ui-controller";
import { initTheme } from "../../../src/ui/theme/service";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";

beforeAll(() => initTheme());

function harness() {
	const ctx = createInteractiveModeContext();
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
