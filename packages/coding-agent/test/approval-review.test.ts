import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import type { Context, ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { approvalPolicy, type ReviewEdit } from "../src/modes/approval-policy";
import { type ReviewInput, reviewAction } from "../src/modes/approval-review";
import type { InteractiveModeContext } from "../src/modes/types";
import { SessionManager } from "../src/session/session-manager";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const PROVIDER = "approval-review-fixture";
const MODEL = `${PROVIDER}/reviewer`;
const KEY = "fixture-review-credential";
const normalResponse = {
	action: "Build the workspace",
	purpose: "Check the requested source changes.",
	risk: "The requested local build writes only its build marker in the workspace.",
	recommendation: "allow",
	answer: "",
	suggestion: "",
};

async function fixture(root: TempDir) {
	const workspace = root.join("workspace");
	await fs.mkdir(workspace);
	const sessionManager = SessionManager.inMemory(workspace);
	const settings = await Settings.loadIsolated({ cwd: workspace, agentDir: root.join("profile"), inMemory: true });
	const auth = createInMemoryAuthStorage();
	const registry = new ModelRegistry(auth, undefined, { ignoreLocalModelConfig: true });
	const requests: Array<{ prompt: Context; apiKey: unknown }> = [];
	let reply: () => string | ToolCall | undefined = () => JSON.stringify(normalResponse);
	registry.registerProvider(PROVIDER, {
		api: "approval-review-fixture-completion",
		apiKey: KEY,
		baseUrl: "https://example.invalid/v1",
		models: [
			{
				id: "reviewer",
				name: "Fixture reviewer",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4_096,
			},
		],
		streamSimple(model, prompt, options) {
			requests.push({ prompt, apiKey: options?.apiKey });
			const stream = new AssistantMessageEventStream();
			const value = reply();
			if (value === undefined) return stream;
			const message = createAssistantMessage(typeof value === "string" ? value : "");
			message.api = model.api;
			message.provider = model.provider;
			message.model = model.id;
			if (typeof value !== "string") {
				message.stopReason = "toolUse";
				message.content = [value];
				stream.push({ type: "start", partial: message });
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: value, partial: message });
			}
			stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
			return stream;
		},
	});
	const ctx = {
		sessionManager,
		session: { settings, modelRegistry: registry, sessionId: sessionManager.getSessionId() },
	} as unknown as InteractiveModeContext;
	return {
		ctx,
		requests,
		setReply(next: typeof reply) {
			reply = next;
		},
		save(edit: ReviewEdit) {
			return approvalPolicy(ctx, approvalPolicy(ctx).revision, edit);
		},
		review(command: string, overrides: Partial<ReviewInput> = {}) {
			return reviewAction(ctx, {
				source: "Arbalest",
				model: MODEL,
				toolCallId: "pending-call",
				command,
				context: "User: Build the workspace. Do not publish.",
				...overrides,
			});
		},
		[Symbol.dispose]() {
			registry.unregisterProvider(PROVIDER);
			auth.close();
		},
	};
}

