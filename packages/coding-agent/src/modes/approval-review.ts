import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type AssistantMessage, completeSimple, type Context, type Tool } from "@oh-my-pi/pi-ai";
import { isRecord, sanitizeText, untilAborted } from "@oh-my-pi/pi-utils";
import { readSnapshot } from "../commit/selective/journal";
import { cfgOffline } from "../config/auxiliary-model-policy";
import approvalDiscussionPrompt from "../prompts/system/approval-review-discussion.md" with { type: "text" };
import approvalSystemPrompt from "../prompts/system/approval-review-system.md" with { type: "text" };
import { detectPastedSecrets } from "../secrets/detect";
import { parseThinkingLevel, shouldDisableReasoning, toReasoningEffort } from "../thinking/levels";
import { confineToWorkspace } from "../tools/path-utils";
import { extractFlatShellCommandSegments, extractLeadingCdTarget, lexShellCommand } from "../tools/shell-tokenize";
import { approvalPolicy, type ReviewScope, type ReviewSettings } from "./approval-policy";
import { outputMask } from "./companion-controls";
import type { InteractiveModeContext } from "./types";

export interface ReviewInput {
	source: "Antigravity" | "Arbalest";
	model: string;
	effort?: string;
	toolCallId: string;
	approvalId?: string;
	command: string;
	context: string;
	/** False when the provider only has an incomplete or redacted description. */
	actionComplete?: boolean;
	/** The pending action's working directory, when different from the live session. */
	cwd?: string;
	blockedProviders?: readonly string[];
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface ReviewTurn {
	question: string;
	answer: string;
}

export interface ApprovalReview {
	action: string;
	purpose: string;
	risk: string;
	command: string;
	source: string;
	reviewer: string;
	recommendation: "allow" | "deny" | "ask";
	timedOut?: boolean;
	inspected: string[];
	instructions: string[];
	suggestion: string;
	turns: ReviewTurn[];
	busy: boolean;
	scopes: ReviewScope[];
	revision: string;
}

export interface ReviewSession {
	snapshot: ApprovalReview;
	/** An empty question reassesses using the current saved rules. Neither operation approves a tool. */
	discuss(question: string, signal: AbortSignal): Promise<ApprovalReview>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_ACTION_CHARS = 32_000;
const MAX_CONTEXT_CHARS = 64_000;
const MAX_QUESTION_CHARS = 2_000;
const MAX_TURNS = 12;
const MAX_FILES = 6;
const MAX_MANIFEST_BYTES = 64_000;
const MAX_SCRIPT_BYTES = 64_000;
const MAX_EVIDENCE_CHARS = 64_000;
const REVIEW_READ: Tool = {
	name: "read_file",
	description:
		"Inspect a relevant workspace script, source file or build definition without running it. Paths are relative to the workspace root. Specify inclusive line numbers for large files.",
	parameters: type({
		path: type("string > 0"),
		"start_line?": type("number.integer >= 1"),
		"end_line?": type("number.integer >= 1"),
	}),
};
const REDACTED_TEXT = /\[(?:redacted(?:_[a-z_]+)?|masked)\]|\$\$SEC(?:\d+|_[a-z0-9_]+)\$\$/i;
const CREDENTIAL_ASSIGNMENT =
	/(\b(?:[a-z0-9_-]*(?:api[_-]?key|token|secret|password)|authorization)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*'|[^\s"',;&]+)/gi;
const AUTH_HEADER = /(\b(?:bearer|basic)\s+)[a-z0-9._~+/=-]{12,}/gi;

function maskText(ctx: InteractiveModeContext, raw: string): string {
	const text = outputMask(ctx.session.obfuscator, sanitizeText(raw.replaceAll("\r\n", "\n")))
		.replace(AUTH_HEADER, "$1[redacted]")
		.replace(CREDENTIAL_ASSIGNMENT, (full, label: string) => {
			const value = full.slice(label.length);
			// A variable reference is not a literal credential value.
			return /^["']?\$/.test(value) ? full : `${label}[redacted]`;
		});
	const spans = detectPastedSecrets(text);
	if (!spans.length) return text;
	let masked = "";
	let end = 0;
	for (const span of spans) {
		masked += `${text.slice(end, span.start)}[redacted]`;
		end = span.end;
	}
	return masked + text.slice(end);
}

interface Evidence {
	label: string;
	text?: string;
}

class InspectionRefusal extends Error {}

type ScriptTarget = { file: string; script?: string; problem?: string };

const PACKAGE_RUNNERS = /^(?:npm|pnpm|yarn|bun)$/;
const SCRIPT_INTERPRETERS = /^(?:sh|bash|zsh|node|bun|tsx|python|python3)$/;
const SCRIPT_LOCATION_FLAGS = /^(?:--(?:prefix|cwd|dir|filter|workspace|workspaces|recursive)(?:=|$)|-[CFwr](?:.|$))/;
const SCRIPT_NAME = /^[a-z0-9][a-z0-9_.:-]*$/i;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|[cm]?[jt]sx?|py|ps1|cmd|bat|rb|pl|lua|fish)$/i;
const BUILD_SOURCE =
	/^(?:Makefile|GNUmakefile|Justfile|Dockerfile|CMakeLists\.txt|Cargo\.toml|pyproject\.toml|package\.json|.+\.(?:cmake|mk|gradle|rs|go|c|cc|cpp|cxx|h|hpp|java|kt|cs|zig|swift|bzl))$/i;

function commandArgv(command: string): string[] | undefined {
	if (!command.startsWith("[")) return;
	try {
		const args: unknown = JSON.parse(command);
		if (Array.isArray(args) && args.length && args.every(arg => typeof arg === "string")) return args;
	} catch {
		// Not a literal argv payload. The shell scanner may still recognize it.
	}
}

function scriptTarget(words: readonly string[]): ScriptTarget | undefined {
	let first = 0;
	while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[first] ?? "")) first++;
	const runner = words[first];
	const subcommand = words[first + 1];
	if (!runner) return;
	if (PACKAGE_RUNNERS.test(runner)) {
		const end = words.indexOf("--", first + 1);
		const options = words.slice(first + 1, end < 0 ? undefined : end);
		if (options.some(word => SCRIPT_LOCATION_FLAGS.test(word))) {
			return { file: "package.json", problem: "package runner selects a different directory or package" };
		}
		if (subcommand === "run" || subcommand === "run-script") {
			const name = words[first + 2];
			if (runner === "bun" && name?.includes("/") && SCRIPT_FILE.test(name)) return { file: name };
			return name && SCRIPT_NAME.test(name)
				? { file: "package.json", script: name }
				: { file: "package.json", problem: "package script name is not literal" };
		}
		// `bun test` is built in; npm's single-word lifecycle shortcuts invoke package scripts.
		if (runner === "npm" && subcommand && /^(?:start|stop|restart|test)$/.test(subcommand)) {
			return { file: "package.json", script: subcommand };
		}
		if (
			(runner === "pnpm" || runner === "yarn") &&
			subcommand &&
			/^(?:build|check|lint|test|typecheck)$/.test(subcommand)
		) {
			return { file: "package.json", script: subcommand };
		}
	}
	if (runner.startsWith("./") && SCRIPT_FILE.test(runner)) return { file: runner };
	if (SCRIPT_INTERPRETERS.test(runner) && subcommand && !subcommand.startsWith("-") && SCRIPT_FILE.test(subcommand)) {
		return { file: subcommand };
	}
}

