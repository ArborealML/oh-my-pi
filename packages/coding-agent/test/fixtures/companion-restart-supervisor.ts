import * as path from "node:path";
import { runCompanionLifecycle } from "../../src/session/companion-lifecycle";

// The real supervisor normally launches a bundled executable. Run the real CLI
// from source instead, and let the test send keys to the supervisor's own PTY.
const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
let terminal: Bun.Terminal | undefined;
let child: Pick<Bun.Subprocess, "kill"> | undefined;
let stopping = false;
const spawn = Bun.spawn;
Bun.spawn = new Proxy(spawn, {
	apply(target, receiver, args) {
		const [cmd, options] = args;
		if (!Array.isArray(cmd) || cmd[1] !== "--companion-lifecycle" || cmd[2] !== "terminal") {
			return Reflect.apply(target, receiver, args);
		}
		if (stopping) throw new Error("The managed restart test is closing");
		terminal = options.terminal;
		child = Reflect.apply(target, receiver, [[cmd[0], cli, ...cmd.slice(1)], options]);
		return child;
	},
});
process.on("message", message => {
	if (typeof message === "string") terminal?.write(message);
	else {
		stopping = true;
		child?.kill("SIGTERM");
	}
});
try {
	await runCompanionLifecycle(process.argv.slice(2), async () => {});
} finally {
	process.disconnect?.();
}
