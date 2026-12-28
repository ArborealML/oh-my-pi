import { expect, test } from "bun:test";
import type { AssistantMessage, ProviderActivity } from "@oh-my-pi/pi-ai";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, thinkingTracker, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { transcriptText } from "./helpers/transcript-text";

useEventControllerEnv({ smoothStreaming: true, fakeTimers: true });

test("replays delayed approval receipts before their own answer without moving other notices", () => {
	const ctx = createInteractiveModeContext(thinkingTracker());
	const reply = assistant([{ type: "text", text: "Review finished" }], { provider: "agy" });
	const receipt = {
		role: "custom" as const,
		customType: "dev.arboreal.omp-antigravity.tool-log",
		content: "Review granted",
		display: true,
		timestamp: 1,
	};
	const messages = [reply, receipt, { ...receipt, customType: "unrelated", content: "Later notice" }];
	new UiHelpers(ctx).renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
	expect(transcriptText(ctx.shell)).toMatch(/Review granted[\s\S]*Review finished[\s\S]*Later notice/);
	expect(messages[0]).toBe(reply);
});

test("provider activity finishes its preceding reveal and keeps its place through completion and replay", async () => {
	const ctx = createInteractiveModeContext(thinkingTracker());
	const controller = new EventController(ctx);
	const intro = "I will locate the affected files before reporting the change.";
	const answer = "The project already uses the right component.";
	const activity: ProviderActivity = {
		id: "scan",
		before: 1,
		name: "read",
		title: "Scan workspace",
		status: "in_progress",
		detail: "Scanning files",
	};
	const content: AssistantMessage["content"] = [
		{ type: "text", text: intro },
		{ type: "text", text: answer },
	];
	const running = assistant(content, { providerActivity: [activity] });

	await emit(controller, "message_start", { message: assistant() });
	await emit(controller, "message_update", {
		message: running,
		assistantMessageEvent: { type: "provider_activity", partial: running },
	});
	const live = transcriptText(ctx.shell);
	expect(live).toMatch(
		/I will locate the affected files before reporting the change\.[\s\S]*Scan workspace[\s\S]*Scanning files/,
	);
	expect(live).not.toContain(answer);

	const completed = assistant(content, {
		providerActivity: [{ ...activity, status: "completed", detail: "Read 3 files" }],
	});
	await emit(controller, "message_update", {
		message: completed,
		assistantMessageEvent: { type: "provider_activity", partial: completed },
	});
	const updated = transcriptText(ctx.shell);
	expect(updated).toContain("Read 3 files");
	expect(updated).not.toContain("Scanning files");
	await emit(controller, "message_end", { message: completed });

	const replay = createInteractiveModeContext(thinkingTracker());
	new UiHelpers(replay).renderSessionContext({
		messages: [completed],
		models: {},
		injectedTtsrRules: [],
		mode: "none",
	});
	for (const shell of [ctx.shell, replay.shell]) {
		const transcript = transcriptText(shell);
		expect(transcript).toMatch(
			/I will locate[\s\S]*Scan workspace[\s\S]*Read 3 files[\s\S]*The project already uses/,
		);
		expect(transcript.match(/Scan workspace/g)).toHaveLength(1);
		expect(transcript).not.toContain("Scanning files");
	}
});