function inside(root: string, file: string): boolean {
	const relative = path.relative(root, file);
	return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

/** Only literal script paths; exclude hidden, dependency, and credential directories. */
function isEvidencePath(relative: string): boolean {
	return relative
		.split(path.sep)
		.every(
			part =>
				/^[a-z0-9_][a-z0-9_. -]*$/i.test(part) &&
				!/^(?:node_modules|vendor|secrets?|credentials?|private)(?:\.|$)/i.test(part),
		);
}

async function readEvidence(root: string, file: string, maxBytes: number): Promise<string> {
	const relative = path.relative(root, file);
	if (!inside(root, file) || !isEvidencePath(relative)) {
		throw new InspectionRefusal("path is outside the permitted workspace script locations");
	}
	if (!(await confineToWorkspace(relative, root)))
		throw new InspectionRefusal("path does not stay inside the workspace");
	const canonical = await fs.realpath(file);
	if (!inside(root, canonical) || !isEvidencePath(path.relative(root, canonical))) {
		throw new InspectionRefusal("resolved path is outside the permitted workspace script locations");
	}
	// Do not let a script name serve as an alias for another file in the workspace.
	if (canonical !== file) throw new InspectionRefusal("script path resolves through a symbolic link");
	const stat = await fs.lstat(canonical);
	if (!stat.isFile() || stat.nlink !== 1) throw new InspectionRefusal("not a regular, unshared file");
	if (stat.size > maxBytes) throw new InspectionRefusal("file exceeds the review limit");
	const snapshot = await readSnapshot(canonical);
	if (!snapshot?.inode || snapshot.text === null) throw new InspectionRefusal("file is not readable UTF-8 text");
	const after = await fs.lstat(canonical);
	if (
		stat.dev !== snapshot.inode.dev ||
		stat.ino !== snapshot.inode.ino ||
		after.dev !== stat.dev ||
		after.ino !== stat.ino ||
		after.nlink !== 1 ||
		after.size !== stat.size ||
		after.mtimeMs !== stat.mtimeMs ||
		after.ctimeMs !== stat.ctimeMs ||
		Buffer.byteLength(snapshot.text) > maxBytes ||
		(await fs.realpath(file)) !== canonical
	) {
		throw new InspectionRefusal("file changed during inspection");
	}
	return snapshot.text;
}

/** A reviewer has no agent tools. Read only workspace code through the same checks as automatic inspection. */
async function readForReview(
	workspace: string,
	args: Record<string, unknown>,
	mask: (text: string) => string,
	remaining: number,
): Promise<Evidence> {
	const { path: name, start_line: first = 1, end_line: last } = args;
	if (
		typeof name !== "string" ||
		!name.trim() ||
		name.length > 1024 ||
		name.split(/[/\\]/).includes("..") ||
		typeof first !== "number" ||
		!Number.isSafeInteger(first) ||
		first < 1 ||
		(last !== undefined && (typeof last !== "number" || !Number.isSafeInteger(last) || last < first))
	) {
		return { label: "Could not inspect the requested path or line range." };
	}
	const root = await fs.realpath(workspace);
	const file = path.resolve(workspace, name);
	const relative = path.relative(inside(workspace, file) ? workspace : root, file);
	if (!isEvidencePath(relative) || !inside(root, path.resolve(root, relative)) || mask(relative) !== relative) {
		return { label: "Could not inspect a path outside the permitted workspace locations." };
	}
	try {
		const base = path.basename(relative);
		const extensionless = !path.extname(base) && !BUILD_SOURCE.test(base);
		if (!extensionless && !SCRIPT_FILE.test(base) && !BUILD_SOURCE.test(base)) {
			throw new InspectionRefusal("only scripts, source files and build definitions are available");
		}
		const ranged = first !== 1 || last !== undefined;
		const source = (
			await readEvidence(root, path.join(root, relative), ranged ? 1024 * 1024 : MAX_SCRIPT_BYTES)
		).replaceAll("\r\n", "\n");
		if (extensionless && !source.startsWith("#!")) throw new InspectionRefusal("not a script");
		if (REDACTED_TEXT.test(source) || mask(source) !== source)
			throw new InspectionRefusal("file contains protected text");
		let text = source;
		let label = `Inspected ${relative}`;
		if (ranged) {
			const lines = source.split("\n");
			if (first > lines.length) throw new InspectionRefusal("start line is past the end of the file");
			const end = Math.min(last ?? lines.length, lines.length);
			text = lines.slice(first - 1, end).join("\n");
			label += ` lines ${first}–${end} of ${lines.length}`;
		}
		if (text.length > remaining) throw new InspectionRefusal("requested text exceeds the remaining review limit");
		return { label, text };
	} catch (error) {
		const reason = error instanceof InspectionRefusal ? error.message : "file could not be opened";
		return { label: `Could not inspect ${relative}: ${reason}.` };
	}
}

async function inspectScripts(
	workspace: string,
	workingDir: string,
	command: string,
	mask: (text: string) => string,
	signal: AbortSignal,
): Promise<Evidence[]> {
	const evidence: Evidence[] = [];
	const seen = new Set<string>();
	let totalChars = 0;
	let root: string | undefined;
	let limitReported = false;

	async function inspect(text: string, directory: string, ancestors: ReadonlySet<string>): Promise<void> {
		signal.throwIfAborted();
		const argv = commandArgv(text);
		const prefix = argv ? undefined : extractLeadingCdTarget(text.trimStart());
		// Only `&&` guarantees that the new working directory is in effect.
		if (
			prefix?.separator === "&&" &&
			!prefix.path.startsWith("~") &&
			!prefix.path.split(/[/\\]/).includes("..") &&
			extractFlatShellCommandSegments(prefix.rest).length === 1
		) {
			await inspect(prefix.rest, path.resolve(directory, prefix.path), ancestors);
			return;
		}
		const segments = argv
			? [argv]
			: extractFlatShellCommandSegments(text).map(segment =>
					lexShellCommand(segment.text).flatMap(token => (token.kind === "word" ? [token.value] : [])),
				);
		let directoryChanged = false;
		for (const words of segments) {
			signal.throwIfAborted();
			if (words[0] === "cd" || words[0] === "pushd" || words[0] === "popd") directoryChanged = true;
			const target = scriptTarget(words);
			if (!target) continue;
			const label = mask(`${target.file}${target.script ? `: scripts.${target.script}` : ""}`);
			if (directoryChanged || target.problem || target.file.split(/[/\\]/).includes("..")) {
				const problem = target.problem ?? "command uses a working directory or path that cannot be checked";
				evidence.push({ label: `Could not inspect ${label}: ${problem}.` });
				return;
			}
			const file = path.resolve(directory, target.file);
			const key = `${file}\n${target.script ?? ""}`;
			if (ancestors.has(key)) {
				evidence.push({ label: `Could not follow ${label}: script calls itself.` });
				return;
			}
			if (seen.has(key)) continue;
			if (seen.size === MAX_FILES) {
				if (!limitReported) evidence.push({ label: "Could not inspect more scripts: review limit reached." });
				limitReported = true;
				return;
			}
			seen.add(key);
			let value: string;
			let nested: string[] | undefined;
			let displayPath = label;
			try {
				if (!inside(workspace, directory) || !inside(workspace, file)) {
					throw new InspectionRefusal("action's script is outside this workspace");
				}
				root ??= await fs.realpath(workspace);
				// Keep the original path anchored to the workspace, not to a symlinked action cwd.
				const relative = path.relative(workspace, file);
				displayPath = mask(`${relative}${target.script ? `: scripts.${target.script}` : ""}`);
				const contents = await readEvidence(
					root,
					path.join(root, relative),
					target.script ? MAX_MANIFEST_BYTES : MAX_SCRIPT_BYTES,
				);
				if (target.script) {
					let manifest: unknown;
					try {
						manifest = JSON.parse(contents);
					} catch {
						throw new InspectionRefusal("package manifest is not valid JSON");
					}
					const scripts = isRecord(manifest) ? manifest.scripts : undefined;
					if (
						!isRecord(scripts) ||
						!Object.hasOwn(scripts, target.script) ||
						typeof scripts[target.script] !== "string"
					) {
						throw new InspectionRefusal("script was not found in package.json");
					}
					const names = [`pre${target.script}`, target.script, `post${target.script}`];
					nested = [];
					const entries: [string, string][] = [];
					for (const name of names) {
						const script = Object.hasOwn(scripts, name) ? scripts[name] : undefined;
						if (typeof script !== "string") continue;
						entries.push([name, script]);
						nested.push(script);
					}
					value = JSON.stringify(Object.fromEntries(entries));
				} else {
					value = contents.replaceAll("\r\n", "\n");
				}
				if (value.length > MAX_SCRIPT_BYTES || totalChars + value.length > MAX_EVIDENCE_CHARS) {
					throw new InspectionRefusal("script exceeds the review limit");
				}
				if (REDACTED_TEXT.test(value) || mask(value) !== value || nested?.some(script => mask(script) !== script)) {
					throw new InspectionRefusal("script contains protected text");
				}
			} catch (error) {
				const reason = error instanceof InspectionRefusal ? error.message : "file could not be opened";
				evidence.push({ label: `Could not inspect ${displayPath}: ${reason}.` });
				continue;
			}
			totalChars += value.length;
			evidence.push({ label: `Inspected ${displayPath}`, text: value });
			// Follow literal package commands automatically. Other reads require an explicit tool call.
			if (nested) {
				const chain = new Set(ancestors).add(key);
				for (const script of nested) await inspect(script, directory, chain);
			}
		}
	}

	// A cwd provided through a workspace's own symlink may use its canonical spelling.
	// Do not resolve arbitrary outside working directories just to look for evidence.
	if (!inside(workspace, workingDir)) {
		const realWorkspace = await fs.realpath(workspace).catch(() => undefined);
		if (realWorkspace && inside(realWorkspace, workingDir)) workspace = realWorkspace;
	}
	await inspect(command.trimStart(), workingDir, new Set());
	return evidence;
}

interface Assessment {
	action: string;
	purpose: string;
	risk: string;
	recommendation: ApprovalReview["recommendation"];
	answer: string;
	suggestion: string;
}

function readAssessment(text: string, mask: (text: string) => string, discussing: boolean): Assessment | undefined {
	if (text.length > 12_000) return;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return;
	}
	if (!isRecord(value)) return;
	const { action, purpose, risk, recommendation, answer, suggestion } = value;
	if (
		Object.keys(value).length !== 6 ||
		(recommendation !== "allow" && recommendation !== "deny" && recommendation !== "ask") ||
		typeof action !== "string" ||
		typeof purpose !== "string" ||
		typeof risk !== "string" ||
		typeof answer !== "string" ||
		typeof suggestion !== "string"
	) {
		return;
	}
	const clean = (item: string, limit: number) => mask(item).trim().slice(0, limit);
	const result: Assessment = {
		action: clean(action, 200),
		purpose: clean(purpose, 600),
		risk: clean(risk, 1_200),
		recommendation,
		answer: discussing ? clean(answer, 2_000) : "",
		suggestion: discussing ? clean(suggestion, 800) : "",
	};
	return result.action && result.purpose && result.risk && (!discussing || result.answer) ? result : undefined;
}

