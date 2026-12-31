import { isRecord } from "@oh-my-pi/pi-utils";
import type { ProviderActivity } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "../session/session-entries";
import type { ReviewEdit, ReviewScope, ReviewSettings } from "./approval-policy";
import type { ApprovalReview } from "./approval-review";

export type ReviewPolicy = (revision?: string, edit?: ReviewEdit) => ReviewSettings;
export type ReviewRequest =
	| { op: "retry" }
	| { op: "ask"; text: string }
	| { op: "save"; revision: string; scope: ReviewScope; text: string }
	| { op: "settings"; revision: string; edit?: ReviewEdit };

function scope(value: unknown): value is ReviewScope {
	return value === "task" || value === "phase" || value === "chat" || value === "workspace" || value === "global";
}

export function parseReview(value: unknown): ReviewRequest | undefined {
	if (!isRecord(value)) return;
	const { op, revision, edit, text } = value;
	if (op === "retry") return { op };
	if (op === "ask" && typeof text === "string") return { op, text };
	if (typeof revision !== "string") return;
	if (op === "save" && typeof text === "string" && scope(value.scope))
		return { op, revision, scope: value.scope, text };
	if (op !== "settings") return;
	if (edit == null) return { op, revision };
	if (!isRecord(edit)) return;
	const { id, enabled, model, investigate } = edit;
	if (edit.op === "configure" && typeof model === "string" && typeof investigate === "boolean")
		return { op, revision, edit: { op: edit.op, model, investigate } };
	if (edit.op === "add" && typeof edit.text === "string" && scope(edit.scope))
		return { op, revision, edit: { op: edit.op, scope: edit.scope, text: edit.text } };
	if (typeof id !== "string") return;
	if (edit.op === "delete") return { op, revision, edit: { op: edit.op, id } };
	if (edit.op === "update" && typeof edit.text === "string" && typeof enabled === "boolean")
		return { op, revision, edit: { op: edit.op, id, text: edit.text, enabled } };
}

export function projectReview(review: ApprovalReview, mask: (text: string) => string): ApprovalReview {
	return {
		action: mask(review.action),
		purpose: mask(review.purpose),
		risk: mask(review.risk),
		command: mask(review.command),
		source: mask(review.source),
		reviewer: mask(review.reviewer),
		recommendation: review.recommendation,
		timedOut: review.timedOut,
		inspected: review.inspected.map(mask),
		instructions: review.instructions.map(mask),
		suggestion: mask(review.suggestion),
		turns: review.turns.map(({ question, answer }) => ({ question: mask(question), answer: mask(answer) })),
		busy: false,
		scopes: review.scopes,
		revision: review.revision,
	};
}

export interface ApprovalReceipt {
	reviewer: string;
	justification: string;
	instructions: string[];
	approved: boolean;
}

export function receipt(value: unknown, mask: (text: string) => string): ApprovalReceipt | undefined {
	if (!isRecord(value)) return;
	const { reviewer, justification, approved, instructions } = value;
	if (
		typeof reviewer !== "string" ||
		typeof justification !== "string" ||
		typeof approved !== "boolean" ||
		!Array.isArray(instructions) ||
		!instructions.every(item => typeof item === "string")
	)
		return;
	return {
		reviewer: mask(reviewer),
		justification: mask(justification),
		approved,
		instructions: instructions.map(mask),
	};
}

/** Match within one provider turn only. A provider ID is never a native tool handle. */
export function providerReceipts(items: readonly ProviderActivity[] | undefined, mask: (text: string) => string) {
	if (!items?.some(item => item.name === "approval" && "approval" in item)) return;
	const tools = new Map<string, ProviderActivity | null>();
	const reports = new Map<string, ProviderActivity | null>();
	for (const item of items) {
		if (!("toolCallId" in item) || typeof item.toolCallId !== "string" || !item.toolCallId) continue;
		const byId = item.name === "approval" ? reports : tools;
		byId.set(item.toolCallId, byId.has(item.toolCallId) ? null : item);
	}
	const matched = new Map<ProviderActivity, ApprovalReceipt | null>();
	for (const [id, report] of reports) {
		const tool = tools.get(id);
		if (!tool || !report || !("approval" in report)) continue;
		const approval = receipt(report.approval, mask);
		if (!approval) continue;
		matched.set(tool, approval);
		matched.set(report, null);
	}
	return matched;
}

export const APPROVAL_RECEIPT = "companion-approval-receipt";

/** Only an unambiguous tool call and receipt on this journal branch can be joined. */
export function journalReceipts(branch: readonly SessionEntry[] | undefined, mask: (text: string) => string) {
	if (!branch?.some(entry => entry.type === "custom" && entry.customType === APPROVAL_RECEIPT)) return;
	const calls = new Set<string>();
	const approvals = new Map<string, ApprovalReceipt | undefined>();
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			for (const part of entry.message.content) {
				if (part.type !== "toolCall") continue;
				if (calls.has(part.id)) approvals.set(part.id, undefined);
				calls.add(part.id);
			}
		} else if (entry.type === "custom" && entry.customType === APPROVAL_RECEIPT && isRecord(entry.data)) {
			const { toolCallId, approval } = entry.data;
			if (typeof toolCallId === "string" && toolCallId && calls.has(toolCallId))
				approvals.set(toolCallId, approvals.has(toolCallId) ? undefined : receipt(approval, mask));
		}
	}
	return approvals;
}
