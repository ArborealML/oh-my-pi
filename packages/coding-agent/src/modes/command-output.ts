import { AsyncLocalStorage } from "node:async_hooks";

/** A command can keep updating a display after its submission has returned.
 * Capture the submitting view, not whichever terminal happens to be focused later. */
export interface CommandOutput {
	id?: string;
	title: string;
	text: string;
	status: string;
	replyTo?: string;
}

/** Internal only. The bridge projects the capability to an opaque wire target. */
export interface CommandOutputReply {
	isCurrent(): boolean;
	run(text: string): Promise<void>;
}

export interface CommandOutputSink {
	verify(): void;
	publish(output: Omit<CommandOutput, "replyTo">, reply?: CommandOutputReply): void;
}

export const commandOutput = new AsyncLocalStorage<CommandOutputSink>();
