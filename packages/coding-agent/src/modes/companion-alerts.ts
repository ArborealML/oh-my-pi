import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "../session/agent-session-events";

export type CompanionAlertPolicy = Readonly<{ wait: boolean; done: boolean; error: boolean; seconds: number }>;

const DEFAULT_POLICY: CompanionAlertPolicy = Object.freeze({ wait: true, done: true, error: true, seconds: 15 });
const policies = new Map<string, Map<string, CompanionAlertPolicy>>();

function parsePolicy(input: unknown): CompanionAlertPolicy | undefined {
	if (!input || typeof input !== "object") return;
	const { wait, done, error, seconds } = input as Partial<CompanionAlertPolicy>;
	if (
		typeof wait !== "boolean" ||
		typeof done !== "boolean" ||
		typeof error !== "boolean" ||
		typeof seconds !== "number" ||
		!Number.isInteger(seconds) ||
		seconds < 0 ||
		seconds > 86_400
	) {
		return;
	}
	return Object.freeze({ wait, done, error, seconds });
}

function policyName(session: string): string {
	return `.policy-${Buffer.from(session).toString("base64url")}.json`;
}

function remove(path: string): boolean {
	try {
		unlinkSync(path);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

function syncDirectory(root: string): void {
	const fd = openSync(root, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function publish(root: string, name: string, value: unknown): void {
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const tmp = join(root, `.${crypto.randomUUID()}.tmp`);
	try {
		writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
		renameSync(tmp, join(root, name));
	} catch (error) {
		remove(tmp);
		throw error;
	}
	syncDirectory(root);
}

// The local spool also works when the hub is offline. An alert's filename
// controls delivery; its JSON remains the immutable record of the event.
export class CompanionAlerts {
	readonly #storage?: { root: string; cache: Map<string, CompanionAlertPolicy> };
	#started?: { session: string; at: number };

	constructor(
		private readonly failed: (message: string) => void,
		root: string | undefined,
	) {
		if (root) {
			const directory = resolve(root);
			let cache = policies.get(directory);
			if (!cache) {
				cache = new Map();
				policies.set(directory, cache);
			}
			this.#storage = { root: directory, cache };
		}
	}

	get enabled(): boolean {
		return this.#storage !== undefined;
	}

	policy(session: string): CompanionAlertPolicy {
		if (!this.#storage) return DEFAULT_POLICY;
		const { root, cache } = this.#storage;
		const existing = cache.get(session);
		if (existing) return existing;
		let policy = DEFAULT_POLICY;
		try {
			const saved = parsePolicy(JSON.parse(readFileSync(join(root, policyName(session)), "utf8")));
			if (!saved) throw new Error("Invalid Companion notification policy");
			policy = saved;
		} catch (error) {
			if (!isEnoent(error)) this.failed("Could not read the Companion notification settings. Using defaults.");
		}
		cache.set(session, policy);
		return policy;
	}

	configure(session: string, policy: CompanionAlertPolicy): void {
		const saved = parsePolicy(policy);
		if (!saved) {
			throw new Error("Use a whole number of seconds from 0 to 86400 and choose on or off for each notification.");
		}
		if (!this.#storage) {
			throw new Error("Set OMP_COMPANION_ALERT_DIR on the host to enable Companion notifications.");
		}
		const { root, cache } = this.#storage;
		try {
			publish(root, policyName(session), saved);
			cache.set(session, saved);
		} catch {
			cache.delete(session);
			throw new Error("Could not save the Companion notification settings. Check the alert directory.");
		}
	}

	begin(session: string, now = performance.now()): void {
		if (this.enabled) this.#started = { session, at: now };
	}

	#gap(root: string): void {
		try {
			writeFileSync(join(root, ".outcomes-expired"), "", { flag: "a", mode: 0o600, flush: true });
			syncDirectory(root);
		} catch {
			// The original operation already failed; its caller reports that failure.
		}
	}

	#record(session: string, kind: "wait" | "done" | "error", id: string, suffix = "json"): void {
		const root = this.#storage?.root;
		if (!root) return;
		try {
			publish(root, `${id}.${suffix}`, { id, session, kind, at: Date.now() });
		} catch {
			this.#gap(root);
			this.failed("Could not save a Companion notification. Check the alert directory.");
		}
	}

	present(session: string, id: string): void {
		this.#record(session, "wait", id, this.policy(session).wait ? "json" : "quiet");
	}

	resolve(id: string): void {
		const root = this.#storage?.root;
		if (!root) return;
		try {
			// The hub can move .json to .dismissed concurrently. Remove them in that order.
			if (
				remove(join(root, `${id}.json`)) ||
				remove(join(root, `${id}.dismissed`)) ||
				remove(join(root, `${id}.quiet`))
			) {
				syncDirectory(root);
			}
		} catch {
			this.failed("Could not remove a Companion notification.");
		}
	}

	onEvent(session: string, event: AgentSessionEvent, now = performance.now()): void {
		if (!this.enabled) return;
		if (event.type === "agent_start") {
			if (this.#started?.session !== session) this.begin(session, now);
		} else if (event.type === "agent_end") {
			const start = this.#started?.session === session ? this.#started.at : undefined;
			this.#started = undefined;
			const lastAt = event.messages.findLastIndex(message => message.role === "assistant");
			const last = event.messages[lastAt];
			if (last?.role !== "assistant" || last.stopReason === "aborted" || last.stopReason === "toolUse") return;
			for (let index = lastAt + 1; index < event.messages.length; index++) {
				const message = event.messages[index];
				if (
					message.role === "toolResult" &&
					message.toolName === "wait" &&
					isRecord(message.details) &&
					isRecord(message.details.waitingOwner) &&
					message.details.waitingOwner.suspended === true
				)
					return;
			}
			const policy = this.policy(session);
			if (last.stopReason === "error") {
				if (policy.error) this.#record(session, "error", crypto.randomUUID());
			} else if (policy.done && start !== undefined && now - start >= policy.seconds * 1000) {
				this.#record(session, "done", crypto.randomUUID());
			}
		}
	}
}
