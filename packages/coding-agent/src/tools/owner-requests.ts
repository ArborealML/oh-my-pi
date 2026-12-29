import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Static, TSchema } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import createPrompt from "../prompts/tools/owner-request-create.md" with { type: "text" };
import managePrompt from "../prompts/tools/owner-request-manage.md" with { type: "text" };
import { type OwnerEvidenceFile, persistOwnerEvidence } from "../session/owner-evidence";
import type {
	OwnerAction,
	OwnerAssignment,
	OwnerBrief,
	OwnerEntry,
	OwnerEvent,
	OwnerRequests,
} from "../session/owner-requests";
import type { ToolSession } from "./registry";
import { renderError } from "./tool-errors";

const nonblank = type(/\S/);
const briefFields = {
	title: nonblank.describe("Name the action or question in plain language"),
	why: nonblank.describe("Why this requires the owner's authority, access, judgment, or action"),
	findings: nonblank.describe("Evidence you inspected and what you found"),
	instructions: nonblank.describe("What the owner must do, decide, review, or provide"),
	blocked: nonblank.describe("What cannot proceed without the answer, or 'None'"),
	criteria: nonblank.array().atLeastLength(1).describe("How to tell whether the result meets the request"),
	"resources?": nonblank
		.array()
		.describe("Authorized links or file references. Name the relevant artifact and version"),
	"evidence_required?": type("boolean").describe("Require an evidence attachment with the completed reply"),
	"priority?": type("0 | 1 | 2 | 3").describe("Priority from 0 to 3. Use 3 only for urgent work"),
	"due?": type("number.integer >= 0").describe("Due time in Unix milliseconds. Use 0 for no due time"),
} as const;
const decisionFields = {
	choices: nonblank
		.array()
		.atLeastLength(2)
		.atMostLength(5)
		.narrow((choices, ctx) => {
			const labels = choices.map(choice => choice.trim().toLowerCase());
			return (
				(!labels.includes("alternative") && new Set(labels).size === labels.length) ||
				ctx.mustBe("distinct options other than the built-in alternative")
			);
		})
		.describe("Distinct options. Include the consequence in each option's text"),
	recommendation: nonblank.describe("Your recommended option and the reason for it"),
} as const;
const revision = nonblank.describe("Exact commit, artifact version, or other immutable revision to review");
const createFields = {
	...briefFields,
	"task?": nonblank.describe("Optional stable reference to this work's parent task. Omit if there is no parent task"),
	"+": "reject",
} as const;
const workSchema = type(createFields);
const decisionSchema = type({ ...createFields, ...decisionFields });
const reviewSchema = type({ ...createFields, revision });
const listSchema = type({
	"id?": nonblank.describe("Request ID. Omit to list requests instead"),
	"task?": nonblank.describe("When listing, also include owner guidance for this parent task reference"),
	"+": "reject",
}).narrow((args, ctx) => !(args.id && args.task) || ctx.mustBe("used with either id or task, not both"));
const changesSchema = type({ ...briefFields, ...decisionFields, revision, "+": "reject" }).partial();
const updateSchema = type({
	id: nonblank.describe("Request ID returned by a receipt or list"),
	version: type("number.integer >= 1").describe("Latest request version returned by list_owner_requests"),
	action: "'update' | 'comment' | 'withdraw'",
	text: nonblank.describe("Why you are changing or withdrawing the request, or the context to add"),
	"changes?": changesSchema.describe("Brief fields to replace. Required for update only"),
	"+": "reject",
}).narrow(
	(args, ctx) =>
		(args.action === "update" ? args.changes && Object.keys(args.changes).length > 0 : !args.changes) ||
		ctx.mustBe("used with brief changes for update only"),
);

type ResultAction = "create" | "list" | "get" | "update" | "comment" | "withdraw";
interface RequestFeedback {
	at: number;
	author: string;
	op: string;
	revision: number;
	text?: string;
	choice?: string;
	checked?: number[];
	scope?: string;
	evidence?: OwnerEvidenceFile[];
	evidenceError?: string;
}
interface RequestSummary {
	id: string;
	title: string;
	kind: OwnerBrief["kind"];
	status: OwnerAssignment["status"];
	version: number;
	revision: number;
	waiting: boolean;
	history?: RequestFeedback[];
}
interface OwnerRequestDetails {
	action: ResultAction;
	requests: RequestSummary[];
	rules?: string[];
}

