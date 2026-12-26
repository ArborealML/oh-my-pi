/**
 * The interactive app's UI shell: one pi-tui surface holding the transcript
 * (main), the dock (composer and live chrome) and the overlay stack (layer),
 * running natively in Tern or in the terminal renderer elsewhere.
 *
 * Controllers never build regions themselves: they append transcript blocks,
 * fill dock slots and open overlays; the shell orders them for the renderer
 * in use.
 *
 * @example
 * ```ignore
 * const shell = new Shell();
 * shell.dock.slot("composer").set(() => <Composer model={composer} />);
 * await shell.start({ theme: currentTheme, title: "omp" });
 * const block = shell.transcript.append(() => <UserMessage message={message} />);
 * shell.transcript.settle(block);
 * ```
 */
import {
	type Accessor,
	batch,
	createRoot,
	createSurface,
	effect,
	type Host,
	type HostOptions,
	type KeyEvent,
	type PasteEvent,
	type Reactive,
	type Signal,
	type Surface,
	signal,
	startHost,
	type UiNode,
	untrack,
} from "@oh-my-pi/pi-tui";
import { bubbleKey, bubblePaste, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { InputEvent, TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { insideMultiplexer } from "@oh-my-pi/pi-tui/driver/mux/detect";
import type { TranscriptScroll } from "@oh-my-pi/pi-tui/term/backend";
import { type Block, painterFor, type StaticEnvironment, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { PREFS_SEARCH_ROLE } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { findPrefsRow } from "@oh-my-pi/pi-tui/term/painters/prefs-model";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { dispatchHit, widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";

let terminalStylesLoaded = false;
/**
 * Register every terminal look on first terminal-renderer start. Native Tern
 * surfaces render in the terminal itself and never consult terminal painters,
 * keeping the ~330 style modules off native startup.
 */
function ensureTerminalStylesLoaded(): void {
	if (terminalStylesLoaded) return;
	terminalStylesLoaded = true;
	require("../styles");
}
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { copyToClipboard, isClipboardTerminalLocal } from "../../utils/clipboard";
import { Dock, type DockSlot, NATIVE_DOCK, NATIVE_TAIL, TERMINAL_DOCK } from "./dock";
import { Overlays, within } from "./overlays";
import { Transcript } from "./transcript";

/** Configuration of {@link Shell.start}. */
export interface ShellStartOptions extends Pick<
	HostOptions,
	| "screen"
	| "copyOnSelect"
	| "wheelLines"
	| "scrollbar"
	| "exitTranscript"
	| "spinnerInterval"
	| "reduceMotion"
	| "clear"
> {
	readonly theme: Accessor<Theme>;
	readonly title?: string;
	/** The native surface's role (Tern treats `omp.session` as omp's chat session). */
	readonly role?: string;
	readonly version?: string;
	/** Keys nothing on the focus path consumed: the app's global bindings. Return true when handled. */
	readonly onKey?: (key: KeyEvent) => boolean;
	/** Render natively when the terminal speaks TSP. Default true. */
	readonly native?: boolean;
	readonly driver?: TerminalDriverOptions;
	/** Shortest gap between terminal frames, ms (may change at runtime: `tui.maxFps`). */
	readonly frameInterval?: Reactive<number>;
	/** Force OSC 8 hyperlinks on or off in the terminal renderer (`tui.hyperlinks`); undefined follows the terminal. */
	readonly hyperlinks?: Accessor<boolean | undefined>;
	/** Draw headings at their size where the terminal supports text sizing (`tui.textSizing`, OSC 66). */
	readonly textSizing?: Accessor<boolean>;
	/** The terminal clock painters read (scripted replays); default the wall clock. */
	readonly clock?: Accessor<number>;
	readonly fullscreenMouse?: Accessor<boolean>;
}

/**
 * An input interceptor: true consumes the event; an array replaces it (the replacements continue
 * through the older interceptors, then reach the focus path); false passes it on.
 */
export type InputInterceptor = (event: InputEvent) => boolean | readonly InputEvent[];

/** The terminal's size in cells. */
export interface TerminalSize {
	readonly columns: number;
	readonly rows: number;
}

export type OverlayInput = Extract<InputEvent, { type: "key" | "mouse" | "paste" }>;

/** A particular painted overlay and the only input path that can act on it. */
export interface OverlayProjection extends TerminalSize {
	readonly lines: readonly string[];
	dispatch(event: OverlayInput): boolean;
}

interface ProjectedOverlay {
	readonly host: Host;
	readonly root: UiNode;
	readonly focused: UiNode;
	readonly layers: readonly UiNode[];
	readonly block: Block;
	readonly projection: OverlayProjection;
}

interface ManagedDialogTarget {
	readonly host: Host;
	readonly layers: readonly UiNode[];
	readonly path: readonly UiNode[];
	readonly size: TerminalSize;
}

type DialogTree = (readonly UiNode[])[];

interface ProjectedManagedDialog extends ManagedDialogTarget {
	readonly tree: DialogTree;
	readonly block: Block;
	readonly projection: OverlayProjection;
}

/** These built-in dialogs stay local even if an ancestor has opted in. */
const PROTECTED_DIALOG_ROLES = {
	"omp.approval": true,
	"omp.ask.card": true,
	"omp.overlay.login": true,
	"omp.overlay.mcpAdd": true,
	"omp.secret-paste.line": true,
};

function visiblePath(path: readonly UiNode[]): boolean {
	return path.length > 0 && path.every(node => !node.disposed && !node.props().hidden);
}

function sameManagedTarget(a: ManagedDialogTarget, b: ManagedDialogTarget | undefined): boolean {
	return (
		b !== undefined &&
		a.host === b.host &&
		a.layers === b.layers &&
		a.size === b.size &&
		a.path.length === b.path.length &&
		a.path.every((node, i) => node === b.path[i])
	);
}

/** Unchanged cells can still have a different action path when a node moves to a new parent. */
function sameDialogTree(a: DialogTree, b: DialogTree): boolean {
	return a.length === b.length && a.every((children, i) => children === b[i]);
}

const ESCAPE_KEY: KeyEvent = { id: "escape", raw: "\x1b", kind: "press" };

function wheelKey(mouse: MouseEvent): KeyEvent | undefined {
	if (mouse.button === "wheel-up") return { id: "up", raw: "\x1b[A", kind: "press" };
	if (mouse.button === "wheel-down") return { id: "down", raw: "\x1b[B", kind: "press" };
	return undefined;
}

/** An opted-in screen must not acquire text editing, typed approvals or a nested dialog. */
function navigationTree(root: UiNode, offscreen: boolean, managed = false, tree?: DialogTree): boolean {
	const pending = [root];
	let count = 1;
	while (pending.length) {
		const node = pending.pop()!;
		if (
			node.disposed ||
			(node !== root && node.kind === "overlay") ||
			node.kind === "input" ||
			node.kind === "editor" ||
			node.handlers.onEdit ||
			node.handlers.onSend ||
			(offscreen && !painterFor(node)) ||
			(managed && Object.hasOwn(PROTECTED_DIALOG_ROLES, node.props().role ?? ""))
		)
			return false;
		const children = node.children();
		count += children.length;
		if (count > 8192) return false;
		if (children.length) tree?.push(children);
		if (managed && node.kind === "prefs") {
			const props = (node as UiNode<"prefs">).props();
			if (props.editing) {
				const row = findPrefsRow(props, props.editing.row);
				if (!row || (row.control.k === "text" && row.control.secret)) return false;
			}
			// The terminal prefs painter draws this query itself. It is not an editor draft.
			for (const child of children) {
				if (child.kind === "input" && child.props().role === PREFS_SEARCH_ROLE && !child.children().length)
					continue;
				pending.push(child);
			}
		} else {
			for (const child of children) pending.push(child);
		}
	}
	return true;
}

/** See the module docs. */
export class Shell {
	readonly transcript = new Transcript();
	readonly dock = new Dock();
	readonly overlays: Overlays;
	readonly surface: Surface;
	readonly #native: Signal<boolean> = signal(false);
	readonly #hour12: Signal<boolean | undefined> = signal<boolean | undefined>(undefined);
	readonly #size: Signal<TerminalSize> = signal<TerminalSize>({
		columns: process.stdout.columns || 80,
		rows: process.stdout.rows || 24,
	});
	#unwatchResize: (() => void) | undefined;
	#unwatchHost: (() => void) | undefined;
	#unwatchMouse: (() => void) | undefined;
	readonly #inlineMouse = signal<MouseTracking>("off");
	readonly #interceptors: InputInterceptor[] = [];
	readonly #globalKeys: ((key: KeyEvent) => boolean)[] = [];
	#home: UiNode | null = null;
	#homeCompanion: (() => boolean) | undefined;
	#homeManagedDialog: (() => boolean) | undefined;
	#host: Host | undefined;
	/** Bumped by every start and stop; a start whose generation moved on was cancelled by a later stop. */
	#generation = 0;
	/** The latest start until it settles; a stop that cancels it waits for it to hand back its late host. */
	#starting: Promise<void> | undefined;
	#stopping: Promise<void> | undefined;
	#theme: Accessor<Theme> | undefined;
	#overlayProjection: ProjectedOverlay | undefined;
	#managedDialogProjection: ProjectedManagedDialog | undefined;
	#companionInput = false;

	/** True only while dispatching Companion input to a dialog. */
	get companionInput(): boolean {
		return this.#companionInput;
	}
	#overlayPaint: StaticEnvironment | undefined;

	constructor() {
		this.overlays = new Overlays({
			focused: () => this.surface.focused(),
			focus: node => this.surface.focus(node),
			fallback: () => this.#home,
		});
		const terminalDock = this.dock.terminalViews();
		const nativeDock = this.dock.views(NATIVE_DOCK);
		const nativeTail = this.dock.views(NATIVE_TAIL);
		this.surface = createSurface(() => ({
			main: () => (this.#native() ? [this.transcript.nativeNodes, nativeTail] : this.transcript.nodes),
			dock: () => (this.#native() ? nativeDock : terminalDock),
			layer: this.overlays.nodes,
			coverInline: this.transcript.parked,
			holdDock: () => this.dock.held(),
		}));
	}

	/** Whether Tern renders the UI natively (reactive; false until started). */
	readonly native: Accessor<boolean> = () => this.#native();

	/** The terminal's clock (`hour12` from Tern's hello; undefined in a plain terminal or before start). */
	readonly hour12: Accessor<boolean | undefined> = () => this.#hour12();

	/** The terminal's size in cells (reactive; follows resizes once started). */
	readonly size: Accessor<TerminalSize> = () => this.#size();

	/** The running host (driver access, scrollback queries); undefined until started. */
	get host(): Host | undefined {
		return this.#host;
	}

	/**
	 * Empty a panel slot the user is done with. A plain terminal holds a dock at the bottom in place
	 * when it shrinks, so the panel's rows would stay blank: history replays instead when they would.
	 * Not in a multiplexer: its history survives the clear, so a replay would duplicate it.
	 */
	dismissDock(name: DockSlot): void {
		this.dock.slot(name).clear();
		if (!insideMultiplexer(Bun.env)) this.#host?.replayHistory({ ifHeld: true });
	}

	/**
	 * Resolves once the terminal renderer presents its next frame, which it schedules; at once when
	 * nothing draws to a terminal.
	 */
	nextFrame(): Promise<void> {
		const host = this.#host;
		if (!host || host.native) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const stop = host.onFrame(() => {
			stop();
			resolve();
		});
		// A change only schedules a frame when the last one read it: ask, whatever is on screen.
		host.requestFrame();
		return promise;
	}

	/**
	 * Scroll the fullscreen transcript (a page, a line, its start or end); its end follows the tail
	 * again. False when none is on screen (inline mode, a page up, Tern, not started).
	 */
	scrollTranscript(by: TranscriptScroll): boolean {
		return this.#host?.scroll(by) ?? false;
	}

	/** Set inline mouse reporting; a modal screen's override lasts until it closes. */
	setInlineMouse(tracking: MouseTracking): void {
		this.#inlineMouse.set(tracking);
	}

	/** Start rendering on the process terminal. */
	start(options: ShellStartOptions): Promise<void> {
		const starting = this.#start(options, ++this.#generation).finally(() => {
			if (this.#starting === starting) this.#starting = undefined;
		});
		this.#starting = starting;
		return starting;
	}

	async #start(options: ShellStartOptions, generation: number): Promise<void> {
		// Wait out a hand-back in progress; a failed one already rejected its own stop() callers and must not
		// block the next host. Without one, start the driver in this tick: a reply to its probe can arrive next.
		if (this.#stopping) {
			await this.#stopping.catch(() => {});
			if (generation !== this.#generation) return;
		}
		const host = await startHost({
			surface: this.surface,
			theme: options.theme,
			separator: this.transcript.separator,
			...(options.title ? { title: options.title } : {}),
			// Tern names every omp surface "omp"; the terminal title is the session's own business.
			surfaceTitle: "omp",
			...(options.role ? { role: options.role } : {}),
			...(options.version ? { version: options.version } : {}),
			// `/live` can hand its microphone and speaker to a remote Tern viewer (`src/live/remote-audio.ts`).
			features: ["live-audio"],
			onKey: key => (options.onKey?.(key) ?? false) || this.#globalKeys.toReversed().some(handler => handler(key)),
			intercept: event => this.#intercept(event, this.#interceptors.length - 1),
			...(options.native === undefined ? {} : { native: options.native }),
			...(options.driver ? { driver: options.driver } : {}),
			...(options.frameInterval !== undefined ? { frameInterval: options.frameInterval } : {}),
			...(options.hyperlinks ? { hyperlinks: options.hyperlinks } : {}),
			...(options.textSizing ? { textSizing: options.textSizing } : {}),
			...(options.clock ? { clock: options.clock } : {}),
			...(options.spinnerInterval !== undefined ? { spinnerInterval: options.spinnerInterval } : {}),
			...(options.reduceMotion ? { reduceMotion: options.reduceMotion } : {}),
			...(options.screen ? { screen: options.screen } : {}),
			copySelection: text =>
				void copyToClipboard(text, { terminalOnly: !isClipboardTerminalLocal(), passthrough: true }),
			isPrompt: node => this.transcript.blockOf(node)?.prompt === true,
			...(options.copyOnSelect ? { copyOnSelect: options.copyOnSelect } : {}),
			...(options.wheelLines ? { wheelLines: options.wheelLines } : {}),
			...(options.scrollbar ? { scrollbar: options.scrollbar } : {}),
			...(options.exitTranscript ? { exitTranscript: options.exitTranscript } : {}),
			...(options.clear ? { clear: true } : {}),
			beforeTerminalRenderer: ensureTerminalStylesLoaded,
		});
		// A stop() issued while the host started must not find it installed afterwards: hand it straight back.
		if (generation !== this.#generation) return this.#handBack(host);
		this.#host = host;
		this.#unwatchMouse = createRoot(dispose => {
			effect(() => {
				const inline = this.#inlineMouse();
				// Fullscreen owns button drags; native surfaces keep their existing mouse mode.
				const fullscreen = !host.native && options.screen?.() === "fullscreen";
				const tracking = !fullscreen
					? inline
					: options.fullscreenMouse?.() === false
						? "off"
						: inline === "any"
							? "any"
							: "drag";
				host.setMouse(this.overlays.mouse() ?? tracking);
			});
			return dispose;
		});
		this.#theme = options.theme;
		this.#native.set(host.native);
		this.#hour12.set(host.hour12);
		// An unconfirmed optimistic Tern start falls back to rows; its reply may carry the clock.
		this.#unwatchHost = host.onChange(() => {
			this.#native.set(host.native);
			this.#hour12.set(host.hour12);
		});
		this.#size.set({ columns: host.driver.columns, rows: host.driver.rows });
		this.#unwatchResize = host.driver.onResize((columns, rows) => this.#size.set({ columns, rows }));
		this.transcript.attach(host);
	}

	/**
	 * Rows the terminal dock draws below `slot` at the current width (the composer and the chrome
	 * under it); undefined natively or before start.
	 */
	rowsBelow(slot: DockSlot): number | undefined {
		const theme = this.#theme;
		if (!theme || this.#native.peek()) return undefined;
		ensureTerminalStylesLoaded();
		const env = staticEnvironment(untrack(theme));
		const { columns } = this.#size.peek();
		let rows = 0;
		const measure = (view: unknown): void => {
			if (typeof view === "function") measure(untrack(view as () => unknown));
			else if (Array.isArray(view)) for (const item of view) measure(item);
			else if (typeof view === "object" && view !== null && "kind" in view)
				rows += renderBlock(view as UiNode, columns, { env }).rows.length;
		};
		for (const name of TERMINAL_DOCK.slice(TERMINAL_DOCK.indexOf(slot) + 1)) measure(this.dock.slot(name).view);
		return rows;
	}

	/** Stop rendering and restore the terminal; the surface stays mounted. */
	async stop(): Promise<void> {
		// Cancels a start still awaiting its host; detaching stays synchronous for callers that do not await.
		this.#generation++;
		const host = this.#host;
		this.#host = undefined;
		this.#overlayProjection = undefined;
		this.#managedDialogProjection = undefined;
		this.#overlayPaint = undefined;
		this.#unwatchResize?.();
		this.#unwatchResize = undefined;
		this.#unwatchHost?.();
		this.#unwatchHost = undefined;
		this.#unwatchMouse?.();
		this.#unwatchMouse = undefined;
		this.transcript.attach(undefined);
		const handingBack = host ? this.#handBack(host) : this.#stopping;
		// A start cancelled above may still be starting its host and hands that host back itself; its own failure
		// belongs to its caller.
		await Promise.all([handingBack, this.#starting?.catch(() => {})]);
	}

	/** Stop `host`, recording the hand-back so the next start waits for the terminal. */
	#handBack(host: Host): Promise<void> {
		const stopping = host.stop().finally(() => {
			if (this.#stopping === stopping) this.#stopping = undefined;
		});
		this.#stopping = stopping;
		return stopping;
	}

	#companionRoot(): UiNode | undefined {
		if (this.overlays.open()) return this.overlays.companionRoot();
		return this.#homeCompanion?.() ? (this.#home ?? undefined) : undefined;
	}

	/**
	 * Fullscreen reports use the host's paint. For a sheet, paint just the mounted picker:
	 * the surrounding terminal frame can include unrelated transcript and composer text.
	 */
	projectOverlay(maxColumns: number, maxRows: number): OverlayProjection | undefined {
		const previous = this.#overlayProjection;
		this.#overlayProjection = undefined;
		const host = this.#host;
		const owner = this.#companionRoot();
		const layers = this.surface.layer();
		const focused = this.focused();
		const picker = focused?.kind === "picker";
		const root = picker ? focused : owner;
		const theme = this.#theme;
		const { columns, rows } = this.size();
		if (
			!host?.inputAvailable ||
			!theme ||
			!owner ||
			!root ||
			(!picker && (root.kind !== "overlay" || owner === this.#home)) ||
			owner.props().hidden ||
			root.props().hidden ||
			!focused ||
			columns < 1 ||
			rows < 1 ||
			columns > maxColumns ||
			(!picker && rows > maxRows) ||
			(focused !== owner && !within(focused, owner)) ||
			!navigationTree(owner, !picker && host.native) ||
			(picker && !navigationTree(root, true))
		)
			return undefined;
		if (!host.native && !picker) host.presentNow();
		// A second paint environment would evict the terminal's cache and invalidate
		// the click target whenever the local picker repaints.
		const block = host.native
			? this.#paintOverlay(root, focused, columns, rows, untrack(theme))
			: picker
				? host.focusedDialog(root, columns, rows)
				: host.fullscreenOverlay(root);
		const height = picker ? block?.rows.length : rows;
		if (
			!block?.rows.length ||
			!height ||
			height > maxRows ||
			block.cursor ||
			this.#host !== host ||
			this.surface.layer() !== layers ||
			this.#companionRoot() !== owner ||
			this.focused() !== focused
		)
			return undefined;
		if (
			previous?.block === block &&
			previous.host === host &&
			previous.root === root &&
			previous.focused === focused &&
			previous.layers === layers &&
			previous.projection.columns === columns &&
			previous.projection.rows === height
		) {
			this.#overlayProjection = previous;
			return previous.projection;
		}

		const projection: OverlayProjection = {
			columns,
			rows: height,
			lines: block.rows,
			dispatch: event => {
				if (
					event.type === "paste" ||
					this.#companionInput ||
					this.projectOverlay(maxColumns, maxRows) !== projection
				)
					return false;
				return this.#withCompanionInput(host, () =>
					batch(() => {
						const pageRows = Math.max(1, rows - 2);
						if (event.type === "key") {
							this.#dispatchDialogKey(pathTo([root], focused), event.key, pageRows);
						} else {
							const mouse = event.mouse;
							if (mouse.row < 0 || mouse.col < 0 || mouse.row >= height || mouse.col >= columns) return true;
							if (this.#dispatchDialogMouse(root, block, mouse, pageRows)) return true;
							// Some read-only pages rely on the terminal translating wheel notches to arrows.
							const key = wheelKey(mouse);
							if (key) bubbleKey(pathTo([root], focused), key);
						}
						return true;
					}),
				);
			},
		};
		this.#overlayProjection = { host, root, focused, layers, block, projection };
		return projection;
	}

	/**
	 * Paint only the top overlay or the exact editor-area dialog that owns focus. The owner must opt in
	 * for its current contents: a custom painter can draw sensitive text without any input node.
	 */
	projectManagedDialog(owner: UiNode, maxColumns: number, maxRows: number): OverlayProjection | undefined {
		const previous = this.#managedDialogProjection;
		this.#managedDialogProjection = undefined;
		if (this.#companionRoot() === owner && this.projectOverlay(maxColumns, maxRows)) return undefined;
		const tree: DialogTree = [];
		const target = this.#managedDialogTarget(owner, true, tree);
		const theme = this.#theme;
		if (!target || !theme) return undefined;
		const { host, path, size } = target;
		const focused = path[path.length - 1]!;
		const columns = Math.min(size.columns, maxColumns);
		const rows = Math.min(size.rows, maxRows);
		if (columns < 1 || rows < 1) return undefined;
		// Use the terminal's own cache when possible. A second environment for these same nodes
		// would evict that cache and replace the projected hit targets on every local frame.
		const block = host.native
			? this.#paintOverlay(owner, focused, columns, rows, untrack(theme))
			: host.focusedDialog(owner, columns, rows);
		const height = block?.rows.length;
		if (!block || !height || height > rows || block.cursor) return undefined;
		const paintedTree: DialogTree = [];
		if (
			!sameManagedTarget(target, this.#managedDialogTarget(owner, true, paintedTree)) ||
			!sameDialogTree(tree, paintedTree)
		)
			return undefined;
		if (
			previous?.block === block &&
			sameManagedTarget(previous, target) &&
			sameDialogTree(previous.tree, tree) &&
			previous.projection.columns === columns &&
			previous.projection.rows === height
		) {
			this.#managedDialogProjection = previous;
			return previous.projection;
		}

		const pageRows = Math.max(1, rows - 2);
		const projection: OverlayProjection = {
			columns,
			rows: height,
			lines: block.rows,
			dispatch: event => {
				if (this.#companionInput || this.projectManagedDialog(owner, maxColumns, maxRows) !== projection)
					return false;
				return this.#withCompanionInput(host, () => {
					if (event.type === "paste") return this.#dispatchManagedPaste(owner, target, event.paste, pageRows);
					return batch(() => {
						if (event.type === "key") return this.#dispatchDialogKey(path, event.key, pageRows);
						const mouse = event.mouse;
						if (mouse.row < 0 || mouse.col < 0 || mouse.row >= height || mouse.col >= columns) return false;
						if (this.#dispatchDialogMouse(owner, block, mouse, pageRows)) return true;
						const key = wheelKey(mouse);
						return key !== undefined && this.#dispatchDialogKey(path, key, pageRows);
					});
				});
			},
		};
		this.#managedDialogProjection = { ...target, tree, block, projection };
		return projection;
	}

	/** Offer Escape to the mounted dialog only. Never dispatch a global shortcut or forcibly close the view. */
	cancelManagedDialog(owner: UiNode): boolean {
		if (this.#companionInput) return false;
		const target = this.#managedDialogTarget(owner, false);
		return (
			target !== undefined &&
			this.#withCompanionInput(target.host, () =>
				batch(() => this.#dispatchDialogKey(target.path, ESCAPE_KEY, Math.max(1, target.size.rows - 2))),
			)
		);
	}

	#managedDialogTarget(owner: UiNode, project: boolean, tree?: DialogTree): ManagedDialogTarget | undefined {
		const host = this.#host;
		const focused = this.focused();
		const layers = this.surface.layer();
		if (!host?.inputAvailable || !focused) return undefined;
		if (layers.length > 0) {
			if (layers.at(-1) !== owner || (project && this.overlays.top()?.managedDialog?.() !== true)) return undefined;
		} else if (
			this.#home !== owner ||
			(project && this.#homeManagedDialog?.() !== true) ||
			!visiblePath(pathTo(this.surface.dock(), owner))
		) {
			return undefined;
		}
		if (project) {
			ensureTerminalStylesLoaded();
			if (!navigationTree(owner, true, true, tree)) return undefined;
		}
		const path = pathTo([owner], focused);
		return visiblePath(path) ? { host, layers, path, size: this.size() } : undefined;
	}

	#withCompanionInput(host: Host, deliver: () => boolean): boolean {
		this.#companionInput = true;
		try {
			return deliver();
		} finally {
			this.#companionInput = false;
			host.requestFrame();
		}
	}

	#dialogWidgetContext(path: readonly UiNode[], pageRows: number) {
		const root = path[0]!;
		return widgetContext(path, {
			focus: node => {
				if (node && (node === root || within(node, root))) this.focus(node);
			},
			pageRows,
		});
	}

	#dispatchDialogKey(path: readonly UiNode[], key: KeyEvent, pageRows: number): boolean {
		const focused = path[path.length - 1];
		return (
			!!focused &&
			(bubbleKey(path, key) ||
				widgetFor(focused)?.key?.(focused, key, this.#dialogWidgetContext(path, pageRows)) === true)
		);
	}

	#dispatchDialogMouse(root: UiNode, block: Block, mouse: MouseEvent, pageRows: number): boolean {
		const hits = block.hits;
		if (!hits) return false;
		for (let i = hits.length - 1; i >= 0; i--) {
			const hit = hits[i]!;
			const row = mouse.row - hit.row;
			const col = mouse.col - hit.col;
			if (row < 0 || col < 0 || row >= hit.height || col >= hit.width) continue;
			const path = pathTo([root], hit.node);
			if (
				visiblePath(path) &&
				dispatchHit(path, hit, mouse, { row, col }, () => this.#dialogWidgetContext(path, pageRows))
			)
				return true;
		}
		return false;
	}

	#dispatchManagedPaste(owner: UiNode, target: ManagedDialogTarget, paste: PasteEvent, pageRows: number): boolean {
		const { path } = target;
		const focused = path[path.length - 1]!;
		if (
			batch(
				() =>
					bubblePaste(path, paste) ||
					widgetFor(focused)?.paste?.(focused, paste, this.#dialogWidgetContext(path, pageRows)),
			)
		)
			return true;
		let handled = false;
		for (const text of paste.text) {
			// One key can replace the dialog or move focus. Don't send the rest to its successor.
			if (!sameManagedTarget(target, this.#managedDialogTarget(owner, true))) break;
			const key: KeyEvent = { id: text === " " ? "space" : text, raw: text, text, kind: "press" };
			if (!batch(() => this.#dispatchDialogKey(path, key, pageRows))) break;
			handled = true;
		}
		return handled;
	}

	#paintOverlay(root: UiNode, focused: UiNode, columns: number, rows: number, theme: Theme): Block {
		ensureTerminalStylesLoaded();
		const env = (this.#overlayPaint ??= staticEnvironment(theme, { now: Date.now(), reduceMotion: true }));
		env.setTheme(theme);
		env.setFocus(focused);
		return renderBlock(root, columns, { height: rows, env });
	}

	/** See every input event before the focused node (see {@link InputInterceptor}). Newest first; returns its removal. */
	interceptInput(handler: InputInterceptor): () => void {
		return register(this.#interceptors, handler);
	}

	/**
	 * Route `event` as if the terminal sent it: every interceptor, then the focus path (no-op
	 * before start). `after` starts at the interceptors older than that one (all of them once it
	 * is gone): an interceptor replaying events it held does not see them again.
	 */
	input(event: InputEvent, options?: { readonly after?: InputInterceptor }): void {
		const at = options?.after ? this.#interceptors.indexOf(options.after) : -1;
		const from = at === -1 ? this.#interceptors.length - 1 : at - 1;
		if (!this.#intercept(event, from)) this.#host?.dispatch(event);
	}

	/**
	 * Route a remote key or paste through the interceptors, then only to the observed view's
	 * focus path. An unhandled or transformed event never falls through to global shortcuts.
	 */
	inputWithin(root: UiNode, focused: UiNode, event: InputEvent): boolean {
		const allowed = (next: InputEvent) =>
			(next.type === "key" || next.type === "paste") &&
			this.#host?.inputAvailable === true &&
			this.focused() === focused &&
			(focused === root || within(focused, root));
		if (!allowed(event)) return false;
		const path = pathTo([root], focused);
		let handled = false;
		const deliver = (next: InputEvent) => {
			const current = pathTo([root], focused);
			if (current.length !== path.length || current.some((node, i) => node !== path[i])) return;
			const cx = () =>
				widgetContext(path, {
					focus: node => {
						if (node && within(node, root)) this.focus(node);
					},
					pageRows: Math.max(1, this.size().rows - 2),
				});
			if (next.type === "key") {
				if (bubbleKey(path, next.key) || widgetFor(focused)?.key?.(focused, next.key, cx())) handled = true;
			} else if (next.type === "paste") {
				if (bubblePaste(path, next.paste) || widgetFor(focused)?.paste?.(focused, next.paste, cx())) handled = true;
			}
		};
		const intercepted = batch(() => {
			const consumed = this.#intercept(event, this.#interceptors.length - 1, deliver, allowed);
			if (!consumed && allowed(event)) deliver(event);
			return consumed;
		});
		this.#host?.requestFrame();
		return handled || intercepted;
	}

	/**
	 * Offer `event` to the interceptors from index `from` down (newest first); true when one
	 * consumed it. A replacement continues through the older interceptors, then the focus path.
	 */
	#intercept(
		event: InputEvent,
		from: number,
		deliver?: (event: InputEvent) => void,
		allowed?: (event: InputEvent) => boolean,
	): boolean {
		const list = [...this.#interceptors];
		for (let i = Math.min(from, list.length - 1); i >= 0; i--) {
			if (allowed && !allowed(event)) return true;
			const result = list[i]!(event);
			if (result === true) return true;
			if (result === false) continue;
			for (const next of result) {
				if ((allowed && !allowed(next)) || this.#intercept(next, i - 1, deliver, allowed)) continue;
				if (allowed && !allowed(next)) continue;
				if (deliver) deliver(next);
				else this.#host?.dispatch(next);
			}
			return true;
		}
		return false;
	}

	/** Handle keys nothing on the focus path consumed; newest first. Returns its removal. */
	addGlobalKeyHandler(handler: (key: KeyEvent) => boolean): () => void {
		return register(this.#globalKeys, handler);
	}

	/** Deliver `text` to the focused node as a bracketed paste; false while not started. */
	paste(text: string): boolean {
		const host = this.#host;
		if (!host) return false;
		host.dispatch({ type: "paste", paste: { text } });
		return true;
	}

	/** The node holding keyboard focus (reactive). */
	readonly focused: Accessor<UiNode | null> = () => this.surface.focused();

	/** Move keyboard focus, held while an overlay hides the target ({@link Overlays.focus}); `null` targets the home node. */
	focus(node: UiNode | null): void {
		this.overlays.focus(node ?? this.#home);
	}

	/** Where focus rests when nothing else holds it (the composer's editor). */
	setHome(node: UiNode | null, companion?: () => boolean, managedDialog?: () => boolean): void {
		const wasHome = this.surface.focused() === this.#home;
		this.#home = node;
		this.#homeCompanion = companion;
		this.#homeManagedDialog = managedDialog;
		if (wasHome || this.surface.focused() === null) this.focus(node);
	}
}

function register<T>(list: T[], item: T): () => void {
	list.push(item);
	return () => {
		const at = list.indexOf(item);
		if (at !== -1) list.splice(at, 1);
	};
}
