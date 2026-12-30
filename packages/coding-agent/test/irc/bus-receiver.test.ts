import { describe, expect, it } from "bun:test";
import { IrcBus } from "../../src/irc/bus";
import type { AgentLifecycleApi } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";

describe("IrcBus receivers", () => {
	function busWithRemoteAgent(): IrcBus {
		const registry = new AgentRegistry();
		registry.register({ id: "Remote", displayName: "Remote", kind: "sub", session: null, status: "running" });
		return new IrcBus(registry);
	}

	it("allows one receiver per agent, and a stale detach leaves its successor attached", async () => {
		const bus = busWithRemoteAgent();
		const taken: string[] = [];
		const detachFirst = bus.attachReceiver("Remote", message => {
			taken.push(`first:${message.body}`);
		});
		expect(() => bus.attachReceiver("Remote", () => {})).toThrow("already has a message receiver");

		detachFirst();
		bus.attachReceiver("Remote", message => {
			taken.push(`second:${message.body}`);
		});
		detachFirst();
		expect(bus.hasReceiver("Remote")).toBe(true);
		expect((await bus.send({ from: "Main", to: "Remote", body: "hi" })).outcome).toBe("injected");
		expect(taken).toEqual(["second:hi"]);
	});

	it("hands an operator message to the receiver without mail, send marks or relay", async () => {
		const bus = busWithRemoteAgent();
		const taken: { from: string; to: string; body: string }[] = [];
		bus.attachReceiver("Remote", message => {
			if (message.body === "no") throw new Error("refused");
			taken.push({ from: message.from, to: message.to, body: message.body });
		});

		await bus.handToReceiver("Remote", { from: "@user", body: "hello" });
		await expect(bus.handToReceiver("Remote", { from: "@user", body: "no" })).rejects.toThrow("refused");
		await expect(bus.handToReceiver("Nobody", { from: "@user", body: "x" })).rejects.toThrow("no message receiver");

		expect(taken).toEqual([{ from: "@user", to: "Remote", body: "hello" }]);
		expect(bus.take("Remote")).toBeUndefined();
		expect(bus.lastMessageAt("@user", "Remote")).toBeUndefined();
	});

	it.each(["abort", "replacement"] as const)(
		"refuses a send after sender %s while reviving a recipient",
		async invalidation => {
			const registry = new AgentRegistry();
			const sender = { id: "Sender", displayName: "Sender", kind: "sub" as const, session: null };
			const { generation } = registry.register(sender);
			const recipient = registry.register({
				id: "Recipient",
				displayName: "Recipient",
				kind: "sub",
				status: "parked",
				session: null,
			});
			const reviving = Promise.withResolvers<void>();
			const revive = Promise.withResolvers<void>();
			const received: string[] = [];
			const live = {
				deliverIrcMessage: async (message: { body: string }) => {
					received.push(message.body);
					return "injected";
				},
			} as unknown as AgentSessionHandle;
			const lifecycle = {
				manages: (candidate: unknown) => candidate === registry,
				ensureLive: async () => {
					reviving.resolve();
					await revive.promise;
					registry.attachSession(recipient.id, live, null, recipient);
					return live;
				},
			} as unknown as AgentLifecycleApi;
			const bus = new IrcBus(registry, lifecycle);
			const controller = new AbortController();
			const attempt = bus.send(
				{ from: "Sender", to: "Recipient", body: "stale task", senderGeneration: generation },
				controller.signal,
			);
			await reviving.promise;
			if (invalidation === "abort") controller.abort(new Error("turn ended"));
			else registry.register(sender);
			revive.resolve();
			if (invalidation === "abort") {
				await expect(attempt).rejects.toThrow("turn ended");
			} else {
				await expect(attempt).resolves.toMatchObject({
					outcome: "failed",
					error: expect.stringContaining("no longer active"),
				});
			}
			expect(received).toEqual([]);
		},
	);

	it("falls back to session delivery once detached", async () => {
		const bus = busWithRemoteAgent();
		bus.attachReceiver("Remote", () => {})();
		expect(bus.hasReceiver("Remote")).toBe(false);
		expect(await bus.send({ from: "Main", to: "Remote", body: "hi" })).toMatchObject({
			outcome: "failed",
			error: 'Agent "Remote" has no live session.',
		});
	});
});
