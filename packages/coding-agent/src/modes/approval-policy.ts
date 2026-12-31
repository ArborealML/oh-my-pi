import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, normalizePathForComparison } from "@oh-my-pi/pi-utils";
import { initializeSqliteSchema, openSqliteDatabaseSync } from "@oh-my-pi/pi-utils/sqlite";
import type { SessionEntry } from "../session/session-entries";
import type { TodoPhase } from "../tools/details/todo";
import { committedTodoPhases, isTodoMutation, isTodoPhase, USER_TODO_EDIT_CUSTOM_TYPE } from "../tools/todo";
import type { InteractiveModeContext } from "./types";

const MAX_INSTRUCTION_BYTES = 4096;
const DEFAULT_INVESTIGATE = 1;
const REVIEW_SCOPES = ["task", "phase", "chat", "workspace", "global"] as const;
export type ReviewScope = (typeof REVIEW_SCOPES)[number];

export interface ReviewRule {
	id: string;
	scope: ReviewScope;
	text: string;
	enabled: boolean;
}

export type ReviewEdit =
	| { op: "add"; scope: ReviewScope; text: string }
	| { op: "update"; id: string; text: string; enabled: boolean }
	| { op: "delete"; id: string }
	| { op: "configure"; model: string; investigate: boolean };

export interface ReviewSettings {
	revision: string;
	model: string;
	investigate: boolean;
	rules: ReviewRule[];
	scopes: ReviewScope[];
}

/** A safe policy validation or revision conflict message for the approval UI. */
export class ApprovalPolicyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ApprovalPolicyError";
	}
}

type ScopeOwners = Record<"task" | "phase", string | null> & Record<"chat" | "workspace" | "global", string>;
type ConfigRow = { revision: string; model: string; investigate: number };
type RuleRow = Omit<ReviewRule, "enabled"> & { enabled: number };

function openPolicy(agentDir: string): Database {
	const dir = path.join(agentDir, "approvals");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, "review.sqlite");
	try {
		fs.closeSync(fs.openSync(file, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	return openSqliteDatabaseSync(file, db => {
		initializeSqliteSchema(db, () => {
			db.run(`CREATE TABLE IF NOT EXISTS review_config (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				revision TEXT NOT NULL,
				model TEXT NOT NULL,
				investigate INTEGER NOT NULL
			)`);
			db.run(`CREATE TABLE IF NOT EXISTS review_rules (
				id TEXT PRIMARY KEY,
				scope TEXT NOT NULL,
				owner TEXT NOT NULL,
				text TEXT NOT NULL,
				enabled INTEGER NOT NULL
			)`);
			db.run("CREATE INDEX IF NOT EXISTS review_rules_owner ON review_rules(scope, owner)");
		});
		return db;
	});
}

function todoCommit(entry: SessionEntry): { phases: TodoPhase[]; replaces: boolean } | undefined {
	if (entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE) {
		if (!isRecord(entry.data)) return;
		const { phases, op } = entry.data;
		if (!Array.isArray(phases) || !phases.every(isTodoPhase)) return;
		// A full-list edit or a legacy journal entry does not establish continuity.
		return { phases, replaces: !isTodoMutation(op) || op === "init" };
	}
	if (entry.type !== "message") return;
	const { message } = entry;
	if (message.role !== "toolResult" || message.toolName !== "todo" || isSyntheticToolResultMessage(message)) return;
	if (!isRecord(message.details) || message.details.uncommitted !== undefined) return;
	const phases = committedTodoPhases(message);
	const { op } = message.details;
	if (phases) return { phases, replaces: !isTodoMutation(op) || op === "init" };
}

function activeTodo(phases: readonly TodoPhase[]): { phase: string; task: string } | undefined {
	let active: { phase: string; task: string } | undefined;
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.status !== "in_progress") continue;
			if (active) return;
			if (
				phases.some(other => other !== phase && other.name === phase.name) ||
				phase.tasks.some(other => other !== task && other.content === task.content)
			) {
				return;
			}
			active = { phase: phase.name, task: task.content };
		}
	}
	return active;
}

/** Bind rules to the start of an uninterrupted episode, not the reusable todo labels. */
function todoOwners(branch: readonly SessionEntry[], chat: string): Pick<ScopeOwners, "task" | "phase"> {
	let current: { phase: string; task: string } | undefined;
	let taskStart: string | null = null;
	let phaseStart: string | null = null;
	let sameTask = true;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		const commit = todoCommit(entry);
		if (!commit) continue;
		const active = activeTodo(commit.phases);
		if (!active || (current && active.phase !== current.phase)) break;
		current ??= active;
		phaseStart = entry.id;
		if (sameTask && active.task === current.task) taskStart = entry.id;
		else sameTask = false;
		if (commit.replaces) break;
	}
	return {
		task: taskStart === null ? null : JSON.stringify([chat, taskStart]),
		phase: phaseStart === null ? null : JSON.stringify([chat, phaseStart]),
	};
}