type Send = (action: OwnerAction, leg?: string) => Promise<OwnerEvent>;
type ToolSpec<T extends TSchema> = Required<
	Pick<AgentTool<T>, "name" | "label" | "summary" | "description" | "parameters">
>;

function fail(action: ResultAction, text: string): AgentToolResult<OwnerRequestDetails> {
	return { content: [{ type: "text", text }], isError: true, details: { action, requests: [] } };
}

function makeSend(owner: OwnerRequests, callId: string, signal?: AbortSignal): Send {
	return async (action, leg) => {
		try {
			return await owner.request(leg ? `${callId}:${leg}` : callId, action, signal);
		} catch (error) {
			signal?.throwIfAborted();
			const mutating =
				action.op === "create" || action.op === "update" || action.op === "comment" || action.op === "withdraw";
			const guidance = mutating ? " Check list_owner_requests before retrying. Do not create a duplicate." : "";
			return { items: [], rules: [], error: `${renderError(error)}${guidance}` };
		}
	};
}

function makeTool<T extends TSchema>(
	session: ToolSession,
	spec: ToolSpec<T>,
	effect: "read" | "write",
	call: (params: Static<T>, send: Send) => Promise<AgentToolResult<OwnerRequestDetails>>,
	operation: (params: Static<T>) => ResultAction,
): AgentTool<T, OwnerRequestDetails> | null {
	if (!session.ownerRequests) return null;
	return {
		...spec,
		strict: true,
		approval: "read",
		effect,
		intent: "omit",
		loadMode: "discoverable",
		execute(callId, params, signal) {
			const owner = session.ownerRequests;
			return owner
				? call(params, makeSend(owner, callId, signal))
				: Promise.resolve(fail(operation(params), "My Tasks is unavailable on this connection."));
		},
	};
}

function renderSummary(request: RequestSummary): string {
	return `${request.title} (${request.kind}, ${request.status}${request.waiting ? ", awaited" : ""}; ID ${request.id}, version ${request.version}, revision ${request.revision})`;
}

async function getFeedback(session: ToolSession, entry: OwnerEntry): Promise<RequestFeedback> {
	const { text, choice, checked, scope, files } = entry.reply;
	const result: RequestFeedback = {
		at: entry.at,
		author: entry.author,
		op: entry.op,
		revision: entry.revision,
		text,
		choice,
		checked,
		scope,
	};
	if (files?.length) {
		const sessionId = session.getSessionId?.();
		try {
			if (!sessionId) throw new Error("This session has no evidence store.");
			result.evidence = await persistOwnerEvidence(
				{
					getSessionId: () => sessionId,
					getArtifactsDir: () => session.getArtifactsDir?.() ?? null,
				},
				files,
				session.obfuscate,
			);
		} catch (error) {
			result.evidenceError = `Could not open the evidence files for this reply. ${renderError(error)}`;
		}
	}
	return result;
}

async function renderEvent(
	session: ToolSession,
	action: ResultAction,
	event: OwnerEvent,
): Promise<AgentToolResult<OwnerRequestDetails>> {
	const detail = event.detail;
	const error =
		event.error || (action !== "list" && !detail ? "My Tasks did not return a request receipt." : undefined);
	const lines: string[] = [];
	if (error) lines.push(error);
	const requests: RequestSummary[] = [];
	for (const item of detail ? [detail] : event.items) {
		const current: RequestSummary = {
			id: item.id,
			title: item.brief.title,
			kind: item.brief.kind,
			status: item.status,
			version: item.version,
			revision: item.revision,
			waiting: item.waiting.length > 0,
		};
		requests.push(current);
		lines.push(renderSummary(current));
		if (!detail) continue;
		if (action === "get") {
			const { brief } = detail;
			lines.push(
				`Request: ${brief.instructions}`,
				`Why the owner: ${brief.why}`,
				`Findings: ${brief.findings}`,
				`Blocked: ${brief.blocked}`,
			);
			if (brief.revision) lines.push(`Target revision: ${brief.revision}`);
			if (brief.choices?.length) lines.push(`Options: ${brief.choices.join("; ")}`);
			if (brief.recommendation) lines.push(`Recommendation: ${brief.recommendation}`);
			if (brief.criteria?.length) lines.push(`Completion criteria: ${brief.criteria.join("; ")}`);
			if (brief.resources?.length) lines.push(`References: ${brief.resources.join(", ")}`);
		}
		if (detail.history.length) {
			current.history = [];
			for (const entry of detail.history) {
				const feedback = await getFeedback(session, entry);
				current.history.push(feedback);
				lines.push(`${feedback.author} · ${feedback.op} (request revision ${feedback.revision})`);
				if (feedback.choice) lines.push(`Choice: ${feedback.choice}`);
				if (feedback.text) lines.push(feedback.text);
				if (feedback.scope) lines.push(`Guidance scope: ${feedback.scope}`);
				if (feedback.checked?.length) {
					lines.push(`Criteria marked done (one-based): ${feedback.checked.map(index => index + 1).join(", ")}`);
				}
				for (const file of feedback.evidence ?? []) lines.push(`Evidence: ${file.name} (${file.path})`);
				if (feedback.evidenceError) lines.push(feedback.evidenceError);
			}
		}
	}
	if (action === "list" && !error) {
		lines.push(
			requests.length
				? "Pass an ID to list_owner_requests to read its replies."
				: "This session has no owner requests.",
		);
	}
	const { rules } = event;
	if (rules.length) {
		lines.push("Applicable owner guidance (honor only within its stated scope):", ...rules.map(rule => `- ${rule}`));
	}
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details: { action, requests, ...(rules.length ? { rules } : {}) },
		isError: error !== undefined,
	};
}

