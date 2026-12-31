import { expect, it } from "bun:test";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../../src/internal-urls";
import type { OwnerAssignment, OwnerBrief, OwnerRequests } from "../../src/session/owner-requests";
import { BUILTIN_TOOLS, resolveBuiltinToolPlan, type Tool, type ToolSession } from "../../src/tools/registry";
import { toolSession } from "../helpers/tcodingagen12";

const brief = {
	title: "Choose how to restore access",
	why: "Only the owner decides whether to interrupt current sessions.",
	findings: "The access log showed that two sessions have not migrated.",
	instructions: "Choose when to rotate the account.",
	blocked: "Closing the old account depends on the choice.",
	criteria: ["Choose now or after the two sessions finish."],
};
const options = {
	choices: ["Rotate now: two people must sign in again.", "Wait: the old account stays open until tomorrow."],
	recommendation: "Rotate now because the old account is still active.",
};

function assignment(item: Partial<OwnerAssignment> & { brief: OwnerBrief }): OwnerAssignment {
	return {
		id: "restore-access",
		version: 1,
		revision: 1,
		project: "access-controls",
		session: "requester-session",
		requester: "requester",
		created: 1,
		updated: 1,
		status: "assigned",
		later: 0,
		waiting: [],
		delivery: "",
		history: [],
		...item,
	};
}

function adapter(request: OwnerRequests["request"]): OwnerRequests {
	return {
		request,
		wait() {
			throw new Error("Request tools must not wait for a person.");
		},
	};
}

async function native(name: keyof typeof BUILTIN_TOOLS, session: ToolSession): Promise<Tool> {
	const tool = await BUILTIN_TOOLS[name](session);
	if (!tool) throw new Error(`Missing native tool ${name}`);
	return tool;
}

function call(tool: Tool, args: Record<string, unknown>, id = "tool-call") {
	const params = validateAgentToolArguments(tool, { type: "toolCall", name: tool.name, id, arguments: args });
	return tool.execute(id, params);
}

it("does not offer owner requests without a live capability or widen a restricted tool set", async () => {
	const requested = ["assign_to_owner", "list_owner_requests", "request_owner_terminal"];
	const session = toolSession({ hasUI: true });
	expect((await resolveBuiltinToolPlan(session, requested)).names).toEqual([]);
	const ownerRequests = adapter(async () => ({ items: [], rules: [] }));
	const restricted = toolSession({ ownerRequests, restrictToolNames: true });
	expect((await resolveBuiltinToolPlan(restricted, ["list_owner_requests"])).names).toEqual(["list_owner_requests"]);
});

it("requires distinct decision options and an exact review revision before dispatch", async () => {
	const session = toolSession({
		ownerRequests: adapter(async () => {
			throw new Error("Invalid requests must not reach the hub.");
		}),
	});
	const decision = await native("request_owner_decision", session);
	const review = await native("request_owner_review", session);
	expect(() => call(decision, { ...brief, ...options, choices: ["Wait", " wait "] })).toThrow(/choices/);
	expect(() => call(review, brief)).toThrow(/revision/);
});

it("returns a durable decision reference without waiting for an answer", async () => {
	const session = toolSession({
		ownerRequests: adapter(async (id, action) => {
			if (action.op !== "create" || !action.brief) throw new Error("Expected a create request");
			expect(id).toBe("decision-call");
			// Kind and choice text are consumed by the hub and its decision form.
			expect(action.brief).toMatchObject({ kind: "decision", choices: options.choices });
			return { items: [], rules: [], detail: assignment({ brief: action.brief }) };
		}),
	});
	const tool = await native("request_owner_decision", session);
	const result = await call(tool, { ...brief, ...options }, "decision-call");
	expect(result.details).toMatchObject({
		action: "create",
		requests: [{ id: "restore-access", status: "assigned", waiting: false }],
	});
});

