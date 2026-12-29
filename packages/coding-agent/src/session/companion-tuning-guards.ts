import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../config/model-registry";

interface TuningAdvisor {
	readonly provider: string;
	readonly model: string;
}

// Built-ins only. Bash is a single owner-approved invocation; it has no tool-command host.
const INSPECTION_TOOLS: Record<string, true> = { read: true, grep: true, glob: true, find: true, ast_grep: true };
const ACTION_TOOLS: Record<string, true> = { bash: true, edit: true, write: true };
export const TUNING_TOOL_NAMES = [...Object.keys(INSPECTION_TOOLS), ...Object.keys(ACTION_TOOLS)];

export function tuningToolPolicy(name: string, readOnly: boolean): "allow" | "prompt" | "deny" {
	if (Object.hasOwn(INSPECTION_TOOLS, name)) return readOnly ? "allow" : "prompt";
	return Object.hasOwn(ACTION_TOOLS, name) ? "prompt" : "deny";
}

function isTuningModel(advisor: TuningAdvisor, model: Pick<Model, "provider" | "id"> | undefined): boolean {
	return (
		advisor.provider.toLowerCase() !== "air" && model?.provider === advisor.provider && model.id === advisor.model
	);
}

export function assertTuningModel(advisor: TuningAdvisor, model: Pick<Model, "provider" | "id"> | undefined): void {
	if (!isTuningModel(advisor, model)) throw new Error("This tuning session can use only its approved advisor.");
}

export function findTuningModel(
	advisor: TuningAdvisor,
	registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">,
): Model {
	const model = registry.find(advisor.provider, advisor.model);
	if (model === undefined || !isTuningModel(advisor, model) || !registry.hasConfiguredAuth(model)) {
		throw new Error(
			`The approved tuning advisor ${advisor.provider}/${advisor.model} is unavailable. Sign in or approve a different advisor before starting the session.`,
		);
	}
	return model;
}

const INSPECTION_COMMANDS: Record<string, true> = { context: true, hotkeys: true, session: true, tools: true };

export function tuningSlashCommandAllowed(name: string, args = ""): boolean {
	return !args && Object.hasOwn(INSPECTION_COMMANDS, name);
}

const LIVE_CONTROLS: Record<string, true> = {
	interrupt: true,
	immediate: true,
	steer: true,
	followUp: true,
	steerAttached: true,
	followUpAttached: true,
	recall: true,
	cancelQueued: true,
	editQueued: true,
	editQueuedAttached: true,
	previewQueued: true,
	recallQueued: true,
};

export function tuningControlAllowed(op: string): boolean {
	return Object.hasOwn(LIVE_CONTROLS, op);
}

export const TUNING_COMMAND_BLOCKED = "That command is not available in a protected tuning session.";
