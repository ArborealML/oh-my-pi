import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { ApprovalPolicyError, approvalPolicy, type ReviewScope } from "@oh-my-pi/pi-coding-agent/modes/approval-policy";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TodoOperation, TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../helpers/tcodingagen17";

function context(sessionManager: SessionManager, profile: string): InteractiveModeContext {
	return {
		sessionManager,
		session: { settings: { getAgentDir: () => profile } },
	} as unknown as InteractiveModeContext;
}

function add(ctx: InteractiveModeContext, scope: ReviewScope, text: string) {
	return approvalPolicy(ctx, approvalPolicy(ctx).revision, { op: "add", scope, text });
}

function todo(
	manager: SessionManager,
	op: TodoOperation,
	phases: TodoPhase[],
	options?: { isError?: boolean; uncommitted?: "refused" | "stale"; synthetic?: boolean },
) {
	manager.appendMessage({
		role: "toolResult",
		toolCallId: crypto.randomUUID(),
		toolName: "todo",
		details: { op, phases, uncommitted: options?.uncommitted, __synthetic: options?.synthetic },
		content: [],
		isError: options?.isError ?? false,
		timestamp: Date.now(),
	});
}

function checklist(active: string): TodoPhase[] {
	return [
		{
			name: "Review",
			tasks: ["Check", "Verify"].map(content => ({
				content,
				status: content === active ? "in_progress" : "pending",
			})),
		},
		{ name: "Ship", tasks: [{ content: "Publish", status: active === "Publish" ? "in_progress" : "pending" }] },
	];
}

it("shares only explicit workspace and global instructions between chats in one profile", () => {
	using dir = TempDir.createSync("omp-approval-policy-");
	const project = dir.join("project");
	const other = dir.join("other-project");
	const profile = dir.join("profile");
	fs.mkdirSync(project);
	fs.mkdirSync(other);
	fs.mkdirSync(`${project}/approvals`);
	fs.writeFileSync(`${project}/approvals/review.sqlite`, "Project-authored content is not standing policy");

	const first = context(SessionManager.inMemory(project), profile);
	const sameProject = context(SessionManager.inMemory(project), profile);
	const otherProject = context(SessionManager.inMemory(other), profile);
	const otherProfile = context(SessionManager.inMemory(project), dir.join("other-profile"));
	expect(approvalPolicy(first)).toMatchObject({
		investigate: true,
		scopes: ["chat", "workspace", "global"],
		rules: [],
	});
	add(first, "chat", "Check this conversation");
	add(first, "workspace", "Check this project");
	add(first, "global", "Check every action");
	expect(approvalPolicy(sameProject).rules.map(rule => rule.scope)).toEqual(["workspace", "global"]);
	expect(approvalPolicy(otherProject).rules.map(rule => rule.scope)).toEqual(["global"]);
	expect(approvalPolicy(otherProfile).rules).toEqual([]);
});

it("restores chat and active todo instructions when reopening a session", async () => {
	using dir = TempDir.createSync("omp-approval-policy-");
	const profile = dir.join("profile");
	const manager = SessionManager.create(dir.path(), dir.path());
	try {
		manager.appendMessage({ role: "user", content: "Review the change", timestamp: 1 });
		manager.appendMessage(assistantMessage("I will check it.", { timestamp: 2 }));
		todo(manager, "init", checklist("Check"));
		const ctx = context(manager, profile);
		add(ctx, "chat", "Use the conversation context");
		add(ctx, "phase", "Review this phase");
		add(ctx, "task", "Review this task");
	} finally {
		await manager.close();
	}
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a persisted chat");
	const resumed = await SessionManager.open(file, dir.path(), undefined, { suppressBreadcrumb: true });
	try {
		expect(approvalPolicy(context(resumed, profile)).rules.map(rule => rule.scope)).toEqual([
			"chat",
			"phase",
			"task",
		]);
	} finally {
		await resumed.close();
	}
});

