import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

interface State {
	type: "state";
	state: {
		revision: string;
		branch: string;
		receipts: string;
		session: { id: string; title: string; project: string; managed: boolean; busy: boolean };
	};
}

type Frame =
	| State
	| { type: "result"; request: string; error?: string }
	| { type: "receipt"; request: string; status: string };

const token = "ManagedRestartTestToken01234567890123456789";

test.skipIf(!process.getuid || typeof Bun.Terminal !== "function")(
	"app and terminal /restart both reopen the same journal under the managed supervisor",
	async () => {
		using temp = TempDir.createSync("omp-managed-restart-");
		const home = fs.realpathSync(temp.path());
		const cwd = path.join(home, "workspace");
		fs.mkdirSync(cwd, { mode: 0o700 });
		const profile = path.join(home, "profile");
		const root = path.join(profile, "companion", "sessions");
		const owners = path.join(root, ".companion-owners");
		const runtime = path.join(owners, "runtime");
		fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
		const launch = fs.mkdtempSync(path.join(runtime, "launch-"));
		const context = [profile, cwd, root, owners]
			.map(dir => {
				const stat = fs.lstatSync(dir, { bigint: true });
				return `${stat.dev}:${stat.ino}`;
			})
			.join(":");
		const omp = fs.realpathSync(process.execPath);
		await Bun.write(path.join(profile, "config.yml"), 'startup: { setupWizard: false, showSplash: false }\n');

		const frames: { socket: Bun.ServerWebSocket<undefined>; frame: Frame }[] = [];
		let changed = Promise.withResolvers<void>();
		let exitCode: number | undefined;
		const server = Bun.serve<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 403 });
				if (!server.upgrade(request)) return new Response(null, { status: 400 });
			},
			websocket: {
				message(socket, text) {
					if (typeof text !== "string") return;
					const frame: Frame = JSON.parse(text);
					if (frame.type !== "state" && frame.type !== "result" && frame.type !== "receipt") return;
					frames.push({ socket, frame });
					changed.resolve();
					changed = Promise.withResolvers<void>();
				},
			},
		});
		fs.writeFileSync(
			path.join(launch, "request"),
			JSON.stringify({
				config: { omp, profile, cwd, root, context },
				request: { op: "new" },
				bridgeToken: token,
				hubPort: String(server.port),
			}),
			{ mode: 0o600 },
		);
		const supervisor = Bun.spawn(
			[omp, path.join(import.meta.dir, "fixtures/companion-restart-supervisor.ts"), "supervise", launch],
			{
				cwd,
				env: {
					PATH: process.env.PATH,
					HOME: home,
					TMPDIR: process.env.TMPDIR,
					TERM: "xterm-256color",
					PI_TEST_RUNTIME: "1",
					PI_CODING_AGENT_DIR: profile,
					OMP_COMPANION_MANAGED_OMP: omp,
					OMP_COMPANION_MANAGED_PROFILE: profile,
					OMP_COMPANION_MANAGED_CWD: cwd,
					OMP_COMPANION_MANAGED_SESSIONS: root,
					OMP_COMPANION_MANAGED_CONTEXT: context,
				},
				ipc() {},
				stderr: "pipe",
			},
		);
		const stderr = new Response(supervisor.stderr).text();
		void supervisor.exited.then(code => {
			exitCode = code;
			changed.resolve();
		});
		type Received<T extends Frame> = { socket: Bun.ServerWebSocket<undefined>; frame: T };
		async function next<K extends Frame["type"]>(
			type: K,
			predicate: (entry: Received<Extract<Frame, { type: K }>>) => boolean,
		) {
			for (;;) {
				const index = frames.findIndex(
					entry => entry.frame.type === type && predicate(entry as Received<Extract<Frame, { type: K }>>),
				);
				if (index !== -1) return frames.splice(index, 1)[0] as Received<Extract<Frame, { type: K }>>;
				if (exitCode !== undefined) throw new Error(`Managed supervisor exited with ${exitCode}: ${await stderr}`);
				await changed.promise;
			}
		}
		const deadline = AbortSignal.timeout(12_000);
		const wait = <T>(promise: Promise<T>, reason: string) => withTimeout(promise, 8_000, reason, deadline);
		const idle = ({ frame }: Received<State>) => !frame.state.session.busy;
		const title = "Managed restart journal marker";
		try {
			const first = await wait(next("state", idle), "Managed terminal did not become ready");
			const { id } = first.frame.state.session;
			expect(first.frame.state.session).toMatchObject({ project: cwd, managed: true });
			fs.symlinkSync("accepted", path.join(launch, "decision"));

			first.socket.send(
				JSON.stringify({
					type: "submit",
					id,
					revision: first.frame.state.revision,
					request: "rename",
					text: `/rename ${title}`,
				}),
			);
			const renamed = await wait(
				next("state", entry => idle(entry) && entry.frame.state.session.title === title),
				"Managed terminal did not publish its saved title",
			);
			const command = `${renamed.frame.state.receipts}:${crypto.randomUUID()}`;
			renamed.socket.send(
				JSON.stringify({
					type: "submit",
					id,
					revision: renamed.frame.state.revision,
					request: "restart",
					command,
					text: "/restart",
				}),
			);
			const result = await wait(
				next("result", entry => entry.frame.request === "restart"),
				"App restart lost its result",
			);
			expect(result.frame.error).toBeUndefined();
			const second = await wait(
				next(
					"state",
					entry => idle(entry) && entry.socket !== first.socket && entry.frame.state.branch !== renamed.frame.state.branch,
				),
				"The supervisor did not reopen the session after the app restart",
			);
			expect(second.frame.state.session).toMatchObject({ id, title, project: cwd, managed: true });
			second.socket.send(JSON.stringify({ type: "receipt", id, command, request: "restored-receipt" }));
			const receipt = await wait(
				next("receipt", entry => entry.frame.request === "restored-receipt"),
				"Restarted terminal did not report the command receipt",
			);
			expect(receipt.frame.status).toBe("settled");

			supervisor.send("/restart\r");
			const third = await wait(
				next(
					"state",
					entry =>
						idle(entry) &&
						entry.socket !== first.socket &&
						entry.socket !== second.socket &&
						entry.frame.state.branch !== second.frame.state.branch,
				),
				"The supervisor did not reopen the session after the terminal restart",
			);
			expect(third.frame.state.session).toMatchObject({ id, title, project: cwd, managed: true });
			supervisor.send("/quit\r");
			expect(await wait(supervisor.exited, "The managed supervisor did not exit after /quit")).toBe(0);
		} finally {
			server.stop(true);
			if (exitCode === undefined) {
				supervisor.send({ stop: true });
				try {
					await withTimeout(supervisor.exited, 3_000, "Managed test supervisor did not stop");
				} catch {
					supervisor.kill("SIGKILL");
					await supervisor.exited;
				}
			}
		}
	},
	20_000,
);