export async function reviewAction(ctx: InteractiveModeContext, input: ReviewInput): Promise<ReviewSession> {
	const mask = (text: string) => maskText(ctx, text);
	const command = mask(input.command);
	const workspace = path.resolve(ctx.sessionManager.getCwd());
	const workingDir = path.resolve(workspace, input.cwd ?? workspace);
	const sessionId = ctx.session.sessionId;
	const registry = ctx.session.modelRegistry;
	let generation = 0;
	let history: ReviewTurn[] = [];
	let currentDiscussion: { revision: string; turns: ReviewTurn[] } | undefined;
	const session: ReviewSession = {
		snapshot: await assess(""),
		async discuss(question, signal) {
			const current = ++generation;
			const next = await assess(question.trim(), signal);
			if (current === generation) session.snapshot = next;
			return current === generation ? next : session.snapshot;
		},
	};
	return session;

	async function assess(question: string, discussionSignal?: AbortSignal): Promise<ApprovalReview> {
		const snapshot: ApprovalReview = {
			action: "Pending tool action",
			purpose: "The reviewer could not confirm the action’s purpose.",
			risk: "",
			command,
			source: input.source,
			reviewer: "Unavailable",
			recommendation: "ask",
			inspected: [],
			instructions: [],
			suggestion: "",
			turns: history,
			busy: false,
			scopes: [],
			revision: "",
		};
		const maskedQuestion = mask(question).slice(0, MAX_QUESTION_CHARS);
		const startGeneration = generation;
		const finish = (risk: string, answer = risk) => {
			snapshot.risk = risk;
			if (maskedQuestion) {
				snapshot.turns = [...history.slice(-(MAX_TURNS - 1)), { question: maskedQuestion, answer }];
				if (generation === startGeneration) {
					history = snapshot.turns;
					if (snapshot.revision && currentDiscussion?.revision === snapshot.revision) {
						currentDiscussion.turns.push({ question: maskedQuestion, answer });
						if (currentDiscussion.turns.length > MAX_TURNS) currentDiscussion.turns.shift();
					}
				}
			}
			return snapshot;
		};
		const applySettings = (settings: ReviewSettings) => {
			snapshot.scopes = settings.scopes;
			snapshot.revision = settings.revision;
			const rules = settings.rules
				.filter(rule => rule.enabled)
				.map(rule => ({ scope: rule.scope, text: mask(rule.text) }));
			snapshot.instructions = rules.map(rule => `${rule.scope}: ${rule.text}`);
			return rules;
		};
		const requested = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const duration = Number.isFinite(requested) ? Math.max(0, Math.min(requested, 120_000)) : DEFAULT_TIMEOUT_MS;
		const timeout = AbortSignal.timeout(duration);
		let stage = "preparing the review";
		const signals = [timeout];
		if (input.signal) signals.push(input.signal);
		if (discussionSignal) signals.push(discussionSignal);
		const signal = AbortSignal.any(signals);
		try {
			signal.throwIfAborted();
			const settings = approvalPolicy(ctx);
			const rules = applySettings(settings);
			const priorTurns =
				question && currentDiscussion?.revision === settings.revision ? currentDiscussion.turns : [];
			if (generation === startGeneration && currentDiscussion?.revision !== settings.revision) {
				currentDiscussion = { revision: settings.revision, turns: [] };
			}
			if (path.resolve(ctx.sessionManager.getCwd()) !== workspace || ctx.session.sessionId !== sessionId) {
				return finish("The original workspace or chat changed. The reviewer cannot assess this action here.");
			}
			if (!command.trim() || input.actionComplete === false)
				return finish("No complete action was available to review.");
			if (command !== input.command || REDACTED_TEXT.test(command)) {
				return finish(
					"The action contains protected text or control characters. The reviewer did not send it for review.",
				);
			}
			if (
				command.length > MAX_ACTION_CHARS ||
				input.context.length > MAX_CONTEXT_CHARS ||
				question.length > MAX_QUESTION_CHARS
			) {
				return finish("The action, assignment, or question exceeds the review limit. It was not reviewed in part.");
			}
			if (rules.reduce((size, rule) => size + rule.text.length, 0) > MAX_CONTEXT_CHARS) {
				return finish(
					"The active instructions exceed the review limit. The reviewer did not omit any rules to make a recommendation.",
				);
			}
			const override = settings.model.trim();
			const suffix = override.lastIndexOf(":");
			const overrideEffort = suffix >= 0 ? parseThinkingLevel(override.slice(suffix + 1)) : undefined;
			const spec = (overrideEffort ? override.slice(0, suffix) : override || input.model).trim();
			const slash = spec.indexOf("/");
			const provider = slash > 0 ? spec.slice(0, slash) : "";
			if (provider === "agy" || input.blockedProviders?.includes(provider)) {
				return finish("The configured reviewer provider cannot review approvals. Select another reviewer model.");
			}
			if (cfgOffline.get(ctx.session.settings)) return finish("Reviewer models are disabled in offline mode.");
			const model = provider && registry.find(provider, spec.slice(slash + 1));
			if (!model)
				return finish(
					"No reviewer model is available. Check the approval reviewer setting or assigned model role.",
				);
			if (
				model.provider === "agy" ||
				model.api.endsWith("-agent") ||
				input.blockedProviders?.includes(model.provider)
			) {
				return finish("The configured reviewer provider cannot review approvals. Select another reviewer model.");
			}
			snapshot.reviewer = mask(`${model.provider}/${model.id}`);
			stage = "inspecting workspace scripts";
			const evidence = settings.investigate
				? await untilAborted(signal, () => inspectScripts(workspace, workingDir, command, mask, signal))
				: [];
			snapshot.inspected = evidence.map(item =>
				item.text === undefined
					? item.label
					: `${item.label}: ${item.text.slice(0, 360)}${item.text.length > 360 ? "…" : ""}`,
			);
			stage = "connecting to the reviewer";
			const apiKey = await untilAborted(signal, () => registry.getApiKey(model, sessionId, { signal }));
			if (apiKey === undefined)
				return finish("The reviewer model could not authenticate. No recommendation was made.");
			if (apiKey && evidence.some(item => item.text?.includes(apiKey))) {
				return finish("A workspace file contains protected text.");
			}
			const stale = () => {
				signal.throwIfAborted();
				const current = approvalPolicy(ctx);
				if (
					current.revision === settings.revision &&
					path.resolve(ctx.sessionManager.getCwd()) === workspace &&
					ctx.session.sessionId === sessionId &&
					generation === startGeneration
				)
					return false;
				applySettings(current);
				return true;
			};
			const changed =
				"The workspace, chat, or standing instructions changed during review. Ask the reviewer to reassess.";
			const effort = override ? overrideEffort : parseThinkingLevel(input.effort);
			const prompt = JSON.stringify({
				source: input.source,
				command,
				assignmentAndApprovalDetails: mask(input.context),
				workspace: mask(workspace),
				workingDirectory: mask(workingDir),
				rules,
				investigationEnabled: settings.investigate,
				evidence,
				...(question ? { earlierDiscussion: priorTurns, question: maskedQuestion } : {}),
			});
			const messages: Context["messages"] = [{ role: "user", timestamp: Date.now(), content: prompt }];
			const systemPrompt = question ? [approvalSystemPrompt, approvalDiscussionPrompt] : [approvalSystemPrompt];
			let remaining = MAX_EVIDENCE_CHARS - evidence.reduce((sum, item) => sum + (item.text?.length ?? 0), 0);
			const calls = new Set<string>();
			let response: AssistantMessage;
			while (true) {
				if (stale()) return finish(changed);
				stage = calls.size ? "waiting for the reviewer after file inspection" : "waiting for the reviewer";
				response = await untilAborted(signal, () =>
					completeSimple(
						model,
						{
							systemPrompt,
							messages: messages.slice(),
							...(settings.investigate ? { tools: [REVIEW_READ] } : {}),
						},
						{
							apiKey,
							sessionId,
							signal,
							maxTokens: 1_024,
							reasoning: toReasoningEffort(effort),
							disableReasoning: shouldDisableReasoning(effort),
						},
					),
				);
				if (stale()) return finish(changed);
				if (response.stopReason !== "toolUse") break;
				const reads = response.content.filter(part => part.type === "toolCall");
				if (!settings.investigate || !reads.length || calls.size + reads.length > MAX_FILES) {
					return finish("The requested inspection is disabled or exceeds the review limit.");
				}
				messages.push(response);
				for (const call of reads) {
					if (call.name !== REVIEW_READ.name || !call.id || calls.has(call.id) || !isRecord(call.arguments)) {
						return finish("The reviewer requested an invalid or unsupported tool. No action was run.");
					}
					calls.add(call.id);
					stage = "reading a workspace file";
					const item = await untilAborted(signal, () => readForReview(workspace, call.arguments, mask, remaining));
					if (item.text !== undefined && apiKey && item.text.includes(apiKey)) {
						return finish("The requested file contains protected text.");
					}
					evidence.push(item);
					snapshot.inspected.push(item.label);
					remaining -= item.text?.length ?? 0;
					messages.push({
						role: "toolResult",
						toolName: call.name,
						toolCallId: call.id,
						timestamp: Date.now(),
						content: [{ type: "text", text: JSON.stringify(item) }],
						isError: item.text === undefined,
					});
				}
			}
			if (
				response.stopReason !== "stop" ||
				response.content.some(part => part.type !== "text" && part.type !== "thinking")
			) {
				return finish("The reviewer did not finish a plain-text assessment. No recommendation was made.");
			}
			const answerText = response.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
			const result = readAssessment(
				answerText,
				text => mask(apiKey ? text.replaceAll(apiKey, "[redacted]") : text),
				!!question,
			);
			if (!result) return finish("The reviewer did not return a valid assessment. No recommendation was made.");
			snapshot.action = result.action;
			snapshot.purpose = result.purpose;
			snapshot.suggestion = result.suggestion;
			const refusal = evidence.find(item => item.text === undefined);
			if (refusal && result.recommendation === "allow") return finish(refusal.label, refusal.label);
			snapshot.recommendation = result.recommendation;
			return finish(result.risk, result.answer);
		} catch {
			// Backend error text can contain credentials or request details. Never project it.
			if (timeout.aborted && signal.reason === timeout.reason) {
				snapshot.timedOut = true;
				snapshot.action = "Review timed out";
				snapshot.purpose = "";
				return finish(`Timed out after ${duration / 1000} seconds ${stage}. No recommendation was made.`);
			}
			if (signal.aborted) return finish("The review was cancelled. No recommendation was made.");
			return finish("The reviewer could not complete the assessment. No recommendation was made.");
		}
	}
}