it("rejects stale or missing revisions and never edits another chat's rules by ID", () => {
	using dir = TempDir.createSync("omp-approval-policy-");
	const profile = dir.join("profile");
	const manager = SessionManager.inMemory(dir.path());
	const first = context(manager, profile);
	const second = context(manager, profile);
	const initial = approvalPolicy(first);
	const configure = { op: "configure", model: "openrouter/org/model", investigate: true } as const;
	expect(() => approvalPolicy(first, undefined, configure)).toThrow(ApprovalPolicyError);
	const saved = approvalPolicy(second, initial.revision, configure);
	const staleEdit = { op: "add", scope: "chat", text: "Do not save" } as const;
	expect(() => approvalPolicy(first, initial.revision, staleEdit)).toThrow("Approval settings changed");
	expect(approvalPolicy(first)).toMatchObject({ model: "openrouter/org/model", investigate: true, rules: [] });
	const defaults = approvalPolicy(first, saved.revision, { op: "configure", model: "  ", investigate: false });
	expect(defaults).toMatchObject({ model: "", investigate: false });

	const added = add(first, "chat", "Check what the operator requested");
	expect(added.investigate).toBe(false);
	const id = added.rules[0]!.id;
	const differentChat = context(SessionManager.inMemory(dir.path()), profile);
	const remove = { op: "delete", id } as const;
	expect(() => approvalPolicy(differentChat, approvalPolicy(differentChat).revision, remove)).toThrow(
		"no longer active",
	);
	const disabled = approvalPolicy(first, added.revision, { op: "update", id, text: "Changed", enabled: false });
	expect(disabled.rules).toEqual([{ id, scope: "chat", text: "Changed", enabled: false }]);
	expect(approvalPolicy(second, disabled.revision, remove).rules).toEqual([]);
});

it("preserves a phase across committed task changes but never revives a previous task or phase", () => {
	using dir = TempDir.createSync("omp-approval-policy-");
	const manager = SessionManager.inMemory(dir.path());
	const ctx = context(manager, dir.join("profile"));
	const none = approvalPolicy(ctx);
	expect(() => approvalPolicy(ctx, none.revision, { op: "add", scope: "task", text: "Test only" })).toThrow(
		"scope is not active",
	);
	todo(manager, "init", checklist("Check"));
	add(ctx, "phase", "Review phase only");
	const both = add(ctx, "task", "First check only");

	// Noncommits can carry plausible-looking snapshots. They never advance authority.
	todo(manager, "view", checklist("Verify"));
	todo(manager, "start", checklist("Verify"), { isError: true });
	todo(manager, "start", checklist("Verify"), { uncommitted: "stale" });
	todo(manager, "start", checklist("Verify"), { synthetic: true });
	expect(approvalPolicy(ctx)).toEqual(both);

	todo(manager, "start", checklist("Verify"));
	expect(approvalPolicy(ctx).rules.map(rule => rule.scope)).toEqual(["phase"]);
	expect(() => approvalPolicy(ctx, both.revision, { op: "add", scope: "task", text: "Stale task" })).toThrow(
		"Approval settings changed",
	);
	todo(manager, "start", checklist("Check"));
	expect(approvalPolicy(ctx).rules.map(rule => rule.scope)).toEqual(["phase"]);
	todo(manager, "start", checklist("Publish"));
	todo(manager, "start", checklist("Check"));
	expect(approvalPolicy(ctx).rules).toEqual([]);
});

it("uses operation provenance to distinguish a todo mutation from a replacement with identical labels", () => {
	using dir = TempDir.createSync("omp-approval-policy-");
	const manager = SessionManager.inMemory(dir.path());
	const ctx = context(manager, dir.join("profile"));
	const phases = checklist("Check");
	todo(manager, "init", phases);
	add(ctx, "phase", "Native phase");
	todo(manager, "init", phases);
	expect(approvalPolicy(ctx).rules).toEqual([]);

	add(ctx, "phase", "Programmatic phase");
	add(ctx, "task", "Programmatic task");
	manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: checklist("Verify"), op: "done" });
	expect(approvalPolicy(ctx).rules.map(rule => rule.scope)).toEqual(["phase"]);
	manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: checklist("Verify"), op: "init" });
	expect(approvalPolicy(ctx).rules).toEqual([]);

	add(ctx, "task", "Current task");
	manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: checklist("Verify") });
	expect(approvalPolicy(ctx).rules).toEqual([]);
});

it("rejects blank or oversized instructions without changing the settings revision", () => {
	using dir = TempDir.createSync("omp-approval-policy-");
	const ctx = context(SessionManager.inMemory(dir.path()), dir.join("profile"));
	const initial = approvalPolicy(ctx);
	for (const text of ["  \n ", "é".repeat(2049)]) {
		expect(() => approvalPolicy(ctx, initial.revision, { op: "add", scope: "global", text })).toThrow(
			ApprovalPolicyError,
		);
	}
	expect(approvalPolicy(ctx)).toEqual(initial);
});
