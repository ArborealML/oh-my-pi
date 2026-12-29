import { isRecord } from "@oh-my-pi/pi-utils/type-guards";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CANCELLED = "Provider setup was cancelled.";
const INVALID = "Invalid provider setup request.";

export type ProviderAction =
	| { op: "list"; refresh?: boolean }
	| { op: "login"; provider: string; method: string }
	| { op: "key"; provider: string; key: string }
	| { op: "custom"; provider: string; baseUrl: string; model: string; key?: string }
	| { op: "select"; provider: string; model: string; effort?: string }
	| { op: "test"; provider: string; model: string }
	| { op: "logout"; provider: string; account: string };
type Continuation = { op: "answer"; value: string } | { op: "cancel" };

interface Named {
	id: string;
	name: string;
}

interface ProviderModel extends Named {
	tuningAvailable?: boolean;
}

export interface ProviderRow extends Named {
	connected: boolean;
	methods: Named[];
	accounts: { id: string; label: string }[];
	models: ProviderModel[];
	key: boolean;
	detail?: string;
}

export interface ProviderCatalog {
	kind: "catalog";
	providers: ProviderRow[];
	selected?: { provider: string; model: string };
}

export interface ProviderChallenge {
	kind: "challenge";
	message: string;
	url?: string;
	code?: string;
	input: boolean;
	secret: boolean;
}

type Terminal = ProviderCatalog | { kind: "done" } | { kind: "error"; message: string };

/** Only deliberate UI errors cross the wire; provider errors may contain credentials. */
export class ProviderError extends Error {}

export interface ProviderInteraction {
	signal: AbortSignal;
	show(message: string, url?: string, code?: string): void;
	ask(message: string, secret: boolean, signal?: AbortSignal): Promise<string>;
}

type Execute = (action: ProviderAction, interaction: ProviderInteraction) => Promise<Terminal>;

function parse(text: string): ProviderAction | Continuation {
	const value: unknown = JSON.parse(text);
	if (!isRecord(value)) throw new ProviderError(INVALID);
	const { op, provider, method, key, baseUrl, model, effort, account, refresh } = value;
	const fields = (...names: string[]) => Object.keys(value).every(name => name === "op" || names.includes(name));
	const string = (v: unknown): v is string => typeof v === "string" && v.length > 0 && !/[\x00-\x1f\x7f]/u.test(v);
	if (op === "list" && fields("refresh") && (refresh === undefined || typeof refresh === "boolean")) {
		return { op, refresh };
	}
	if (op === "cancel" && fields()) return { op };
	if (op === "answer" && fields("value") && typeof value.value === "string") return { op, value: value.value };
	if (!string(provider)) throw new ProviderError(INVALID);
	if (op === "login" && fields("provider", "method") && string(method)) return { op, provider, method };
	if (op === "key" && fields("provider", "key") && string(key)) return { op, provider, key };
	if (op === "logout" && fields("provider", "account") && string(account)) return { op, provider, account };
	if (
		op === "custom" &&
		fields("provider", "baseUrl", "model", "key") &&
		string(baseUrl) &&
		string(model) &&
		(key === undefined || string(key))
	)
		return { op, provider, baseUrl, model, key };
	if (
		op === "select" &&
		fields("provider", "model", "effort") &&
		string(model) &&
		(effort === undefined || string(effort))
	)
		return { op, provider, model, effort };
	if (op === "test" && fields("provider", "model") && string(model)) return { op, provider, model };
	throw new ProviderError(INVALID);
}

/** One private operation per child. Only an outstanding input challenge accepts an answer. */
export async function serveCompanionProviders(
	input: ReadableStream<Uint8Array>,
	write: (line: string) => void,
	execute: Execute,
): Promise<void> {
	write("ARBALEST-PROVIDERS/1\n");
	const controller = new AbortController();
	const first = Promise.withResolvers<ProviderAction | undefined>();
	const stop = Promise.withResolvers<void>();
	const reader = input.getReader();
	let started = false;
	let answer: PromiseWithResolvers<string> | undefined;
	let cancellation: string | undefined;
	const cancel = (message?: string) => {
		if (controller.signal.aborted) return;
		cancellation = message;
		controller.abort(new ProviderError(message ?? CANCELLED));
		first.resolve(undefined);
		stop.resolve();
	};
	const emit = (event: ProviderChallenge | Terminal) => {
		const line = `${JSON.stringify(event)}\n`;
		if (Buffer.byteLength(line) > MAX_RESPONSE_BYTES) throw new ProviderError("The provider catalog is too large.");
		write(line);
	};
	const accept = (message: ProviderAction | Continuation) => {
		if (message.op === "cancel") return cancel(CANCELLED);
		if (!started && message.op !== "answer") {
			started = true;
			first.resolve(message);
		} else if (message.op === "answer" && answer) {
			const pending = answer;
			answer = undefined;
			pending.resolve(message.value);
		} else {
			cancel(INVALID);
		}
	};
	const read = async () => {
		const line = new Uint8Array(MAX_REQUEST_BYTES);
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		let size = 0;
		try {
			while (!controller.signal.aborted) {
				const { done, value } = await reader.read();
				if (done) {
					cancel(size === 0 ? (started ? CANCELLED : undefined) : INVALID);
					return;
				}
				for (let offset = 0; offset < value.length && !controller.signal.aborted;) {
					const end = value.indexOf(10, offset);
					const next = end === -1 ? value.length : end;
					if (size + next - offset >= line.length) throw new ProviderError(INVALID);
					line.set(value.subarray(offset, next), size);
					size += next - offset;
					if (end === -1) break;
					const message = parse(decoder.decode(line.subarray(0, size)));
					line.fill(0, 0, size);
					size = 0;
					offset = end + 1;
					accept(message);
				}
			}
		} catch {
			if (!controller.signal.aborted) cancel(INVALID);
		} finally {
			line.fill(0);
		}
	};
	const interaction: ProviderInteraction = {
		signal: controller.signal,
		show(message, url, code) {
			controller.signal.throwIfAborted();
			emit({ kind: "challenge", message, url, code, input: false, secret: false });
		},
		async ask(message, secret, promptSignal) {
			const signal = promptSignal ? AbortSignal.any([controller.signal, promptSignal]) : controller.signal;
			signal.throwIfAborted();
			if (answer) throw new ProviderError("The provider requested overlapping sign-in prompts.");
			const pending = Promise.withResolvers<string>();
			const abort = () => pending.reject(new ProviderError(CANCELLED));
			answer = pending;
			signal.addEventListener("abort", abort, { once: true });
			try {
				emit({ kind: "challenge", message, input: true, secret });
				return await pending.promise;
			} finally {
				signal.removeEventListener("abort", abort);
				if (answer === pending) answer = undefined;
			}
		},
	};
	const pump = read();
	try {
		const request = await first.promise;
		if (request && !controller.signal.aborted) {
			const result = await Promise.race([execute(request, interaction), stop.promise]);
			if (result && !controller.signal.aborted) {
				emit(result);
				return;
			}
		}
		if (cancellation) emit({ kind: "error", message: cancellation });
	} catch (error) {
		const message =
			cancellation ??
			(error instanceof ProviderError
				? error.message
				: "Provider setup failed. Try again or choose another provider.");
		emit({ kind: "error", message });
	} finally {
		controller.abort();
		await reader.cancel().catch(() => {});
		await pump;
		reader.releaseLock();
	}
}