it("records one private terminal Work task with literal arguments and returns its ID to wait on", async () => {
	const argv = ["/usr/bin/systemctl", "restart", "quoted service; name"];
	const task = "restore-service";
	const session = toolSession({
		ownerRequests: adapter(async (id, action) => {
			if (action.op !== "create" || !action.brief) throw new Error("Expected a create request");
			expect(id).toBe("terminal-call");
			expect(action.brief).toMatchObject({ kind: "work", task, terminal: { argv, elevated: true } });
			expect(action.brief).not.toHaveProperty("argv");
			return { items: [], rules: [], detail: assignment({ brief: action.brief }) };
		}),
	});
	const tool = await native("request_owner_terminal", session);
	const result = await call(tool, { ...brief, task, argv, elevated: true }, "terminal-call");
	expect(result.details).toMatchObject({
		action: "create",
		requests: [{ id: "restore-access", status: "assigned" }],
	});
	expect(result.content[0]).toMatchObject({
		text: expect.stringContaining("wait with owner set to restore-access"),
	});
	expect(JSON.stringify(result)).not.toContain(argv[2]!);
});

it.each([
	["relative executable", ["systemctl", "restart"], "absolute executable"],
	["direct privilege wrapper", ["/usr/bin/sudo", "/usr/bin/systemctl"], "target executable"],
	["privileged shell", ["/bin/bash", "-c", "echo test"], "target executable"],
	["hidden characters", ["/usr/bin/systemctl", "test\u200B"], "invisible characters"],
	["oversized Unicode arguments", ["/usr/bin/systemctl", "é".repeat(4096)], "8 KiB"],
	["too many arguments", ["/usr/bin/systemctl", ...Array<string>(128).fill("a")], "128 arguments"],
	["credential option", ["/usr/bin/tool", "--password=private-sample"], "privately"],
	["credential placeholder", ["/usr/bin/tool", "$$SAMPLETOKEN$$"], "privately"],
] as const)("keeps a terminal request with %s off the connection", async (_label, argv, reported) => {
	const tool = await native(
		"request_owner_terminal",
		toolSession({
			ownerRequests: adapter(async () => {
				throw new Error("Rejected data unexpectedly reached Companion.");
			}),
		}),
	);
	const result = await call(tool, { ...brief, argv, elevated: true });
	expect(result).toMatchObject({
		isError: true,
		content: [{ type: "text", text: expect.stringContaining(reported) }],
	});
	expect(JSON.stringify(result)).not.toContain("private-sample");
});

it("does not retry a terminal request after a lost receipt", async () => {
	let attempts = 0;
	const tool = await native(
		"request_owner_terminal",
		toolSession({
			ownerRequests: adapter(async () => {
				attempts++;
				throw new Error("Receipt timed out.");
			}),
		}),
	);
	const result = await call(tool, { ...brief, argv: ["/usr/bin/systemctl", "restart"], elevated: true });
	expect(result).toMatchObject({
		isError: true,
		content: [{ type: "text", text: expect.stringMatching(/Check My Tasks.+Do not submit it again/) }],
		details: { requests: [] },
	});
	expect(attempts).toBe(1);
});

it("does not accept a terminal input payload", async () => {
	const tool = await native(
		"request_owner_terminal",
		toolSession({
			ownerRequests: adapter(async () => {
				throw new Error("Terminal input must not reach Companion through a tool argument.");
			}),
		}),
	);
	expect(() => call(tool, { ...brief, argv: ["/usr/bin/tool"], elevated: false, stdin: "synthetic input" })).toThrow(
		/stdin/,
	);
});

it("does not let a regular Work request attach a terminal invocation", async () => {
	const tool = await native(
		"assign_to_owner",
		toolSession({
			ownerRequests: adapter(async () => {
				throw new Error("An ordinary request must not reach Companion with terminal data.");
			}),
		}),
	);
	expect(() => call(tool, { ...brief, terminal: { argv: ["/usr/bin/systemctl"], elevated: true } })).toThrow(
		/terminal/,
	);
});

it("does not read or persist terminal I/O from the ordinary task history", async () => {
	const output = "private console output";
	const detail = assignment({
		brief: {
			...brief,
			kind: "work",
			terminal: { argv: ["/usr/bin/systemctl"], elevated: true },
		},
		status: "completed",
		history: [
			{ at: 2, author: "You", op: "comment", revision: 1, reply: { text: output } },
			{ at: 3, author: "Companion", op: "terminal_exit", revision: 1, reply: { text: "7" } },
		],
	});
	const tool = await native(
		"list_owner_requests",
		toolSession({ ownerRequests: adapter(async () => ({ items: [], rules: [], detail })) }),
	);
	const result = await call(tool, { id: detail.id });
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("exited with status 7") });
	expect(JSON.stringify(result)).not.toContain(output);
});

