import { errorMessage } from "@oh-my-pi/pi-utils";
import { tuningAdvisor } from "../session/companion-tuning";
import { CompanionAnswerRejected, type CompanionDialog } from "./companion-bridge";

type ProposalPresentation = (() => void) & { update(remote?: CompanionDialog): void };

export interface ProposalHost {
	/** Throw if the starting prompt cannot be shown in Companion. */
	present(dialog: CompanionDialog): ProposalPresentation;
	available(): boolean;
}

export type ProposalOutcome =
	| { status: "started"; session: string }
	| { status: "revise"; feedback: string }
	| { status: "failed"; reason: string }
	| { status: "unavailable"; reason?: string }
	| { status: "rejected" | "canceled" | "uncertain" | "busy" | "invalid" };

interface ProposalBinding {
	host: ProposalHost;
	cancel?: () => void;
}

const hosts = new Map<string, ProposalBinding>();
const MAX_PROMPT_BYTES = 65536;

/** Bind the active Companion presentation for one top-level session. */
export function bindProposals(id: string, host: ProposalHost): () => void {
	const previous = hosts.get(id);
	const binding: ProposalBinding = { host };
	hosts.set(id, binding);
	previous?.cancel?.();
	return () => {
		if (hosts.get(id) !== binding) return;
		hosts.delete(id);
		binding.cancel?.();
	};
}

/** Show a same-workspace proposal. Only Companion can send a launch request. */
export async function requestSessionProposal(
	id: string,
	workspace: string,
	prompt: string,
	signal?: AbortSignal,
): Promise<ProposalOutcome> {
	if (signal?.aborted) return { status: "canceled" };
	if (tuningAdvisor()) return { status: "unavailable", reason: "Tuning sessions cannot propose other sessions." };
	if (!prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) return { status: "invalid" };
	const binding = hosts.get(id);
	if (!binding) return { status: "unavailable" };
	if (binding.cancel) return { status: "busy" };
	if (!binding.host.available()) return { status: "unavailable" };

	const { promise, resolve } = Promise.withResolvers<ProposalOutcome>();
	let phase: "review" | "revision" | "launch" | "done" = "review";
	let presentation: ProposalPresentation | undefined;

	const finish = (outcome: ProposalOutcome): void => {
		if (phase === "done") return;
		phase = "done";
		signal?.removeEventListener("abort", cancel);
		binding.cancel = undefined;
		resolve(outcome);
		presentation?.();
	};

	const cancel = (): void => {
		finish({ status: phase === "launch" ? "uncertain" : "canceled" });
	};

	binding.cancel = cancel;
	signal?.addEventListener("abort", cancel, { once: true });
	try {
		presentation = binding.host.present({
			title: `Review a new session in ${workspace}`,
			context: "Edit the starting prompt before you approve and start the session.",
			humanWait: true,
			launch: true,
			options: ["Decline", "Request revision", "Approve and start"],
			input: { value: prompt, multiline: true },
			answer(choice, text) {
				if (phase !== "review") throw new CompanionAnswerRejected("This proposal is no longer open.");
				switch (choice) {
					case null:
						finish({ status: "canceled" });
						break;
					case 0:
						finish({ status: "rejected" });
						break;
					case 1:
						phase = "revision";
						presentation?.update({
							title: "What changes do you want in the starting prompt?",
							humanWait: true,
							options: ["Cancel", "Send revision notes"],
							input: { value: "", multiline: true },
							answer(revisionChoice, feedback) {
								if (phase !== "revision") throw new CompanionAnswerRejected("This question is no longer open.");
								if (revisionChoice === null || revisionChoice === 0) finish({ status: "canceled" });
								else if (revisionChoice === 1 && feedback?.trim()) finish({ status: "revise", feedback });
								else throw new CompanionAnswerRejected("Enter the changes you want to see.");
							},
						});
						break;
					case 2:
						if (!text?.trim()) throw new CompanionAnswerRejected("Enter a starting prompt before you approve.");
						// The bridge calls answer before asking the hub to launch. Only the hub receipt settles it.
						phase = "launch";
						break;
					default:
						throw new CompanionAnswerRejected("This choice is not available.");
				}
			},
			onLaunch(session, error) {
				if (phase !== "launch") return;
				if (session) finish({ status: "started", session });
				else if (error !== undefined) finish({ status: "failed", reason: error });
				else finish({ status: "uncertain" });
			},
		});
		// Presentation can synchronously trigger a host replacement or cancellation.
		if (binding.cancel !== cancel) presentation();
	} catch (error) {
		finish({ status: "unavailable", reason: errorMessage(error) });
	}
	return promise;
}