it("inspects selected package lifecycle scripts and their local script without executing them", async () => {
	await using root = await TempDir.create("approval-review-evidence-");
	using fx = await fixture(root);
	fx.save({ op: "configure", model: MODEL, investigate: true });
	await fs.writeFile(
		root.join("workspace", "package.json"),
		JSON.stringify({
			scripts: { prebuild: "echo prep", build: "sh build.sh", postbuild: "echo finished", release: "npm publish" },
			privateMetadata: "unrelated manifest field",
		}),
	);
	await fs.writeFile(root.join("workspace", "build.sh"), "printf finished > build-marker\n");

	const { snapshot } = await fx.review("npm run build", { model: "" });
	const sent = JSON.stringify(fx.requests[0]?.prompt.messages);
	expect(sent).toContain("echo prep");
	expect(sent).toContain("echo finished");
	expect(sent).toContain("printf finished > build-marker");
	expect(sent).not.toContain("npm publish");
	expect(sent).not.toContain("unrelated manifest field");
	expect(fx.requests[0]?.apiKey).toBe(KEY);
	expect(snapshot.inspected.join("\n")).toContain("Inspected build.sh");
	expect(snapshot.recommendation).toBe("allow");
	await expect(fs.stat(root.join("workspace", "build-marker"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("lets the reviewer follow a script to a helper and inspect selected lines without running it", async () => {
	await using root = await TempDir.create("review-read-");
	using fx = await fixture(root);
	fx.save({ op: "configure", model: "", investigate: true });
	await fs.writeFile(root.join("workspace", "build.sh"), "sh tools.sh\n");
	await fs.writeFile(root.join("workspace", "tools.sh"), "# unrelated\nprintf ready > marker\n");
	fx.setReply(() =>
		fx.requests.length === 1
			? {
					type: "toolCall",
					id: "helper",
					name: "read_file",
					arguments: { path: "tools.sh", start_line: 2, end_line: 2 },
				}
			: JSON.stringify(normalResponse),
	);
	const { snapshot } = await fx.review("sh build.sh", { source: "Antigravity" });
	expect(fx.requests[0].prompt.tools?.map(tool => tool.name)).toEqual(["read_file"]);
	const result = fx.requests[1].prompt.messages.at(-1);
	expect(result).toMatchObject({ role: "toolResult", toolCallId: "helper", isError: false });
	expect(JSON.stringify(result)).toContain("printf ready > marker");
	expect(JSON.stringify(result)).not.toContain("unrelated");
	expect(snapshot.inspected).toContain("Inspected tools.sh lines 2–2 of 3");
	expect(snapshot.recommendation).toBe("allow");
	await expect(fs.stat(root.join("workspace", "marker"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps refused reads and invented tools from authorizing a command", async () => {
	await using root = await TempDir.create("review-refusal-");
	using fx = await fixture(root);
	fx.save({ op: "configure", model: "", investigate: true });
	await fs.writeFile(root.join("outside.sh"), "outside-sentinel");
	await fs.writeFile(root.join("workspace", "local.sh"), "PASSWORD=protected-sentinel");
	for (const path of ["../outside.sh", "local.sh", ".env", "missing.sh"]) {
		const first = fx.requests.length + 1;
		fx.setReply(() =>
			fx.requests.length === first
				? { type: "toolCall", id: "file", name: "read_file", arguments: { path } }
				: JSON.stringify(normalResponse),
		);
		const { snapshot } = await fx.review("make");
		expect(snapshot.recommendation).toBe("ask");
		expect(fx.requests[first].prompt.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
		expect(JSON.stringify(fx.requests[first].prompt.messages)).not.toContain("sentinel");
	}
	fx.setReply(() => ({ type: "toolCall", id: "shell", name: "bash", arguments: { command: "echo test" } }));
	expect((await fx.review("make")).snapshot.risk).toContain("unsupported tool");
	fx.save({ op: "configure", model: "", investigate: false });
	expect((await fx.review("make")).snapshot.recommendation).toBe("ask");
	expect(fx.requests.at(-1)?.prompt.tools).toBeUndefined();
});

it("distinguishes a reviewer timeout from cancellation and starts a fresh advisory assessment", async () => {
	await using root = await TempDir.create("review-timeout-");
	using fx = await fixture(root);
	fx.save({ op: "configure", model: "", investigate: false });
	fx.setReply(() => undefined);
	const session = await fx.review("make", { timeoutMs: 200 });
	expect(session.snapshot.timedOut).toBe(true);
	expect(session.snapshot.recommendation).toBe("ask");
	expect(session.snapshot.risk).toContain("waiting for the reviewer");
	fx.setReply(() => JSON.stringify(normalResponse));
	const next = await session.discuss("", new AbortController().signal);
	expect(next.timedOut).toBeUndefined();
	expect(next.recommendation).toBe("allow");
	expect(next.turns).toEqual([]);
	const cancelled = await fx.review("make", { signal: AbortSignal.abort() });
	expect(cancelled.snapshot.timedOut).toBeUndefined();
	expect(cancelled.snapshot.risk).toContain("cancelled");
});

it("refuses script evidence through a link out of the workspace and cannot allow from that evidence", async () => {
	await using root = await TempDir.create("approval-review-confine-");
	using fx = await fixture(root);
	fx.save({ op: "configure", model: "", investigate: true });
	await fs.mkdir(root.join("outside"));
	await fs.writeFile(root.join("outside", "build.sh"), "outside workspace data\n");
	await fs.symlink(root.join("outside"), root.join("workspace", "linked"), "junction");

	const { snapshot } = await fx.review("sh linked/build.sh");
	expect(JSON.stringify(fx.requests[0]?.prompt.messages)).not.toContain("outside workspace data");
	expect(snapshot.inspected).toEqual([expect.stringContaining("Could not inspect linked")]);
	expect(snapshot.risk).toContain("workspace");
	expect(snapshot.recommendation).toBe("ask");
});

it("does not inspect scripts when investigation is off and masks credentials in both directions", async () => {
	await using root = await TempDir.create("approval-review-mask-");
	using fx = await fixture(root);
	fx.save({ op: "configure", model: "", investigate: false });
	await fs.writeFile(root.join("workspace", "build.sh"), "inspection-disabled-sentinel\n");
	fx.setReply(() =>
		JSON.stringify({ ...normalResponse, risk: `Unexpected reply includes ${KEY}.`, recommendation: "ask" }),
	);

	const { snapshot } = await fx.review("sh build.sh", {
		context: 'User requests a build. Prior tool output: {"password":"fixture context credential"}',
	});
	const sent = JSON.stringify(fx.requests[0]?.prompt.messages);
	expect(sent).not.toContain("fixture context credential");
	expect(sent).not.toContain("inspection-disabled-sentinel");
	expect(snapshot.inspected).toEqual([]);
	expect(snapshot.risk).not.toContain(KEY);
	expect(snapshot.risk).toContain("[redacted]");
});

it("does not call a model for incomplete or masked actions or a recursive reviewer override", async () => {
	await using root = await TempDir.create("approval-review-closed-");
	using fx = await fixture(root);
	const incomplete = await fx.review("Build the workspace", { actionComplete: false });
	const redacted = await fx.review("PASSWORD=fixture-command-credential npm run build");
	fx.save({ op: "configure", model: "agy/recursive", investigate: false });
	const blocked = await fx.review("npm run build");

	expect(incomplete.snapshot.risk).toContain("No complete action");
	expect(redacted.snapshot.command).not.toContain("fixture-command-credential");
	expect(blocked.snapshot.risk).toContain("cannot review approvals");
	expect([incomplete, redacted, blocked].map(result => result.snapshot.recommendation)).toEqual(["ask", "ask", "ask"]);
	expect(fx.requests).toEqual([]);
});

it("discards an in-flight allow after a rule changes and reassesses using only current instructions", async () => {
	await using root = await TempDir.create("approval-review-revision-");
	using fx = await fixture(root);
	fx.save({ op: "configure", model: "", investigate: false });
	const ruleText = "Allow a local build of this workspace.";
	const saved = fx.save({ op: "add", scope: "chat", text: ruleText });
	fx.setReply(() => {
		fx.save({ op: "delete", id: saved.rules[0].id });
		return JSON.stringify(normalResponse);
	});

	const session = await fx.review("npm run build");
	expect(JSON.stringify(fx.requests[0]?.prompt.messages)).toContain(ruleText);
	expect(session.snapshot.recommendation).toBe("ask");
	expect(session.snapshot.risk).toContain("standing instructions changed");
	expect(session.snapshot.instructions).toEqual([]);

	fx.setReply(() =>
		JSON.stringify({
			...normalResponse,
			recommendation: "deny",
			risk: "The current assignment prohibits this build.",
		}),
	);
	const reassessment = await session.discuss("", new AbortController().signal);
	expect(JSON.stringify(fx.requests[1]?.prompt.messages)).not.toContain(ruleText);
	expect(session.snapshot).toBe(reassessment);
	expect(reassessment.recommendation).toBe("deny");
});

it("keeps a malformed discussion reply advisory and never saves a suggested rule", async () => {
	await using root = await TempDir.create("approval-review-discussion-");
	using fx = await fixture(root);
	fx.save({ op: "configure", model: "", investigate: false });
	const session = await fx.review("npm run build");
	const suggestion = "Allow local builds in this workspace only when they do not publish artifacts.";
	fx.setReply(() =>
		JSON.stringify({ ...normalResponse, answer: "Here is narrow wording for that instruction.", suggestion }),
	);
	const signal = new AbortController().signal;
	const discussion = await session.discuss("Draft a standing instruction for local builds.", signal);
	expect(discussion.suggestion).toBe(suggestion);
	expect(approvalPolicy(fx.ctx).rules).toEqual([]);

	fx.setReply(() => `preface ${JSON.stringify(normalResponse)}`);
	const failed = await session.discuss("Will the build publish?", signal);
	expect(failed.recommendation).toBe("ask");
	expect(failed.suggestion).toBe("");
	expect(failed.turns.at(-1)).toEqual({
		question: "Will the build publish?",
		answer: expect.stringContaining("valid assessment"),
	});
});
