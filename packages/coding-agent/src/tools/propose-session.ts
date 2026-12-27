import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import { type ProposalOutcome, requestSessionProposal } from "../modes/companion-proposals";
import proposalDescription from "../prompts/tools/propose-session.md" with { type: "text" };
import proposalResult from "../prompts/tools/propose-session-result.md" with { type: "text" };
import { isLocalAgentSession } from "../session/agent-session-handle";
import type { ToolSession } from "./registry";

const proposalSchema = type({ prompt: type("string").describe("The first message in the proposed session") });

export class ProposeSessionTool implements AgentTool<typeof proposalSchema, ProposalOutcome> {
	readonly name = "propose_session";
	readonly approval = "read" as const;
	readonly label = "Propose session";
	readonly summary = "Ask the user to start a new session in this workspace through Companion";
	readonly description = prompt.render(proposalDescription);
	readonly parameters = proposalSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): ProposeSessionTool | null {
		return session.tuiTranscript && (session.taskDepth ?? 0) === 0 && !session.advisor && !session.tanFork
			? new ProposeSessionTool(session)
			: null;
	}

	async execute(
		_toolCallId: string,
		params: typeof proposalSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ProposalOutcome>> {
		const id = this.session.getSessionId?.();
		let result: ProposalOutcome = { status: "unavailable" };
		if (id) {
			const owner = this.session.getAgentSession?.();
			const propose = () => requestSessionProposal(id, this.session.cwd, params.prompt, signal);
			result = await (owner && isLocalAgentSession(owner) ? owner.waitForUser(propose) : propose());
		}
		const { status } = result;
		return {
			content: [{ type: "text", text: prompt.render(proposalResult, result) }],
			details: result,
			isError:
				status === "failed" ||
				status === "uncertain" ||
				status === "unavailable" ||
				status === "busy" ||
				status === "invalid",
		};
	}
}
