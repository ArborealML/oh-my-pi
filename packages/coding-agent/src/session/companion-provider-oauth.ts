import { getOAuthProvider, type OAuthAuthInfo, type OAuthLoginController } from "@oh-my-pi/pi-ai";
import { normalizeSnowflakeAccountUrl } from "@oh-my-pi/pi-ai/registry/snowflake";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import type { CompiledAuthValue } from "@oh-my-pi/pi-catalog/compat/types";
import { sanitizeText } from "@oh-my-pi/pi-utils/sanitize-text";
import { ProviderError, type ProviderInteraction } from "./companion-providers";

// The declarative login rules already name their authoritative URL. Only the
// hand-written hooks and server-supplied verification links need an origin list.
const HOOK_ORIGINS: Partial<Record<string, readonly string[]>> = {
	"alibaba-coding-plan": ["modelstudio.console.alibabacloud.com", "bailian.console.aliyun.com"],
	"alibaba-token-plan": ["home.qwencloud.com", "www.aliyun.com"],
	"antigravity-cli": ["accounts.google.com/o/oauth2/v2/auth", "accounts.google.com/o/oauth2/auth"],
	"cloudflare-ai-gateway": ["developers.cloudflare.com/ai-gateway/configuration/authentication/"],
	"cloudflare-workers-ai": ["dash.cloudflare.com/profile/api-tokens"],
	cursor: ["cursor.com/loginDeepControl"],
	"devin-windsurf": ["windsurf.com/editor/signin"],
	"github-copilot": ["github.com/login/device"],
	"google-ai-ultra": ["accounts.google.com/o/oauth2/v2/auth"],
	kilo: ["kilo.ai", "app.kilo.ai"],
	"kiro-login": ["device.sso.us-east-1.amazonaws.com", "prod.us-east-1.auth.desktop.kiro.dev", "view.awsapps.com"],
	"mistral-vibe-sign-in": ["console.mistral.ai"],
	"openai-codex-device": ["auth.openai.com/codex/device"],
	otari: ["app.otari.ai/keys"],
	xiaomi: ["platform.xiaomimimo.com"],
};
const DEVICE_ORIGINS: Partial<Record<string, readonly string[]>> = {
	"factory-droid": ["app.factory.ai", "auth.factory.ai", "device.workos.com"],
	"kimi-code": ["www.kimi.com", "kimi.com"],
	"kimi-code-global": ["www.kimi.com", "kimi.com", "www.kimi.ai"],
	"muse-code": ["www.meta.ai", "meta.ai", "www.meta.com", "meta.com"],
	"xai-oauth": ["auth.x.ai", "accounts.x.ai", "grok.com"],
};
const CREDENTIAL_PARAMETER =
	/^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|device[_-]?code|client[_-]?secret|api[_-]?key|password|session|token|authorization|cookie)$/i;
const DISPLAY_CODE =
	/\b(?:Enter (?:the )?code\s*[: ]|Confirm code\s+|code:\s*)([A-Z0-9][A-Z0-9-]{3,23})(?![a-zA-Z0-9-])/i;

function staticValue(value: CompiledAuthValue | undefined): string | undefined {
	if (!value?.value) return undefined;
	return value.encoding === "base64" ? Buffer.from(value.value, "base64").toString("utf8") : value.value;
}

function httpsUrl(raw: string | undefined): URL | undefined {
	if (!raw?.startsWith("https://") || raw.length > 8192 || /[\x00-\x20\x7f\\]/u.test(raw)) return undefined;
	const url = URL.parse(raw);
	if (!url || url.username || url.password || url.port) return undefined;
	return url;
}

