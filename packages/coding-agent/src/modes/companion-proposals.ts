import { errorMessage } from "@oh-my-pi/pi-utils";
import { tuningAdvisor } from "../session/companion-tuning";
import { CompanionAnswerRejected, type CompanionDialog } from "./companion-bridge";

type ProposalPresentation = (() => void) & { update(remote?: CompanionDialog): void };

export interface LaunchSettings {
	path?: string;
	model?: string;
	effort?: string;
}

export interface LaunchModel {
	id: string;
	levels: string[];
	window: number;
	resident?: true;
	unavailable?: string;
}

export interface ProposalCatalog {
	models: LaunchModel[];
	current?: string;
}

export interface Proposal extends ProposalCatalog {
	settings: LaunchSettings;
}

export interface ProposalHost {
	catalog?(): ProposalCatalog;
	/** Throw if the starting prompt cannot be shown in Companion. */
	present(dialog: CompanionDialog): ProposalPresentation;
	available(): boolean;
}

export type ProposalOutcome =
	| { status: "started"; session: string }
	| { status: "revise"; feedback: string }
	| { status: "failed"; reason: string }
	| { status: "unavailable"; reason?: string }
	| { status: "invalid"; reason: string }
	| { status: "rejected" | "canceled" | "uncertain" | "busy" };

interface ProposalBinding {
	host: ProposalHost;
	cancel?: () => void;
}

const hosts = new Map<string, ProposalBinding>();
const MAX_PROMPT_BYTES = 65536;
const MAX_PATH_BYTES = 1024;
const MAX_FOLDER_NAME_BYTES = 255;
const PATH_UNSUPPORTED = /["\\:<>|?*$\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/** The hub checks directory access and containment. Here, check syntax and the models offered for review. */
export function launchSettingsError(settings: LaunchSettings, catalog: ProposalCatalog): string | undefined {
	const { path, model, effort } = settings;
	if (path && (path.length > MAX_PATH_BYTES || Buffer.byteLength(path) > MAX_PATH_BYTES))
		return "Use a folder path of at most 1,024 bytes.";
	if (
		path?.trim() &&
		(PATH_UNSUPPORTED.test(path) ||
			path
				.split("/")
				.some(
					part =>
						!part ||
						part.trim() !== part ||
						part.startsWith(".") ||
						part.startsWith("~") ||
						part.endsWith(".") ||
						Buffer.byteLength(part) > MAX_FOLDER_NAME_BYTES,
				))
	) {
		return "Enter a subfolder path such as packages/app, or leave the path blank to use the current folder.";
	}
	if (model === undefined && effort === undefined) return;
	const target = model ?? catalog.current;
	if (target === undefined) return "Choose a model before setting effort. The current model is not available.";
	const selected = catalog.models.find(item => item.id === target);
	if (!selected || selected.unavailable !== undefined)
		return "Choose an available model using its exact provider/id, or leave the model and effort blank.";
	if (effort === undefined || selected.levels.includes(effort)) return;
	return selected.levels.length
		? `Choose an effort supported by this model: ${selected.levels.join(", ")}.`
		: "This model does not offer effort choices. Leave the effort blank.";
}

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
	settings: LaunchSettings = {},
	signal?: AbortSignal,
): Promise<ProposalOutcome> {
	if (signal?.aborted) return { status: "canceled" };
	if (tuningAdvisor()) return { status: "unavailable", reason: "Tuning sessions cannot propose other sessions." };
	if (!prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) {
		return { status: "invalid", reason: "Enter a starting prompt with text and at most 65,536 bytes." };
	}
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
		const catalog: ProposalCatalog = binding.host.catalog?.() ?? { models: [] };
		const reason = launchSettingsError(settings, catalog);
		if (reason) {
			finish({ status: "invalid", reason });
			return promise;
		}
		presentation = binding.host.present({
			title: `Review a new session in ${workspace}`,
			context: "You can edit the starting prompt, folder, model, and effort before you approve.",
			humanWait: true,
			launch: true,
			proposal: {
				...catalog,
				settings: {
					path: settings.path?.trim() ? settings.path : undefined,
					model: settings.model ?? (settings.effort !== undefined ? catalog.current : undefined),
					effort: settings.effort,
				},
			},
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
							title: "What changes do you want in the proposal?",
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
