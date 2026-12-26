/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as tui from "@oh-my-pi/pi-tui";
import { createRoot, effect, type Host, isSettled, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { findNode } from "@oh-my-pi/pi-coding-agent/ui/node-tree";
import { Overlays, Shell, Transcript, type TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { nativeShell } from "../../helpers/native-shell";

/** The node Tern receives for a single-node block. */
const content = (block: TranscriptBlock): UiNode => block.native()[0]!;

/** A transcript attached to a host whose `retired` set marks blocks already in scrollback. */
function attachedTranscript() {
	const transcript = new Transcript();
	const retired = new Set<UiNode>();
	let replays = 0;
	transcript.attach({
		retired: node => retired.has(node),
		contentInHistory: () => false,
		replayHistory: () => replays++,
		redescribe: () => {},
		renew: () => {},
	});
	return { transcript, retired, replays: () => replays };
}

describe("Transcript", () => {
	it("keeps borrowed rows alive on aborted repairs and disposes displaced rows only on commit", () => {
		const transcript = new Transcript();
		const a = transcript.append(() => <text text="a" />);
		const b = transcript.append(() => <text text="b" />);
		transcript.remember(a, () => "same-key");
		transcript.remember(b, () => "same-key");
		transcript.stage();
		const worker = transcript.append(() => <text text="worker" />);
		transcript.commit({ parkExcept: new Set() });

		const committed: string[] = [];
		const cancelled: string[] = [];
		transcript.stageRepair();
		expect(transcript.reuse("same-key", block => block === b)).toBe(b);
		transcript.onRepairCommit(
			b,
			() => committed.push("discarded"),
			() => cancelled.push("b"),
		);
		const draft = transcript.append(() => <text text="draft" />);
		transcript.abort();
		expect(draft.node.disposed).toBe(true);
		expect(b.node.disposed).toBe(false);
		expect(transcript.shownBlocks()).toEqual([worker]);

		transcript.stageRepair();
		transcript.reuse("same-key", block => block === a);
		transcript.onRepairCommit(
			a,
			() => committed.push("removed"),
			() => cancelled.push("a"),
		);
		transcript.remove(a);
		transcript.reuse("same-key", block => block === b);
		transcript.onRepairCommit(b, () => committed.push("kept"));
		transcript.commit();
		expect(transcript.shownBlocks()).toEqual([b]);
		expect(a.node.disposed).toBe(true);
		expect(worker.node.disposed).toBe(true);
		expect(cancelled).toEqual(["b", "a"]);
		expect(committed).toEqual(["kept"]);
		transcript.clear();
	});

	it("wraps runs of compact blocks for Tern and packs them in the terminal", () => {
		const transcript = new Transcript();
		const a = transcript.append(() => <text text="a" />);
		const c1 = transcript.append(() => <text text="c1" />, { compact: () => true });
		const c2 = transcript.append(() => <text text="c2" />, { compact: () => true });
		createRoot(() => {
			const nodes = transcript.nativeNodes();
			expect(nodes).toHaveLength(2);
			// Tern gets each block's content, not the terminal's edge-trimming wrapper.
			expect(nodes[0]).toBe(content(a));
			expect(nodes[0]!.kind).toBe("text");
			const run = nodes[1]!;
			expect(run.kind).toBe("col");
			expect(run.props()).toMatchObject({ role: "omp.compact", gap: "none" });
			expect(run.children()).toEqual([content(c1), content(c2)]);

			// The run keeps its wrapper while it grows, and settles with its last member.
			const c3 = transcript.append(() => <text text="c3" />, { compact: () => true });
			const grown = transcript.nativeNodes();
			expect(grown[1]).toBe(run);
			expect(run.children()).toEqual([content(c1), content(c2), content(c3)]);
			for (const block of [c1, c2]) transcript.settle(block);
			transcript.nativeNodes();
			expect(isSettled(run)).toBe(false);
			transcript.settle(c3);
			transcript.nativeNodes();
			expect(isSettled(run)).toBe(true);
		});
		expect(transcript.separator(c1.node, c2.node)).toBe(0);
		expect(transcript.separator(a.node, c1.node)).toBe(1);
	});

	it("puts an inline block's children in Tern's main region themselves", () => {
		const transcript = new Transcript();
		transcript.append(
			() => (
				<col role="omp.welcome.block">
					<spacer size="sm" />
					<card role="omp.welcome" />
					<spacer size="sm" />
				</col>
			),
			{ spacedBelow: true, inline: true },
		);
		createRoot(() => {
			expect(transcript.nativeNodes().map(node => node.kind)).toEqual(["spacer", "card", "spacer"]);
		});
	});

	it("keeps a reader's ordered snapshot intact across append, insert and removal", () => {
		const transcript = new Transcript();
		const last = transcript.append(() => <text text="tail" />);
		const snapshot = transcript.blocks();
		transcript.setInsertionPoint(last);
		const first = transcript.append(() => <text text="first" />);
		transcript.setInsertionPoint(undefined);
		const next = transcript.append(() => <text text="next" />);
		const ordered = transcript.blocks();
		transcript.remove(last);
		expect(snapshot).toEqual([last]);
		expect(ordered).toEqual([first, last, next]);
		expect(transcript.blocks()).toEqual([first, next]);
		transcript.clear();
	});

	it("leaves a lone compact block bare and follows compactness changes", () => {
		const transcript = new Transcript();
		const compact = signal(false);
		const b1 = transcript.append(() => <text text="b1" />, { compact: () => true });
		const b2 = transcript.append(() => <text text="b2" />, { compact });
		createRoot(() => {
			expect(transcript.nativeNodes()).toEqual([content(b1), content(b2)]);
			compact.set(true);
			const [run] = transcript.nativeNodes();
			expect(run!.children()).toEqual([content(b1), content(b2)]);
			compact.set(false);
			expect(transcript.nativeNodes()).toEqual([content(b1), content(b2)]);
			expect(run!.disposed).toBe(true);
		});
	});

	it("rebuilds scrollback once when removed blocks had rows there", () => {
		const { transcript, retired, replays } = attachedTranscript();
		const blocks = ["a", "b", "c"].map(t => transcript.append(() => <text text={t} />));
		retired.add(blocks[1]!.node);

		expect(transcript.truncate(blocks[2]!)).toBe(true);
		expect(replays()).toBe(0);
		expect(transcript.truncate(blocks[0]!, { replay: false })).toBe(false);
		expect(transcript.length).toBe(2);
		expect(transcript.truncate(blocks[0]!)).toBe(true);
		expect(replays()).toBe(1);
		expect(transcript.length).toBe(0);
		expect(blocks[0]!.node.disposed).toBe(true);
	});

	it("retains the kept blocks in one update of the region and replays scrollback once", () => {
		const { transcript, retired, replays } = attachedTranscript();
		const blocks = ["a", "b", "c", "d", "e"].map(t => transcript.append(() => <text text={t} />));
		retired.add(blocks[0]!.node);
		retired.add(blocks[2]!.node);
		createRoot(dispose => {
			const seen: number[] = [];
			effect(() => {
				seen.push(transcript.nodes().length);
			});
			transcript.retain(new Set([blocks[1]!, blocks[4]!]));
			// Every removal lands in one write: the main region is recomputed once, not per removed block.
			expect(seen).toEqual([5, 2]);
			// Keeping every block (one of them in scrollback) writes nothing and replays nothing.
			retired.add(blocks[1]!.node);
			transcript.retain(new Set([blocks[1]!, blocks[4]!]));
			expect(seen).toEqual([5, 2]);
			expect(replays()).toBe(1);
			dispose();
		});
		expect(transcript.blocks()).toEqual([blocks[1]!, blocks[4]!]);
		expect(replays()).toBe(1);
		expect([0, 2, 3].map(i => blocks[i]!.node.disposed)).toEqual([true, true, true]);
		expect(blocks[1]!.node.disposed).toBe(false);
	});
});

describe("Overlays", () => {
	function setup() {
		const focused = signal<UiNode | null>(null);
		const home = (<editor />) as UiNode;
		const overlays = new Overlays({ focused, focus: node => focused.set(node), fallback: () => home });
		focused.set(home);
		return { focused, home, overlays };
	}

	it("takes focus on open and gives it back on close", () => {
		const { focused, home, overlays } = setup();
		const first = overlays.show(() => <picker />);
		expect(focused()).toBe(first.node);
		const second = overlays.show(() => <picker />);
		second.close();
		expect(focused()).toBe(first.node);
		first.close();
		expect(focused()).toBe(home);
		expect(overlays.open()).toBe(false);
	});

	it("falls back to home when the previous holder is gone, and toasts never take focus", () => {
		const { focused, home, overlays } = setup();
		const first = overlays.show(() => <picker />);
		const second = overlays.show(
			() => (
				<overlay>
					<input key="field" />
				</overlay>
			),
			{ focus: root => root.children()[0]! },
		);
		const field = second.node.children()[0]!;
		expect(focused()).toBe(field);
		first.close();
		second.close();
		expect(focused()).toBe(home);

		let closed = 0;
		const toast = overlays.show(() => <toast text="hi" />, { focus: false, onClose: () => closed++ });
		expect(focused()).toBe(home);
		toast.close();
		toast.close();
		expect(closed).toBe(1);
	});

	it("moves focus with its selector when the focused pick leaves the tree and comes back, unless focus moved away", () => {
		const { focused, overlays } = setup();
		const shown = signal(true);
		// Built once and only re-inserted, like a draft field a dialog hides: leaving the tree does not dispose it.
		const field = (<input key="field" />) as UiNode;
		const sheet = overlays.show(
			() => (
				<overlay>
					<col key="body">{() => shown() && field}</col>
				</overlay>
			),
			{ focus: root => findNode(root, node => node.kind === "input") ?? root },
		);
		expect(focused()).toBe(field);

		shown.set(false);
		expect(field.disposed).toBe(false);
		expect(focused()).toBe(sheet.node);
		shown.set(true);
		expect(focused()).toBe(field);

		const elsewhere = (<editor />) as UiNode;
		focused.set(elsewhere);
		shown.set(false);
		expect(focused()).toBe(elsewhere);
		sheet.close();
	});
});

describe("Shell", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function flushMicrotasks(): Promise<void> {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	}

	it("a stop issued while the host is starting settles only once that host is handed back", async () => {
		const starting = Promise.withResolvers<Host>();
		const handedBack = Promise.withResolvers<void>();
		const stopHost = vi.fn(() => handedBack.promise);
		vi.spyOn(tui, "startHost").mockReturnValue(starting.promise);
		const shell = new Shell();
		const started = shell.start({ theme: currentTheme, native: false });
		let stopped = false;
		const stopping = shell.stop().then(() => {
			stopped = true;
		});

		starting.resolve({ stop: stopHost } as unknown as Host);
		await flushMicrotasks();
		expect(stopHost).toHaveBeenCalledTimes(1);
		expect(stopped).toBe(false);

		handedBack.resolve();
		await Promise.all([started, stopping]);
		expect(shell.host).toBeUndefined();
	});

	/** A memory terminal whose final flush resolves only when `flush` (if set) does. */
	function heldTerminal(): { driver: TerminalDriverOptions; flush: { current?: () => Promise<void> } } {
		const term = memoryTerminal({ columns: 80, rows: 24 });
		const flush: { current?: () => Promise<void> } = {};
		const driver: TerminalDriverOptions = {
			...term.options,
			sink: {
				write: data => term.options.sink!.write(data),
				flush: () => flush.current?.() ?? Promise.resolve(),
			},
		};
		return { driver, flush };
	}

	it("projects only the current canvas and delivers keyboard, paste, click, wheel and Escape within it", async () => {
		const shell = new Shell();
		const term = memoryTerminal({ columns: 64, rows: 16 });
		const status = signal("Ready");
		const globalKeys = vi.fn(() => true);
		await shell.start({ theme: currentTheme, native: false, driver: term.options });
		shell.transcript.append(() => <text text="Unrelated transcript" />);
		shell.addGlobalKeyHandler(globalKeys);
		const handle = shell.overlays.show(
			() => (
				<overlay>
					<canvas
						paint={() => [`Dialog: ${status()}`]}
						onKey={key => {
							if (key.id === "escape") handle.close();
							else if (key.id === "enter") status.set("Entered");
							else return false;
							return true;
						}}
						onPaste={paste => {
							status.set(paste.text);
							return true;
						}}
						onMouse={mouse => {
							if (mouse.button === "wheel-down") status.set("Scrolled");
							else if (mouse.button === "left" && mouse.col === 0 && mouse.row === 0) status.set("Clicked");
							else return false;
							return true;
						}}
					/>
				</overlay>
			),
			{ focus: root => root.children()[0]!, managedDialog: () => true },
		);
		try {
			const first = shell.projectManagedDialog(handle.node, 80, 24)!;
			expect(first.lines.join("\n")).toContain("Dialog: Ready");
			expect(first.lines.join("\n")).not.toContain("Unrelated transcript");
			expect(shell.projectOverlay(80, 24)).toBeUndefined();
			shell.host!.presentNow();
			expect(shell.projectManagedDialog(handle.node, 80, 24)).toBe(first);

			const globalsBefore = globalKeys.mock.calls.length;
			const enter = { type: "key", key: { id: "enter", raw: "\r", kind: "press" } } as const;
			expect(first.dispatch(enter)).toBe(true);
			expect(status()).toBe("Entered");
			expect(first.dispatch(enter)).toBe(false);

			const current = shell.projectManagedDialog(handle.node, 80, 24)!;
			expect(current.dispatch({ type: "paste", paste: { text: "Pasted" } })).toBe(true);
			expect(status()).toBe("Pasted");
			for (const [button, expected] of [
				["left", "Clicked"],
				["wheel-down", "Scrolled"],
			] as const) {
				const frame = shell.projectManagedDialog(handle.node, 80, 24)!;
				const row = frame.lines.findIndex(line => line.includes("Dialog:"));
				expect(frame.dispatch({ type: "mouse", mouse: { row, col: 2, button, action: "press", mods: [] } })).toBe(
					true,
				);
				expect(status()).toBe(expected);
			}

			expect(shell.cancelManagedDialog(handle.node)).toBe(true);
			expect(shell.overlays.open()).toBe(false);
			expect(shell.cancelManagedDialog(handle.node)).toBe(false);
			expect(globalKeys.mock.calls).toHaveLength(globalsBefore);
		} finally {
			shell.overlays.closeAll();
			shell.transcript.clear();
			await shell.stop();
		}
	});

	it("only projects an opted-in editor-area owner in Tern and stops typing when focus moves", async () => {
		await using ui = await nativeShell();
		const { shell } = ui;
		const text = signal("");
		const type = (key: tui.KeyEvent): boolean => {
			if (!key.text) return false;
			text.set(text() + key.text);
			if (key.text === "界") {
				shell.overlays.show(() => <overlay head="Next dialog" onKey={() => true} />);
			}
			return true;
		};
		const editorArea = (
			<col onKey={type}>
				<text text={() => `Dialog: ${text()}`} />
			</col>
		) as UiNode;
		shell.setHome(editorArea, undefined, () => true);
		expect(shell.projectManagedDialog(editorArea, 80, 24)).toBeUndefined();
		shell.dock.slot("composer").set(() => (
			<col>
				<text text="Unrelated composer chrome" />
				{editorArea}
			</col>
		));
		try {
			const frame = shell.projectManagedDialog(editorArea, 80, 24)!;
			expect(frame.lines.join("\n")).toContain("Dialog:");
			expect(frame.lines.join("\n")).not.toContain("Unrelated composer chrome");
			expect(frame.dispatch({ type: "paste", paste: { text: "a界z" } })).toBe(true);
			expect(text()).toBe("a界");
			expect(shell.projectManagedDialog(editorArea, 80, 24)).toBeUndefined();
			expect(shell.cancelManagedDialog(editorArea)).toBe(false);
		} finally {
			shell.overlays.closeAll();
			shell.dock.slot("composer").clear();
		}
	});

	it("rejects a stale click when identical cells move under a different action handler", async () => {
		const shell = new Shell();
		const term = memoryTerminal({ columns: 64, rows: 16 });
		await shell.start({ theme: currentTheme, native: false, driver: term.options });
		const retarget = signal(false);
		const answers: string[] = [];
		const dialog = shell.overlays.show(
			() => {
				const button = <button text="Accept" />;
				const first = <col onAction={() => answers.push("first")}>{button}</col>;
				const second = <col onAction={() => answers.push("second")}>{button}</col>;
				return <overlay>{() => (retarget() ? second : first)}</overlay>;
			},
			{ managedDialog: () => true },
		);
		try {
			const old = shell.projectManagedDialog(dialog.node, 80, 24)!;
			const row = old.lines.findIndex(line => line.includes("Accept"));
			const click = { type: "mouse", mouse: { row, col: 2, button: "left", action: "press", mods: [] } } as const;
			retarget.set(true);
			expect(old.dispatch(click)).toBe(false);
			expect(answers).toEqual([]);

			const current = shell.projectManagedDialog(dialog.node, 80, 24)!;
			expect(current.lines).toEqual(old.lines);
			expect(current.dispatch(click)).toBe(true);
			expect(answers).toEqual(["second"]);
		} finally {
			shell.overlays.closeAll();
			await shell.stop();
		}
	});

	it("withholds unclassified dialogs and opted-in editors and gives normal projection priority", async () => {
		const shell = new Shell();
		const term = memoryTerminal({ columns: 64, rows: 16 });
		await shell.start({ theme: currentTheme, native: false, driver: term.options });
		try {
			const unknown = shell.overlays.show(() => <overlay head="Local-only dialog" />);
			expect(shell.projectManagedDialog(unknown.node, 80, 24)).toBeUndefined();
			unknown.close();
			const editor = shell.overlays.show(
				() => (
					<overlay>
						<input text="Private draft" />
					</overlay>
				),
				{ managedDialog: () => true },
			);
			expect(shell.projectManagedDialog(editor.node, 80, 24)).toBeUndefined();
			editor.close();
			const protectedDialog = shell.overlays.show(
				() => (
					<col role="omp.secret-paste.line">
						<text text="Credential preview" />
					</col>
				),
				{ managedDialog: () => true },
			);
			expect(shell.projectManagedDialog(protectedDialog.node, 80, 24)).toBeUndefined();
			protectedDialog.close();
			const report = shell.overlays.show(
				() => (
					<overlay size="full">
						<text text="Opted-in report" />
					</overlay>
				),
				{ companion: () => true, managedDialog: () => true },
			);
			const frame = shell.projectOverlay(80, 24)!;
			expect(frame.lines.join("\n")).toContain("Opted-in report");
			expect(shell.projectManagedDialog(report.node, 80, 24)).toBeUndefined();
			expect(shell.projectOverlay(80, 24)).toBe(frame);
		} finally {
			shell.overlays.closeAll();
			await shell.stop();
		}
	});

	it("a stop issued while a start waits on the previous hand-back stops the new host", async () => {
		const { driver, flush } = heldTerminal();
		const shell = new Shell();
		await shell.start({ theme: currentTheme, native: false, driver });

		const held = Promise.withResolvers<void>();
		flush.current = () => held.promise;
		const first = shell.stop();
		const restarted = shell.start({ theme: currentTheme, native: false, driver });
		const stopped = shell.stop();
		flush.current = undefined;
		held.resolve();
		await Promise.all([first, restarted, stopped]);

		expect(shell.host).toBeUndefined();
	});

	it("starts a new host after a hand-back that failed", async () => {
		const { driver, flush } = heldTerminal();
		const shell = new Shell();
		await shell.start({ theme: currentTheme, native: false, driver });

		flush.current = () => {
			flush.current = undefined;
			return Promise.reject(new Error("EPIPE"));
		};
		const stopped = shell.stop();
		const restarted = shell.start({ theme: currentTheme, native: false, driver });
		await expect(stopped).rejects.toThrow("EPIPE");
		await restarted;

		expect(shell.host).toBeDefined();
		await shell.stop();
	});

	it("waits for a terminal hand-back that is already in progress", async () => {
		const { driver, flush } = heldTerminal();
		const shell = new Shell();
		await shell.start({ theme: currentTheme, native: false, driver });

		const held = Promise.withResolvers<void>();
		flush.current = () => held.promise;
		const settled: string[] = [];
		void shell.stop();
		const stopped = shell.stop().then(() => settled.push("stop"));
		const restarted = shell.start({ theme: currentTheme, native: false, driver }).then(() => settled.push("start"));
		await flushMicrotasks();
		expect(settled).toEqual([]);

		flush.current = undefined;
		held.resolve();
		await Promise.all([stopped, restarted]);
		expect(settled).toEqual(["stop", "start"]);

		await shell.stop();
	});
});