function policyRevision(config: ConfigRow | null, owners: ScopeOwners): string {
	// Include the selected chat and todo lifetime so a stale dialog cannot save
	// an instruction to a new scope just because the stored rules did not change.
	return Bun.CryptoHasher.hash("sha256", JSON.stringify([config?.revision, owners]), "hex");
}

function readSettings(db: Database, owners: ScopeOwners, config: ConfigRow | null): ReviewSettings {
	const rules = db
		.query<RuleRow, [string | null, string | null, string, string]>(
			`WITH active(scope, owner) AS (VALUES ('task', ?), ('phase', ?), ('chat', ?), ('workspace', ?), ('global', ''))
			SELECT r.id, r.scope, r.text, r.enabled
			FROM active JOIN review_rules r USING (scope, owner)
			ORDER BY r.rowid`,
		)
		.all(owners.task, owners.phase, owners.chat, owners.workspace);
	return {
		revision: policyRevision(config, owners),
		model: config?.model ?? "",
		investigate: (config?.investigate ?? DEFAULT_INVESTIGATE) === 1,
		rules: rules.map(rule => ({ ...rule, enabled: rule.enabled === 1 })),
		scopes: REVIEW_SCOPES.filter(scope => owners[scope] !== null),
	};
}

function instructionText(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) throw new ApprovalPolicyError("Enter an approval instruction.");
	if (Buffer.byteLength(trimmed, "utf8") > MAX_INSTRUCTION_BYTES) {
		throw new ApprovalPolicyError("Keep the approval instruction to 4 KiB or less.");
	}
	return trimmed;
}

function applyEdit(db: Database, owners: ScopeOwners, config: ConfigRow | null, edit: ReviewEdit): ConfigRow {
	let model = config?.model ?? "";
	let investigate = config?.investigate ?? DEFAULT_INVESTIGATE;
	switch (edit.op) {
		case "add": {
			const owner = owners[edit.scope];
			if (owner == null) throw new ApprovalPolicyError("This approval scope is not active.");
			db.query("INSERT INTO review_rules (id, scope, owner, text, enabled) VALUES (?, ?, ?, ?, 1)").run(
				crypto.randomUUID(),
				edit.scope,
				owner,
				instructionText(edit.text),
			);
			break;
		}
		case "update":
		case "delete": {
			const target = db
				.query<{ scope: ReviewScope; owner: string }, [string]>(
					"SELECT scope, owner FROM review_rules WHERE id = ?",
				)
				.get(edit.id);
			if (!target || owners[target.scope] !== target.owner) {
				throw new ApprovalPolicyError("This approval instruction is no longer active.");
			}
			if (edit.op === "update") {
				db.query("UPDATE review_rules SET text = ?, enabled = ? WHERE id = ?").run(
					instructionText(edit.text),
					edit.enabled ? 1 : 0,
					edit.id,
				);
			} else {
				db.query("DELETE FROM review_rules WHERE id = ?").run(edit.id);
			}
			break;
		}
		case "configure":
			model = edit.model.trim();
			investigate = edit.investigate ? 1 : 0;
			break;
	}
	const revision = crypto.randomUUID();
	db.query(`
		INSERT INTO review_config (id, revision, model, investigate) VALUES (1, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, model = excluded.model, investigate = excluded.investigate
	`).run(revision, model, investigate);
	return { revision, model, investigate };
}

/** Read or explicitly edit approval settings in the current session's private profile. */
export function approvalPolicy(ctx: InteractiveModeContext, revision?: string, edit?: ReviewEdit): ReviewSettings {
	const manager = ctx.sessionManager;
	const chat = manager.getSessionId();
	const owners: ScopeOwners = {
		...todoOwners(manager.getBranchView(), chat),
		chat,
		workspace: normalizePathForComparison(manager.getCwd()),
		global: "",
	};
	using db = openPolicy(ctx.session.settings.getAgentDir());
	const transaction = db.transaction(() => {
		let config = db.query<ConfigRow, []>("SELECT revision, model, investigate FROM review_config WHERE id = 1").get();
		if (edit) {
			if (revision !== policyRevision(config, owners)) {
				throw new ApprovalPolicyError("Approval settings changed. Refresh them and try again.");
			}
			config = applyEdit(db, owners, config, edit);
		}
		return readSettings(db, owners, config);
	});
	return edit ? transaction.immediate() : transaction();
}
