import { type AgentMessage, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";
import type { TodoPhase, TodoStatus } from "../tools/details/todo";
import { committedTodoPhases, isTodoPhase, USER_TODO_EDIT_CUSTOM_TYPE } from "../tools/todo";

type ToolResult = Extract<AgentMessage, { role: "toolResult" }>;
export type TodoAgentLookup = (id: string, resultTime: number, taskCallId: string) => string | undefined;

export type TodoTimelineOp = "init" | "append" | "start" | "done";

export interface TodoLinks {
	elapsedMs?: number;
	registered?: string;
	starts?: string[];
	completed?: string;
	agents?: string[];
	/** Worker-to-host evidence only. Never forwarded to Companion. */
	assignments?: { id: string; timestamp: number; toolCallId: string }[];
}

interface TodoRecord {
	startedAt?: number;
	completedAt?: number;
	status: TodoStatus;
	registered?: string;
	starts?: string[];
	completed?: string;
	assignments?: Map<string, { timestamp: number; toolCallId: string }>;
}

export const MAX_TODO_LINKS = 16;

function todoCommit(message: ToolResult) {
	if (message.toolName !== "todo" || !isRecord(message.details) || message.details.uncommitted !== undefined)
		return undefined;
	const phases = committedTodoPhases(message);
	return phases && { phases, op: message.details.op, completed: message.details.completedTasks };
}

function startedTask(phases: readonly TodoPhase[]) {
	let start: { phase: string; content: string } | undefined;
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.status !== "in_progress") continue;
			if (start) return undefined;
			start = { phase: phase.name, content: task.content };
		}
	}
	return start;
}

/** Visible activity landmarks come from committed results, not apparent status transitions. */
export function todoTimeline(message: ToolResult): { op: TodoTimelineOp; started?: string } | undefined {
	if (message.toolName !== "todo" || !isRecord(message.details)) return undefined;
	const { op } = message.details;
	if (op !== "init" && op !== "append" && op !== "start" && op !== "done") return undefined;
	const commit = todoCommit(message);
	if (!commit) return undefined;
	// Even when this task was already in progress, the explicit start still happened.
	return { op, started: op === "start" ? startedTask(commit.phases)?.content : undefined };
}

type PhaseIndex = Map<string, Map<string, TodoRecord | null>>;

/** Index durable history, not the latest page or a comparison of successive live todo displays. */
export class CompanionTodoHistory {
	#items: PhaseIndex = new Map();
	#ambiguous = new Set<string>();

	constructor(messages: readonly AgentMessage[], branch?: readonly SessionEntry[]) {
		const visible = new Set<ToolResult>();
		const ids = new Set<string>();
		for (const message of messages) {
			if (message.role !== "toolResult" || isSyntheticToolResultMessage(message)) continue;
			if (ids.has(message.toolCallId)) this.#ambiguous.add(message.toolCallId);
			else ids.add(message.toolCallId);
			if (branch) visible.add(message);
			else this.#apply(message);
		}
		if (!branch) return;
		for (const entry of branch) {
			if (entry.type === "message" && entry.message.role === "toolResult" && visible.has(entry.message)) {
				this.#apply(entry.message);
			} else if (entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE) {
				const phases = isRecord(entry.data) && entry.data.phases;
				if (Array.isArray(phases) && phases.every(isTodoPhase)) this.#update(phases);
			}
		}
	}