/** The browser only sees a provider-owned HTTPS destination, never a local launch shortcut. */
export function providerAuthorizationUrl(method: string, raw: string): string | undefined {
	if (getOAuthProvider(method)) return undefined;
	const url = httpsUrl(raw);
	if (!url) return undefined;
	const login = authPolicyFor(method)?.login;
	const callback = login?.kind === "oauth-code" ? staticValue(login.callback.redirectUri) : undefined;
	const parameters = new URLSearchParams(url.hash.includes("?") ? url.hash.split("?")[1] : url.hash.slice(1));
	for (const [key, value] of [...url.searchParams, ...parameters]) {
		if (CREDENTIAL_PARAMETER.test(key) || (key.toLowerCase() === "code" && value !== "true")) return undefined;
		if (key.toLowerCase() === "redirect_uri") {
			const redirect = URL.parse(value);
			const loopback =
				redirect &&
				(redirect.protocol === "http:" || redirect.protocol === "https:") &&
				!redirect.username &&
				!redirect.password &&
				["127.0.0.1", "[::1]", "localhost"].includes(redirect.hostname);
			if (!loopback && value !== callback) return undefined;
		}
	}
	if (login?.kind === "api-key") {
		return httpsUrl(login.authUrl)?.href === url.href ? url.href : undefined;
	}
	if (login?.kind === "oauth-code") {
		const value = staticValue(login.authorizeUrl);
		const expected = httpsUrl(
			value
				?.replaceAll("{base}", staticValue(login.baseUrl) ?? "")
				.replaceAll("{auth}", staticValue(login.authUrl) ?? ""),
		);
		return expected?.origin === url.origin && expected.pathname === url.pathname ? url.href : undefined;
	}
	if (login?.kind === "device-code") {
		const device = httpsUrl(staticValue(login.device.url)?.replaceAll("{base}", staticValue(login.baseUrl) ?? ""));
		return device?.origin === url.origin ||
			(Object.hasOwn(DEVICE_ORIGINS, method) && DEVICE_ORIGINS[method]?.includes(url.hostname))
			? url.href
			: undefined;
	}
	if (login?.kind === "custom") {
		if (login.hook === "snowflake" && url.pathname === "/oauth/authorize") {
			try {
				return normalizeSnowflakeAccountUrl(url.origin) === url.origin ? url.href : undefined;
			} catch {
				return undefined;
			}
		}
		if (login.hook === "kiro-login" && /^device\.sso\.[a-z0-9-]+\.amazonaws\.com$/u.test(url.hostname)) {
			return url.href;
		}
		if (
			Object.hasOwn(HOOK_ORIGINS, login.hook) &&
			HOOK_ORIGINS[login.hook]?.some(
				target => target === url.hostname || target === `${url.hostname}${url.pathname}`,
			)
		) {
			return url.href;
		}
	}
	return undefined;
}

/** Remove terminal control characters, bidi overrides and unbounded text from metadata. */
export function providerText(value: string, max = 256): string {
	return sanitizeText(value)
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, max);
}

export function providerLoginController(method: string, interaction: ProviderInteraction): OAuthLoginController {
	const extension = getOAuthProvider(method) !== undefined;
	const policy = authPolicyFor(method)?.login;
	let authorizationSeen = false;
	const answers = new Set<string>();
	const secrets = new Set<string>();
	const signal = AbortSignal.any([interaction.signal, AbortSignal.timeout(10 * 60 * 1000)]);
	const ask = async (message: string, secret: boolean, promptSignal = signal) => {
		const value = await interaction.ask(message, secret, promptSignal);
		if (value) {
			answers.add(value);
			if (secret) secrets.add(value);
		}
		return value;
	};
	return {
		signal,
		onAuth({ url: candidate, instructions }: OAuthAuthInfo) {
			signal.throwIfAborted();
			const url = providerAuthorizationUrl(method, candidate);
			if (
				!url ||
				[...secrets].some(
					value => value.length >= 4 && (url.includes(value) || url.includes(encodeURIComponent(value))),
				)
			) {
				throw new ProviderError(
					"This sign-in address is not supported in the app. Sign in on the host or choose another method.",
				);
			}
			authorizationSeen = true;
			const code = instructions?.match(DISPLAY_CODE)?.[1];
			interaction.show(
				code ? "Open the sign-in page and enter this code." : "Open the sign-in page in your browser.",
				url,
				code,
			);
		},
		onPrompt(prompt) {
			// Built-in prompt text is application-owned. Extension callbacks can include
			// arbitrary request/response text; keep that text on the host.
			const clean = providerText(prompt.message, 1024);
			const message =
				extension || [...answers].some(value => value.length >= 4 && clean.includes(value))
					? "Enter the information requested by the provider."
					: clean;
			return ask(
				message,
				prompt.secret === true ||
					policy?.kind === "api-key" ||
					extension ||
					/\b(?:authenticator|password|cookie|token|api key|code sent|authorization code)\b/i.test(clean),
			);
		},
		// A browser on the paired device cannot reach the host callback listener.
		// Use the provider's normal callback parser to accept the pasted redirect instead.
		onManualCodeInput(promptSignal) {
			return ask(
				authorizationSeen
					? "Paste the authorization code or the full callback address."
					: "Paste the authorization code.",
				true,
				promptSignal ? AbortSignal.any([signal, promptSignal]) : signal,
			);
		},
	};
}