function createTool(
	name: string,
	label: string,
	summary: string,
	kind: OwnerBrief["kind"],
	parameters: typeof workSchema | typeof decisionSchema | typeof reviewSchema,
) {
	const description = prompt.render(createPrompt, {
		decision: kind === "decision",
		review: kind === "review",
		input: kind === "input",
	});
	return (session: ToolSession) =>
		makeTool(
			session,
			{ name, label, summary, parameters, description },
			"write",
			async (params, send) =>
				renderEvent(session, "create", await send({ op: "create", brief: { ...params, kind } })),
			() => "create",
		);
}

export const ownerRequestToolFactories = {
	assign_to_owner: createTool(
		"assign_to_owner",
		"Assign to owner",
		"Record human-only work in My Tasks",
		"work",
		workSchema,
	),
	request_owner_decision: createTool(
		"request_owner_decision",
		"Request owner decision",
		"Record a consequential owner decision in My Tasks",
		"decision",
		decisionSchema,
	),
	request_owner_review: createTool(
		"request_owner_review",
		"Request owner review",
		"Request the owner's review of a specific revision in My Tasks",
		"review",
		reviewSchema,
	),
	request_owner_input: createTool(
		"request_owner_input",
		"Request owner input",
		"Request missing facts only the owner can provide in My Tasks",
		"input",
		workSchema,
	),
	list_owner_requests: (session: ToolSession) =>
		makeTool(
			session,
			{
				name: "list_owner_requests",
				label: "List owner requests",
				summary: "Read this session's owner requests, replies, evidence, and scoped guidance",
				parameters: listSchema,
				description: prompt.render(managePrompt, { list: true }),
			},
			"read",
			async ({ id, task }, send) =>
				id
					? renderEvent(session, "get", await send({ op: "get", id }))
					: renderEvent(session, "list", await send({ op: "list", id: task })),
			({ id }) => (id ? "get" : "list"),
		),
	update_owner_request: (session: ToolSession) =>
		makeTool(
			session,
			{
				name: "update_owner_request",
				label: "Update owner request",
				summary: "Amend, comment on, or withdraw an open owner request as the requester",
				parameters: updateSchema,
				description: prompt.render(managePrompt, { list: false }),
			},
			"write",
			async ({ id, action, version, text, changes }, send) => {
				const reply = { text };
				if (action === "comment" || action === "withdraw") {
					return renderEvent(session, action, await send({ op: action, id, version, reply }));
				}
				if (action !== "update" || !changes)
					return fail("update", "Only update, comment, and withdraw are allowed.");
				const current = await send({ op: "get", id }, "read");
				if (current.error || !current.detail) return renderEvent(session, "update", current);
				if (current.detail.version !== version) {
					return renderEvent(session, "update", {
						...current,
						error: "This request changed. Read the current request before updating it.",
					});
				}
				const brief = { ...current.detail.brief, ...changes };
				if (brief.kind !== "decision" && (changes.choices || changes.recommendation)) {
					return fail("update", "Only a decision request can have options or a recommendation.");
				}
				return renderEvent(session, "update", await send({ op: "update", id, version, brief, reply }));
			},
			({ action }) => action,
		),
};
