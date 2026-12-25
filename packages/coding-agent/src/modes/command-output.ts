import { AsyncLocalStorage } from "node:async_hooks";

/** A command can keep updating a display after its submission has returned.
 * Capture the submitting view, not whichever terminal happens to be focused later. */
export interface CommandOutput {
	title: string;
	text: string;
	status: string;
}

export const commandOutput = new AsyncLocalStorage<{
	verify(): void;
	publish(output: CommandOutput): void;
}>();