	#apply(message: ToolResult): void {
		const { toolName, toolCallId, details, timestamp } = message;
		if (toolName === "task") {
			if (!isRecord(details) || !Array.isArray(details.todoAssignments)) return;
			// A sibling can fail the batch. Only retain assignments corroborated
			// by its successful results or registered background jobs in that case.
			let siblings: Set<string> | undefined;
			if (message.isError) {
				siblings = new Set();
				if (Array.isArray(details.results)) {
					for (const child of details.results) {
						if (
							isRecord(child) &&
							typeof child.id === "string" &&
							child.exitCode === 0 &&
							!child.aborted &&
							child.error === undefined
						)
							siblings.add(child.id);
					}
				}
				if (Array.isArray(details.progress)) {
					for (const child of details.progress) {
						if (isRecord(child) && typeof child.id === "string") siblings.add(child.id);
					}
				}
			}
			for (const assignment of details.todoAssignments) {
				if (!isRecord(assignment)) continue;
				const { phase, content, agentId } = assignment;
				if (typeof phase !== "string" || typeof content !== "string" || typeof agentId !== "string" || !agentId)
					continue;
				if (siblings && !siblings.has(agentId)) continue;
				const item = this.#items.get(phase)?.get(content);
				if (!item) continue;
				const assignments = (item.assignments ??= new Map());
				assignments.delete(agentId);
				assignments.set(agentId, { timestamp, toolCallId });
				if (assignments.size > MAX_TODO_LINKS) assignments.delete(assignments.keys().next().value!);
			}
			return;
		}
		const commit = todoCommit(message);
		if (!commit) return;
		const { op, phases, completed } = commit;
		if (op === "init") this.#items.clear();
		this.#update(phases, op === "init" || op === "append" ? toolCallId : undefined);
		if (op === "start") {
			const start = startedTask(phases);
			const item = start && this.#items.get(start.phase)?.get(start.content);
			if (!item) return;
			const starts = (item.starts ??= []);
			if (starts.length === MAX_TODO_LINKS) starts.shift();
			starts.push(toolCallId);
			item.startedAt = timestamp;
		} else if (op === "done" && Array.isArray(completed)) {
			for (const transition of completed) {
				if (!isRecord(transition) || typeof transition.phase !== "string" || typeof transition.content !== "string")
					continue;
				const item = this.#items.get(transition.phase)?.get(transition.content);
				if (item?.status === "completed") {
					item.completed = toolCallId;
					item.completedAt = timestamp;
				}
			}
		}
	}

	#update(phases: readonly TodoPhase[], registered?: string): void {
		const next: PhaseIndex = new Map();
		for (const phase of phases) {
			const previous = this.#items.get(phase.name);
			let tasks = next.get(phase.name);
			if (!tasks) next.set(phase.name, (tasks = new Map()));
			for (const task of phase.tasks) {
				if (tasks.has(task.content)) {
					tasks.set(task.content, null);
					continue;
				}
				const old = previous?.get(task.content);
				const item = old ?? { status: task.status, registered: old === null ? undefined : registered };
				item.status = task.status;
				if (task.status !== "completed") item.completed = undefined;
				tasks.set(task.content, item);
			}
		}
		this.#items = next;
	}

	links(
		phase: string,
		content: string,
		status: TodoStatus,
		toolIdentity: (id: string) => string | undefined,
		agentIdentity?: TodoAgentLookup,
		worker = false,
	): TodoLinks | undefined {
		const item = this.#items.get(phase)?.get(content);
		if (!item) return undefined;
		const resolve = (id: string) => (this.#ambiguous.has(id) ? undefined : toolIdentity(id));
		const registered = item.registered && resolve(item.registered);
		const completed = status === "completed" && item.completed ? resolve(item.completed) : undefined;
		const starts = item.starts?.map(resolve).filter(id => id !== undefined);
		let agents: string[] | undefined;
		let assignments: TodoLinks["assignments"];
		if ((agentIdentity || worker) && item.assignments) {
			for (const [rawId, { timestamp, toolCallId }] of item.assignments) {
				if (!toolCallId || this.#ambiguous.has(toolCallId)) continue;
				if (worker) {
					if (toolIdentity(rawId) && toolIdentity(toolCallId))
						(assignments ??= []).push({ id: rawId, timestamp, toolCallId });
					continue;
				}
				const id = agentIdentity?.(rawId, timestamp, toolCallId);
				if (id) (agents ??= []).push(id);
			}
		}
		if (registered || completed || starts?.length || agents || assignments) {
			const links: TodoLinks = {
				registered,
				completed,
				starts: starts?.length ? starts : undefined,
				agents,
				assignments,
			};
			// A resume doesn't tell us how long the task was paused.
			const { startedAt, completedAt } = item;
			if (
				completed &&
				starts?.length === 1 &&
				item.starts?.length === 1 &&
				startedAt !== undefined &&
				completedAt !== undefined &&
				Number.isSafeInteger(startedAt) &&
				Number.isSafeInteger(completedAt) &&
				startedAt > 0 &&
				completedAt > startedAt
			)
				links.elapsedMs = completedAt - startedAt;
			return links;
		}
	}
}
