import { expect, it } from "bun:test";
import { readdirSync, readFileSync, renameSync } from "node:fs";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CompanionAlerts } from "../src/modes/companion-alerts";

function settle(alerts: CompanionAlerts, session: string, stopReason: AssistantMessage["stopReason"], now: number): void {
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	};
	alerts.onEvent(session, { type: "agent_end", messages: [message] }, now);
}

it("applies host policy per session, persists it, and keeps the clock through retries", () => {
	using dir = TempDir.createSync("companion-alert-policy-");
	const errors: string[] = [];
	const terminal = new CompanionAlerts(message => errors.push(message), dir.path());
	const command = new CompanionAlerts(message => errors.push(message), dir.path());
	const defaults = terminal.policy("alpha");
	const alpha = { wait: false, done: true, error: false, seconds: 2 };
	const bravo = { ...defaults, done: false, seconds: 0 };
	command.configure("alpha", alpha);
	command.configure("bravo", bravo);
	expect(terminal.policy("alpha")).toEqual(alpha);

	const source = import.meta.resolve("../src/modes/companion-alerts");
	const probe = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			`import { CompanionAlerts } from ${JSON.stringify(source)};
			const alerts = new CompanionAlerts(message => { throw new Error(message); }, ${JSON.stringify(dir.path())});
			console.log(JSON.stringify([alerts.policy("alpha"), alerts.policy("bravo"), alerts.policy("charlie")]));`,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	expect(probe.stderr.toString()).toEqual("");
	expect(probe.exitCode).toBe(0);
	expect(JSON.parse(probe.stdout.toString())).toEqual([alpha, bravo, defaults]);

	terminal.begin("alpha", 0);
	settle(terminal, "alpha", "stop", 1999);
	terminal.begin("alpha", 2000);
	terminal.onEvent("alpha", { type: "agent_start" }, 3500);
	settle(terminal, "alpha", "stop", 4000);
	settle(terminal, "alpha", "error", 4001);
	terminal.begin("bravo", 0);
	settle(terminal, "bravo", "stop", 20_000);
	settle(terminal, "bravo", "error", 20_001);

	const events = readdirSync(dir.path())
		.filter(name => !name.startsWith("."))
		.map(name => {
			const { session, kind } = JSON.parse(readFileSync(dir.join(name), "utf8"));
			return `${session}:${kind}`;
		})
		.sort();
	expect(events).toEqual(["alpha:done", "bravo:error"]);
	expect(errors).toEqual([]);
});

it("records an open muted wait without posting it and clears waits after shared dismissal", () => {
	using dir = TempDir.createSync("companion-alert-waits-");
	const errors: string[] = [];
	const alerts = new CompanionAlerts(message => errors.push(message), dir.path());
	alerts.configure("muted", { ...alerts.policy("muted"), wait: false });
	const quiet = crypto.randomUUID();
	const posted = crypto.randomUUID();
	alerts.present("muted", quiet);
	alerts.present("other", posted);
	expect(readdirSync(dir.path()).filter(name => !name.startsWith(".")).sort()).toEqual(
		[`${quiet}.quiet`, `${posted}.json`].sort(),
	);
	renameSync(dir.join(`${posted}.json`), dir.join(`${posted}.dismissed`));
	alerts.resolve(posted);
	alerts.resolve(quiet);
	expect(readdirSync(dir.path()).filter(name => !name.startsWith("."))).toEqual([]);
	expect(errors).toEqual([]);
});
