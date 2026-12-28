import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { shouldRenderAbortReason } from "./messages";

export const COMPANION_TURN_FAILURE = "companion-turn-failure";

// Only these category keys go into display-only journal entries. Never send
// provider diagnostics to Companion, even after applying the session masker.
const failureTexts = {
	authentication: "The provider denied access.",
	blocked: "The provider blocked the request.",
	connection: "The connection to the provider failed.",
	contextLength: "The conversation exceeded the model's context limit.",
	empty: "The provider returned an empty response.",
	failed: "The assistant could not finish the reply.",
	outputLimit: "The assistant reached the model's output limit.",
	payload: "The request exceeded the provider's size limit.",
	rateLimit: "The provider rate limit was reached.",
	stopped: "The assistant stopped before finishing the reply.",
	timeout: "The provider request timed out.",
	unavailable: "The provider was unavailable.",
	usageLimit: "The provider usage limit was reached.",
} as const;

type Category = keyof typeof failureTexts;

export function companionFailureText(category: unknown): string {
	return typeof category === "string" && Object.hasOwn(failureTexts, category)
		? failureTexts[category as Category]
		: failureTexts.failed;
}

export function safeCompanionFailureText(text: string): string {
	return Object.values(failureTexts).some(value => value === text) ? text : failureTexts.failed;
}

export function companionFailureCategory(message: AssistantMessage): Category | undefined {
	if (!shouldRenderAbortReason(message)) return;
	const { errorId, errorStatus, errorMessage, errorClassificationMessage, stopReason } = message;
	if (stopReason !== "error" && stopReason !== "aborted" && !errorMessage?.trim()) return;

	// Keep these legacy text checks aligned with Companion's Rust journal reader.
	const diagnostic = (errorClassificationMessage ?? errorMessage ?? "").toLowerCase();
	const has = (...phrases: string[]) => phrases.some(phrase => diagnostic.includes(phrase));
	const status = errorStatus ?? (errorId !== undefined && errorId >= 100 && errorId <= 599 ? errorId : undefined);
	const is = (flag: AIError.Flag) => AIError.is(errorId, flag);
	if (
		is(AIError.Flag.ContextOverflow) ||
		has(
			"context_length_exceeded",
			"maximum context length",
			"context overflow",
			"exceeds the context window",
			"prompt is too long",
		)
	) {
		return "contextLength";
	}
	if (
		is(AIError.Flag.ContentBlocked) ||
		message.stopDetails?.type === "refusal" ||
		message.stopDetails?.type === "sensitive" ||
		has("content_filter", "content filter", "classifier refusal")
	) {
		return "blocked";
	}
	if (
		is(AIError.Flag.AuthFailed) ||
		is(AIError.Flag.OAuthExpiry) ||
		status === 401 ||
		status === 403 ||
		has("unauthorized", "invalid api key", "authentication failed", "invalid_api_key", "http 401", "http 403")
	) {
		return "authentication";
	}
	if (status === 429 || has("rate limit", "rate_limit", "too many requests", "http 429")) return "rateLimit";
	if (
		is(AIError.Flag.UsageLimit) ||
		status === 402 ||
		has("quota exceeded", "quota_exceeded", "insufficient_quota", "usage limit")
	) {
		return "usageLimit";
	}
	if (is(AIError.Flag.PayloadRejected) || status === 413 || has("payload too large", "request entity too large")) {
		return "payload";
	}
	if (is(AIError.Flag.Timeout) || status === 408 || status === 504 || has("timed out", "etimedout", "timeout")) {
		return "timeout";
	}
	if (is(AIError.Flag.EmptyResponse) || has("empty response", "empty output")) return "empty";
	if (status === 502 || status === 503 || status === 529 || has("service unavailable", "overloaded", "http 503")) {
		return "unavailable";
	}
	if (
		has(
			"connection error",
			"connection failed",
			"connection lost",
			"connection reset",
			"network error",
			"econnreset",
			"econnrefused",
			"stream cut",
			"stream disconnected",
			"failed to fetch",
		)
	) {
		return "connection";
	}
	if (diagnostic.startsWith("length-stop recovery gave up")) return "outputLimit";
	return stopReason === "aborted" ? "stopped" : "failed";
}
