import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentTurnEndContext, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { isExecutable } from "@oh-my-pi/pi-utils";

/** An answered tool batch is resumable without repeating tools or a partially completed provider reply. */
export function isCooperativeRestartBoundary(
	context: AgentTurnEndContext | undefined,
	signal: AbortSignal | undefined,
): context is AgentTurnEndContext {
	if (
		!signal ||
		signal.aborted ||
		!context?.willContinue ||
		context.continuesTurn ||
		context.unresolvedToolCallIds?.length ||
		!context.toolResults.length ||
		context.message.role !== "assistant"
	) {
		return false;
	}
	const { message, toolResults } = context;
	if (message.stopReason !== "toolUse" && message.stopReason !== "stop") return false;
	if (toolResults.some(isSyntheticToolResultMessage)) return false;
	const results = new Set(toolResults.map(result => result.toolCallId));
	return message.content.every(block => block.type !== "toolCall" || results.has(block.id));
}

/** The installation notice is not a command. Pin the executable resolved from the local launcher. */
export function resolveCooperativeUpgrade(launcher: string, advertised: string, running: string): string | undefined {
	if (advertised === running || !path.isAbsolute(advertised) || !path.isAbsolute(launcher)) return;
	let target: string;
	try {
		target = fs.realpathSync(launcher);
	} catch {
		return;
	}
	if (target === advertised && isExecutable(target)) return target;
}