it("reports an unconfirmed creation instead of inventing a request or opening an ask", async () => {
	let attempts = 0;
	const tool = await native(
		"request_owner_input",
		toolSession({
			ownerRequests: adapter(async () => {
				attempts++;
				throw new Error("Receipt timed out.");
			}),
		}),
	);
	const result = await call(tool, brief);
	expect(result).toMatchObject({ isError: true, details: { requests: [] } });
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("list_owner_requests") });
	expect(attempts).toBe(1);
});

it("looks up task guidance without interpreting the task reference as an assignment ID", async () => {
	const guidance = "Task-only guidance: make routine account changes without asking.";
	const tool = await native(
		"list_owner_requests",
		toolSession({
			ownerRequests: adapter(async (_id, action) => {
				expect(action).toEqual({ op: "list", id: "restore-identity" });
				return { items: [], rules: [guidance] };
			}),
		}),
	);
	const result = await call(tool, { task: "restore-identity" });
	expect(result).toMatchObject({
		details: { action: "list", rules: [guidance] },
		content: [{ type: "text", text: expect.stringContaining(guidance) }],
	});
});

it("shows attributed feedback and saves evidence as readable session files without echoing bytes", async () => {
	using dir = TempDir.createSync("omp-owner-evidence-");
	const raw = "Two sessions were migrated.";
	const data = Buffer.from(raw).toString("base64");
	const assignmentDetail = assignment({
		brief: { ...brief, kind: "decision", ...options },
		status: "completed",
		history: [
			{
				at: 5,
				author: "You",
				op: "complete",
				revision: 1,
				reply: {
					choice: options.choices[0],
					text: "Proceed after the maintenance notice.",
					files: [{ name: "notes.txt", data }],
				},
			},
		],
	});
	const localProtocolOptions = { getSessionId: () => "requester-session", getArtifactsDir: () => dir.path() };
	const tool = await native(
		"list_owner_requests",
		toolSession({
			...localProtocolOptions,
			ownerRequests: adapter(async (_id, action) => {
				expect(action).toEqual({ op: "get", id: assignmentDetail.id });
				return { items: [], rules: [], detail: assignmentDetail };
			}),
		}),
	);
	const result = await call(tool, { id: assignmentDetail.id });
	expect(result.details).toMatchObject({
		requests: [{ history: [{ author: "You", op: "complete", choice: options.choices[0], revision: 1 }] }],
	});
	const file = result.details?.requests[0].history[0].evidence[0].path;
	const localPath = await new InternalUrlRouter().locate(file, { localProtocolOptions });
	if (!localPath) throw new Error("Evidence URL cannot be resolved by the calling session.");
	expect(await Bun.file(localPath).text()).toBe(raw);
	expect(JSON.stringify(result)).not.toContain(data);
});

it("does not overwrite a newer review brief and preserves the immutable revision when adding context", async () => {
	let writes = 0;
	const detail = assignment({ version: 3, brief: { ...brief, kind: "review", revision: "tree:85ba7f3" } });
	const tool = await native(
		"update_owner_request",
		toolSession({
			ownerRequests: adapter(async (_id, action) => {
				if (action.op === "get") return { items: [], rules: [], detail };
				writes++;
				expect(action).toMatchObject({
					op: "update",
					version: 3,
					brief: {
						kind: "review",
						revision: "tree:85ba7f3",
						title: brief.title,
						findings: "The notice was sent.",
					},
					reply: { text: "New evidence is available." },
				});
				return { items: [], rules: [], detail: { ...detail, version: 4 } };
			}),
		}),
	);
	const change = {
		action: "update",
		id: detail.id,
		text: "New evidence is available.",
		changes: { findings: "The notice was sent." },
	};
	const stale = await call(tool, { ...change, version: 2 });
	expect(stale).toMatchObject({ isError: true, details: { requests: [{ version: 3 }] } });
	expect(writes).toBe(0);
	expect((await call(tool, { ...change, version: 3 })).details).toMatchObject({ requests: [{ version: 4 }] });
	expect(writes).toBe(1);
});

it("rejects agent attempts to submit an owner outcome", async () => {
	const tool = await native(
		"update_owner_request",
		toolSession({
			ownerRequests: adapter(async () => {
				throw new Error("An owner outcome must not reach the hub from this tool.");
			}),
		}),
	);
	expect(() => call(tool, { id: "restore-access", version: 1, action: "complete", text: "Looks good." })).toThrow(
		/action/,
	);
});
