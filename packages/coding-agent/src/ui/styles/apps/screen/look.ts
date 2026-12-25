/** `omp.app.screen`: a fullscreen app's frameless overlay, children stacked and padded to the screen's height. */
import { type Painter, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { stackChildren } from "../../overlays/frameless";

const screen: Painter = (node, cx) => {
	const { rows, hits, cursor } = stackChildren(node, cx, false);
	if (cx.height !== undefined) {
		while (rows.length < cx.height) rows.push("");
		rows.length = cx.height;
	}
	return cursor ? { rows, hits, cursor } : { rows, hits };
};

defineRolePainter("overlay", "omp.app.screen", screen);
// Tern sizes these as sheets. Their terminal looks still fill the available screen.
defineRolePainter("overlay", "omp.overlay.usage", screen);
defineRolePainter("overlay", "omp.overlay.report", screen);
