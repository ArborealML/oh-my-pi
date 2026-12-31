import { sendAgentMessage } from "../../internal-urls/agent-protocol";
import { isIrcEnabled } from "../../irc/messaging";
import type { AgentSession } from "../../session/agent-session";
import { cfgTaskCrossInstance } from "../../task/settings";
import type { ToolSession } from "../../tools/registry";
import { cfgTodoEnabled } from "../../tools/settings";
import { TodoTool } from "../../tools/todo";
import type { ExtensionAgentTools } from "./types";

/** The owning conversation's capabilities for an extension context and its external children. */
export interface ExtensionAgentToolAccess {
	sessionTools?: ExtensionAgentTools;
	assertOwner(): void;
	canSendAsChild(): boolean;
	canUseChildTodo(): boolean;
}

/** Bind a capability to the registered session and the conversation that created the context. */
export function createSessionAgentToolAccess(
	toolSession: Pick<
		ToolSession,
		| "agentRegistry"
		| "asyncJobManager"
		| "enableIrc"
		| "getAgentId"
		| "getSessionFile"
		| "restrictToolNames"
		| "settings"
		| "taskDepth"
	>,
	session: AgentSession,
	generation: number,
	subagent: boolean,
	hasNativeTodo: () => boolean,
): ExtensionAgentToolAccess {
	const { agentRegistry: registry, settings } = toolSession;
	const senderId = toolSession.getAgentId?.();
	const { sessionManager } = session;
	const sessionId = sessionManager.getSessionId();
	const isOwner = () => {
		if (
			!senderId ||
			session.isDisposed ||
			session.isSessionTransitioning ||
			sessionManager.getSessionId() !== sessionId
		) {
			return false;
		}
		const ref = registry?.get(senderId);
		return (
			ref?.session === session &&
			ref.generation === generation &&
			(ref.status === "running" || ref.status === "idle")
		);
	};
	const assertOwner = () => {
		if (!isOwner()) throw new Error("This agent session is no longer active.");
	};
	const canSend = (asSubagent: boolean) =>
		toolSession.enableIrc !== false && isIrcEnabled(settings, toolSession.taskDepth ?? 0, asSubagent);
	const canTodo = () =>
		cfgTodoEnabled.get(settings) && hasNativeTodo() && session.getEnabledToolNames().includes("todo");

	return {
		assertOwner,
		canSendAsChild: () => canSend(true),
		canUseChildTodo: () => toolSession.restrictToolNames !== true && cfgTodoEnabled.get(settings),
		get sessionTools(): ExtensionAgentTools {
			return {
				send:
					registry && senderId && canSend(subagent)
						? async (to, message, signal) => {
								const assertLive = () => {
									signal?.throwIfAborted();
									assertOwner();
									if (!canSend(subagent)) throw new Error("Peer messaging is unavailable in this session.");
								};
								assertLive();
								return sendAgentMessage(
									{
										registry,
										senderId,
										senderGeneration: generation,
										sessionFileHint: toolSession.getSessionFile(),
										jobs: toolSession.asyncJobManager,
										signal,
										assertLive,
									},
									to,
									message,
									cfgTaskCrossInstance.get(settings),
								);
							}
						: undefined,
				todo: canTodo()
					? async (args, signal) => {
							signal?.throwIfAborted();
							assertOwner();
							if (!canTodo()) throw new Error("Todo is unavailable in this session.");
							const navigation = sessionManager.branchNavigationRevision;
							return executeExtensionTodo(
								new TodoTool({
									getSessionFile: toolSession.getSessionFile,
									getTodoPhases: () => session.getTodoPhases(),
									setTodoPhases: (phases, op) => session.commitTodoPhases(phases, op),
									applyTodoChange: (change, commit, signal) =>
										session.applyTodoChange(
											change,
											commit,
											signal,
											() => isOwner() && canTodo() && sessionManager.branchNavigationRevision === navigation,
										),
								}),
								args,
								signal,
							);
						}
					: undefined,
			};
		},
	};
}

export function agentToolSignal(scope?: AbortSignal, call?: AbortSignal): AbortSignal | undefined {
	return scope && call && scope !== call ? AbortSignal.any([scope, call]) : (scope ?? call);
}

/** The native tool's result, without pretending a refused operation succeeded. */
export async function executeExtensionTodo(
	tool: TodoTool,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<string> {
	const result = await tool.execute("extension-todo", args, signal);
	const text = result.content.find(block => block.type === "text")?.text ?? "Todo operation failed.";
	if (result.isError) throw new Error(text);
	return text;
}
