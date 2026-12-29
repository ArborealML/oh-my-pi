import * as path from "node:path";
import {
	AuthStorage,
	completeSimple,
	getOAuthProviders,
	getProviderDefinition,
	isLoginListed,
	providerPauseReason,
	type Api,
	type FetchImpl,
	type Model,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { buildUsageCredential, usageCacheIdentity } from "@oh-my-pi/pi-ai/auth/usage-cache";
import { createApiKeyLogin } from "@oh-my-pi/pi-ai/registry/engine/api-key";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { authPolicyFor, authProviders, providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntries } from "@oh-my-pi/pi-catalog/compat/providers";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { $envExact, extractHttpStatusFromError, wrapFetchForExtraCa } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { isMap, parseDocument } from "yaml";
import { CompanionSettingsFiles } from "../config/companion-settings-files";
import { kNoAuth, ModelRegistry, type ProviderConfigInput } from "../config/model-registry";
import { formatModelSelectorValue, MAX_THINKING_SUFFIX_OPTIONS, parseThinkingSuffix } from "../config/model-selector";
import { cfgDisabledProviders } from "../config/model-settings";
import { isCommandConfigValue, setCommandConfigValuesEnabled } from "../config/resolve-config-value";
import { Settings } from "../config/settings";
import { discoverAndLoadExtensions } from "../extensibility/extensions";
import { cfgDisabledExtensions, cfgExtensions } from "../extensibility/settings";
import { AUTO_THINKING, concreteThinkingLevel, shouldDisableReasoning, toReasoningEffort } from "../thinking/levels";
import { writeFileAtomically } from "../utils/atomic-file";
import { EventBus } from "../utils/event-bus";
import { discoverSessionAuthStorage } from "./auth-broker-config";
import { providerLoginController, providerText } from "./companion-provider-oauth";
import {
	type ProviderAction,
	type ProviderCatalog,
	ProviderError,
	type ProviderInteraction,
	type ProviderRow,
} from "./companion-providers";
import { parseTuningIdentity } from "./companion-tuning";
import { resolveRoleModelFull } from "./role-models";

const NEEDS_AUTH = "The provider did not accept the credentials. Check the key or sign in again.";
const MODEL_UNAVAILABLE = "The model is unavailable. Choose another model.";
const CONNECTION_FAILED = "Could not complete a request. Check the provider service and endpoint, then retry.";
const KEY_NEEDS_HTTPS = "Credentials require HTTPS except on the host's loopback.";
const CHECK_TIMEOUT = 15_000;
const CUSTOM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface ProviderScope {
	profile: string;
	cwd: string;
	uid: bigint;
	gid: bigint;
	verify(): void;
}

function loginMethods(auth: AuthStorage) {
	return getOAuthProviders().filter(method => method.available && isLoginListed(method, auth.credentials));
}

function supportsKey(provider: string, configured: boolean): boolean {
	const policy = authPolicyFor(provider);
	return (
		providerPauseReason(provider) === undefined &&
		(policy?.login?.kind === "api-key" ||
			Boolean(policy?.env && "vars" in policy.env) ||
			Boolean(providerEntries()[provider]?.envVars?.length) ||
			configured)
	);
}

function isChat(model: Model<Api>): boolean {
	return modelKind(model) === "chat" && model.input.includes("text");
}

function allowsKeyAt(url: URL): boolean {
	return (
		!url.username &&
		!url.password &&
		(url.protocol === "https:" ||
			(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
	);
}

function allowsKeyAtBaseUrl(baseUrl: string): boolean {
	const url = URL.parse(baseUrl);
	return url !== null && allowsKeyAt(url);
}

function allowsProviderCredentials(
	registry: ModelRegistry,
	provider: string,
	models = registry.getProviderModels(provider),
): boolean {
	const baseUrl = registry.getProviderBaseUrl(provider);
	return (
		(!baseUrl || allowsKeyAtBaseUrl(baseUrl)) &&
		models.every(model => !model.baseUrl || allowsKeyAtBaseUrl(model.baseUrl))
	);
}

const fetchWithoutRedirect = wrapFetchForExtraCa((input, init) => fetch(input, { ...init, redirect: "error" }));

const fetchWithKey: FetchImpl = (input, init) => {
	const url = input instanceof Request ? input.url : String(input);
	if (!allowsKeyAtBaseUrl(url)) throw new ProviderError(KEY_NEEDS_HTTPS);
	return fetchWithoutRedirect(input, init);
};

const fetchWithoutKey: FetchImpl = (input, init) => {
	const url = URL.parse(input instanceof Request ? input.url : String(input));
	if (!url || url.username || url.password) throw new ProviderError(CONNECTION_FAILED);
	return fetchWithoutRedirect(input, init);
};

function keylessDiscoveryOrigin(url: URL): string | undefined {
	if (url.protocol !== "http:" || url.username || url.password || url.search || url.hash) return undefined;
	return url.origin;
}

function discoveryFetch(keylessOrigins: ReadonlySet<string>): FetchImpl {
	return (input, init) => {
		if (keylessOrigins.size === 0) return fetchWithKey(input, init);
		const request = input instanceof Request ? input : undefined;
		const url = URL.parse(request?.url ?? String(input));
		if (!url) throw new ProviderError(KEY_NEEDS_HTTPS);
		// An allowed origin can also serve other providers. Check each request before sending it.
		if (!allowsKeyAt(url)) {
			const origin = keylessDiscoveryOrigin(url);
			if (
				!origin ||
				!keylessOrigins.has(origin) ||
				(init?.method ?? request?.method ?? "GET") !== "GET" ||
				init?.body ||
				request?.body ||
				(request && !request.headers.entries().next().done) ||
				(init?.headers && !new Headers(init.headers).entries().next().done)
			) {
				throw new ProviderError(KEY_NEEDS_HTTPS);
			}
		}
		return fetchWithoutRedirect(input, init);
	};
}

/** AuthStorage treats config references as executable commands or environment lookups. */
export function providerLiteralKey(raw: string): string {
	const key = raw.trim();
	if (
		!key ||
		/[\x00-\x1f\x7f]/u.test(key) ||
		isCommandConfigValue(key) ||
		$envExact(key) ||
		/^[A-Z][A-Z0-9_]*_(?:API_KEY|TOKEN|SECRET|PASSWORD)$/u.test(key)
	) {
		throw new ProviderError("Enter the key itself, not a command or an environment variable name.");
	}
	return key;
}

async function startupTuningModels(registry: ModelRegistry): Promise<Map<string, Set<string>>> {
	// Protected tuning starts from the profile and local caches, before any extension registers a provider.
	await registry.hydrateCredentialScopedModelCaches();
	const idsByProvider = new Map<string, Set<string>>();
	for (const model of registry.getAll()) {
		if (!model.input.includes("text") || !registry.hasConfiguredAuth(model)) continue;
		const { provider, id } = model;
		if (!parseTuningIdentity({ mode: "tune", provider, model: id })) continue;
		const resolved = registry.find(provider, id);
		if (resolved?.provider !== provider || resolved.id !== id) continue;
		let ids = idsByProvider.get(provider);
		if (!ids) idsByProvider.set(provider, (ids = new Set()));
		ids.add(id);
	}
	return idsByProvider;
}

function catalog(
	auth: AuthStorage,
	registry: ModelRegistry,
	settings: Settings,
	runtime: ReadonlySet<string>,
	tuningModels: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): ProviderCatalog {
	const allModels = registry.getAll();
	const models = allModels.filter(isChat);
	const modelGroups = Map.groupBy(allModels, model => model.provider);
	const available = new Set(
		registry
			.getAvailable()
			.filter(isChat)
			.map(model => model.provider),
	);
	const disabled = new Set(cfgDisabledProviders.get(settings));
	const methods = Map.groupBy(loginMethods(auth), method => method.storeCredentialsAs ?? method.id);
	const rows = Map.groupBy(auth.credentials.list(), row => row.provider);
	const ids = new Set([
		...Object.keys(providerEntries()),
		...authProviders()
			.filter(policy => !policy.storeAs)
			.map(policy => policy.id),
		...modelGroups.keys(),
		...methods.keys(),
		...rows.keys(),
		...runtime,
		...registry.getDiscoverableProviders(),
	]);
	// No raw credential object, header, URL, quota label or upstream error enters the response.
	const secrets = new Set<string>();
	for (const group of rows.values()) {
		for (const { credential } of group) {
			if (credential.type === "api_key") {
				if (credential.key) secrets.add(credential.key);
			} else {
				if (credential.access) secrets.add(credential.access);
				if (credential.refresh) secrets.add(credential.refresh);
			}
		}
	}
	const expose = (value: string, limit = 256) => {
		const clean = providerText(value, limit);
		if (secrets.has(value) || secrets.has(clean)) return "";
		for (const secret of secrets) {
			if (secret.length >= 4 && (value.includes(secret) || clean.includes(secret))) return "";
		}
		return clean;
	};
	const visibleId = (id: string) => expose(id, 512) === id;
	const now = Date.now();
	const usage = Map.groupBy(auth.usage.history({ sinceMs: now - 15 * 60_000 }), row => row.provider);
	const providers: ProviderRow[] = [];
	for (const id of ids) {
		if (!visibleId(id)) continue;
		const credentials = rows.get(id) ?? [];
		const providerModels = modelGroups.get(id) ?? [];
		const catalogModels = providerModels.filter(isChat);
		const state = registry.getProviderDiscoveryState(id);
		const source = auth.keys.source(id);
		const expired = credentials.some(({ credential }) => credential.type === "oauth" && credential.expires <= now);
		const rejected = credentials.some(row => auth.usage.authRejection(id, row.id) !== undefined);
		const enabled = !disabled.has(id) && providerPauseReason(id) === undefined;
		const connected = enabled && (available.has(id) || Boolean(source) || credentials.length > 0);
		const tuningIds = connected ? tuningModels?.get(id) : undefined;
		const credentialsAllowed = enabled && allowsProviderCredentials(registry, id, providerModels);
		const latest = new Map<string, { fraction?: number; reset?: number }>();
		const activeIdentities = new Set(
			credentials.map(row => usageCacheIdentity(buildUsageCredential(row.credential))),
		);
		for (const sample of usage.get(id) ?? []) {
			if (!activeIdentities.has(sample.accountKey) || (sample.resetsAt !== undefined && sample.resetsAt <= now))
				continue;
			latest.set(`${sample.accountKey}:${sample.limitId}`, {
				fraction: sample.usedFraction,
				reset: sample.resetsAt,
			});
		}
		let fraction: number | undefined;
		let reset: number | undefined;
		for (const sample of latest.values()) {
			if (
				sample.fraction === undefined ||
				!Number.isFinite(sample.fraction) ||
				(fraction !== undefined && sample.fraction <= fraction)
			)
				continue;
			fraction = sample.fraction;
			reset = sample.reset;
		}
		const detail = [
			!enabled ? "This provider is paused on the host." : undefined,
			expired || rejected ? "A saved sign-in may need to be renewed." : undefined,
			state?.status === "unavailable" ? "Live model discovery is unavailable." : undefined,
			fraction !== undefined
				? `Most-used recent limit: ${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%${
						reset !== undefined && Number.isFinite(reset) && reset < 8.64e15
							? ` (resets ${new Date(reset).toISOString()})`
							: ""
					}.`
				: undefined,
		]
			.filter(Boolean)
			.join(" ");
		providers.push({
			id,
			name: expose(authPolicyFor(id) ? providerDisplayName(id) : (methods.get(id)?.[0]?.name ?? id)) || id,
			connected,
			methods: credentialsAllowed
				? (methods.get(id) ?? [])
						.filter(method => visibleId(method.id))
						.map(method => ({
							id: method.id,
							name: expose(method.name) || method.id,
						}))
				: [],
			accounts: credentials.map(({ id: rowId, credential }, index) => {
				if (credential.type === "api_key") return { id: String(rowId), label: "Saved API key" };
				const email = credential.email ? expose(credential.email) : "";
				const org = credential.orgName ? expose(credential.orgName) : "";
				return { id: String(rowId), label: [email, org].filter(Boolean).join(" · ") || `Account ${index + 1}` };
			}),
			models: catalogModels
				.filter(model => visibleId(model.id))
				.map(model => ({
					id: model.id,
					name: expose(model.name) || model.id,
					tuningAvailable: tuningIds?.has(model.id) || undefined,
				})),
			key:
				credentialsAllowed &&
				source?.kind !== "config" &&
				supportsKey(id, (runtime.has(id) || !Object.hasOwn(providerEntries(), id)) && catalogModels.length !== 0),
			...(detail ? { detail } : {}),
		});
	}
	providers.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	const selected = resolveRoleModelFull(settings, "default", models, undefined).model;
	return {
		kind: "catalog",
		providers,
		...(selected && visibleId(selected.provider) && visibleId(selected.id)
			? { selected: { provider: selected.provider, model: selected.id } }
			: {}),
	};
}

function checkFailure(status: number | undefined, modelMissing = true): ProviderError {
	if (status === 401 || status === 403) return new ProviderError(NEEDS_AUTH);
	if (status === 404) {
		return new ProviderError(
			modelMissing ? MODEL_UNAVAILABLE : "The API root did not serve chat completions. Check the endpoint URL.",
		);
	}
	if (status === 429)
		return new ProviderError("The provider is rate limited or out of quota. Retry later or choose another account.");
	return new ProviderError(CONNECTION_FAILED);
}

/** Make a bounded real request through the registered transport without creating a conversation. */
async function checkModel(
	model: Model<Api>,
	options: SimpleStreamOptions & { signal: AbortSignal },
	customEndpoint = false,
): Promise<void> {
	options.signal.throwIfAborted();
	let result;
	try {
		result = await completeSimple(
			model,
			{
				systemPrompt: ["Connectivity check."],
				messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
			},
			{ ...options, maxTokens: 32, maxHttpAttempts: 1 },
		);
	} catch (error) {
		throw checkFailure(extractHttpStatusFromError(error), !customEndpoint);
	}
	options.signal.throwIfAborted();
	if (result.stopReason === "error" || result.stopReason === "aborted") {
		const status = result.errorStatus ?? extractHttpStatusFromError({ message: result.errorMessage });
		const modelMissing =
			!customEndpoint ||
			/\bmodel[_ -]not[_ -]found\b|\bmodel\b.{0,100}\bdoes not exist\b/i.test(result.errorMessage ?? "");
		throw checkFailure(status, modelMissing);
	}
}

async function saveCustomProvider(
	scope: ProviderScope,
	auth: AuthStorage,
	registry: ModelRegistry,
	action: Extract<ProviderAction, { op: "custom" }>,
	interaction: ProviderInteraction,
): Promise<void> {
	const { provider, model } = action;
	const key = action.key === undefined ? undefined : providerLiteralKey(action.key);
	if (!CUSTOM_ID.test(provider) || Object.hasOwn(Object.prototype, provider)) {
		throw new ProviderError("Use a provider name with lowercase letters, numbers, or hyphens.");
	}
	const url = URL.parse(action.baseUrl);
	if (
		!url ||
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		/[\x00-\x20\x7f\\?#]/u.test(action.baseUrl)
	) {
		throw new ProviderError("Enter an HTTP or HTTPS API root without a password, query, or fragment.");
	}
	if (key && !allowsKeyAt(url)) throw new ProviderError(KEY_NEEDS_HTTPS);
	if (!model.trim() || model !== model.trim() || model.length > 512)
		throw new ProviderError("Enter a valid model ID.");
	const file = registry.modelsConfigPath();
	const baseUrl = url.href.replace(/\/+$/u, "");
	const definition = { baseUrl, api: "openai-completions", auth: key ? "apiKey" : "none", models: [{ id: model }] };
	const checkUnused = () => {
		if (
			getProviderDefinition(provider) ||
			Object.hasOwn(providerEntries(), provider) ||
			registry.hasProvider(provider) ||
			auth.credentials.has(provider) ||
			auth.keys.source(provider) ||
			loginMethods(auth).some(method => (method.storeCredentialsAs ?? method.id) === provider)
		) {
			throw new ProviderError("This provider name is already in use. Choose a new name.");
		}
	};
	checkUnused();
	const probe = buildModel({
		id: model,
		name: model,
		provider,
		baseUrl,
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		contextWindow: null,
		maxTokens: null,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const endpoint = new URL(`${baseUrl}/chat/completions`).href;
	const fetchAtEndpoint: FetchImpl = (input, init) => {
		const target = input instanceof Request ? input.url : String(input);
		if (target !== endpoint) throw new ProviderError(CONNECTION_FAILED);
		return fetchWithoutRedirect(input, init);
	};
	const signal = AbortSignal.any([interaction.signal, AbortSignal.timeout(CHECK_TIMEOUT)]);
	await checkModel(probe, { apiKey: key ?? kNoAuth, fetch: fetchAtEndpoint, signal, cwd: scope.cwd }, true);
	const files = new CompanionSettingsFiles(scope.uid, scope.gid);
	const verify = () => {
		scope.verify();
		interaction.signal.throwIfAborted();
		if (!files.unchanged()) throw new ProviderError("Provider settings changed. Retry the setup.");
	};
	files.assertLockTarget(file);
	await withFileLock(
		file,
		async () => {
			verify();
			const doc = parseDocument(files.text(file) ?? "");
			const providers = doc.get("providers", true);
			if (
				doc.errors.length ||
				(doc.contents !== null && !isMap(doc.contents)) ||
				(doc.get("providers") != null && !isMap(providers))
			) {
				throw new ProviderError("The host's models file is invalid. Repair it before adding a provider.");
			}
			if (doc.hasIn(["providers", provider]))
				throw new ProviderError("This provider name is already in use. Choose a new name.");
			await auth.credentials.reload();
			checkUnused();
			if (!isMap(providers)) doc.set("providers", doc.createNode({}));
			doc.setIn(["providers", provider], definition);
			verify();
			const saved = key ? await auth.credentials.upsert(provider, { type: "api_key", source: "login", key }) : [];
			try {
				await writeFileAtomically(file, doc.toString(), 0o600, verify);
			} catch (error) {
				for (const row of saved) {
					if (row.credential.type === "api_key" && row.credential.key === key)
						await auth.credentials.removeById(provider, row.id);
				}
				throw error;
			}
		},
		{ signal: interaction.signal },
	);
}

/** Open the same profile registry and provider extensions used by the standalone model picker. */
export async function runProviderAction(
	scope: ProviderScope,
	action: ProviderAction,
	interaction: ProviderInteraction,
): Promise<ProviderCatalog | { kind: "done" }> {
	const verify = () => {
		interaction.signal.throwIfAborted();
		scope.verify();
	};
	verify();
	const settingsOptions = { agentDir: scope.profile, cwd: scope.cwd };
	const files = new CompanionSettingsFiles(scope.uid, scope.gid);
	files.directory(scope.profile);
	const modelsPath = path.join(scope.profile, "models.yml");
	// Do not follow a linked model config or load a non-file from the approved profile.
	files.text(modelsPath);
	const settings =
		action.op === "select"
			? await Settings.loadIsolated(settingsOptions)
			: await Settings.loadReadOnly(settingsOptions);
	verify();
	const auth = await discoverSessionAuthStorage(scope.profile, {
		settings,
		retryUnreachableBroker: false,
		onBrokerRetry: undefined,
	});
	const runtimeProviders = new Set<string>();
	const keylessDiscoveryOrigins = action.op === "list" && action.refresh ? new Set<string>() : undefined;
	if (action.op === "list") setCommandConfigValuesEnabled(false);
	try {
		verify();
		if (!files.unchanged()) throw new ProviderError("The host's models file changed. Retry the request.");
		const registry = new ModelRegistry(auth, modelsPath, {
			settings,
			fetch: keylessDiscoveryOrigins ? discoveryFetch(keylessDiscoveryOrigins) : fetchWithKey,
			autoDiscoverAccounts: false,
		});
		const tuningModels = action.op === "list" ? await startupTuningModels(registry) : undefined;
		verify();
		const { extensions, runtime } = await discoverAndLoadExtensions(
			cfgExtensions.get(settings),
			scope.cwd,
			new EventBus(),
			cfgDisabledExtensions.get(settings),
			{ includeAmbientHooks: false },
		);
		verify();
		const sources = new Set(extensions.map(extension => extension.path));
		registry.syncExtensionSources([...sources]);
		registry.clearSourceRegistrations(sources);
		for (const { name, config, sourceId } of runtime.pendingProviderRegistrations) {
			try {
				const { fetchDynamicModels, discoverModels } = config;
				const safeConfig: ProviderConfigInput =
					fetchDynamicModels || discoverModels
						? {
								...config,
								fetchDynamicModels:
									fetchDynamicModels &&
									(key => {
										if (
											key &&
											((config.baseUrl && !allowsKeyAtBaseUrl(config.baseUrl)) ||
												!allowsProviderCredentials(registry, name))
										) {
											throw new ProviderError(KEY_NEEDS_HTTPS);
										}
										return fetchDynamicModels(key);
									}),
								discoverModels:
									discoverModels &&
									(context => {
										if (
											context.accounts.length &&
											((context.baseUrl && !allowsKeyAtBaseUrl(context.baseUrl)) ||
												!allowsProviderCredentials(registry, name))
										) {
											throw new ProviderError(KEY_NEEDS_HTTPS);
										}
										return discoverModels(context);
									}),
							}
						: config;
				registry.registerProvider(name, safeConfig, sourceId);
				runtimeProviders.add(name);
			} catch {
				// One broken extension provider must not hide the rest of the registry.
			}
		}
		runtime.pendingProviderRegistrations = [];
		const { signal } = interaction;
		switch (action.op) {
			case "list": {
				if (keylessDiscoveryOrigins) {
					for (const provider of registry.getDiscoverableProviders()) {
						const baseUrl = registry.getProviderBaseUrl(provider);
						const url = baseUrl && URL.parse(baseUrl);
						const origin = url && !allowsKeyAt(url) ? keylessDiscoveryOrigin(url) : undefined;
						if (
							!origin ||
							auth.keys.source(provider) !== undefined ||
							auth.credentials.has(provider) ||
							(await registry.getApiKeyForProvider(provider)) !== kNoAuth ||
							(await registry.getProviderHeaders(provider)) !== undefined
						) {
							continue;
						}
						keylessDiscoveryOrigins.add(origin);
					}
					verify();
					if (!files.unchanged()) throw new ProviderError("The host's models file changed. Retry the request.");
				}
				await registry.refresh(action.refresh ? "online" : "offline");
				verify();
				return catalog(auth, registry, settings, runtimeProviders, tuningModels);
			}
			case "login": {
				const method = loginMethods(auth).find(
					method => method.id === action.method && (method.storeCredentialsAs ?? method.id) === action.provider,
				);
				if (!method || cfgDisabledProviders.get(settings).includes(action.provider)) {
					throw new ProviderError("This sign-in method is not available for the provider.");
				}
				if (!allowsProviderCredentials(registry, action.provider)) throw new ProviderError(KEY_NEEDS_HTTPS);
				const pending = new AuthStorage(await SqliteAuthCredentialStore.open(":memory:", { encrypt: false }));
				try {
					const controller = providerLoginController(method.id, interaction);
					let identity;
					try {
						identity = await pending.oauth.login(method.id, { ...controller, fetch: fetchWithKey });
					} catch (error) {
						if (error instanceof ProviderError) throw error;
						if (controller.signal?.aborted && !signal.aborted)
							throw new ProviderError("Sign-in timed out. Start it again.");
						throw new ProviderError("Sign-in did not complete. Check the request in your browser and try again.");
					}
					verify();
					controller.signal?.throwIfAborted();
					const credential = pending.credentials.get(action.provider);
					if (!identity || !credential || identity.accessOff)
						throw new ProviderError("No usable sign-in was granted. Try again or choose another method.");
					if (credential.type === "api_key") credential.key = providerLiteralKey(credential.key);
					await auth.credentials.reload();
					verify();
					controller.signal?.throwIfAborted();
					if (!files.unchanged()) throw new ProviderError("The host's models file changed. Retry the request.");
					// The ordinary OAuth upsert preserves other OAuth accounts but retires
					// the provider's saved API key. Keep it available as a separate login.
					const previousKey =
						credential.type === "oauth"
							? auth.credentials.list(action.provider).find(row => row.credential.type === "api_key")?.credential
							: undefined;
					await auth.credentials.upsert(action.provider, credential);
					if (previousKey) await auth.credentials.upsert(action.provider, previousKey);
				} finally {
					pending.close();
				}
				break;
			}
			case "key": {
				const provider = action.provider;
				const key = providerLiteralKey(action.key);
				if (auth.keys.source(provider)?.kind === "config") {
					throw new ProviderError("The host configuration supplies this provider's key. Change it on the host.");
				}
				const providerModels = registry.getProviderModels(provider);
				const models = providerModels.filter(isChat);
				if (
					cfgDisabledProviders.get(settings).includes(provider) ||
					!supportsKey(
						provider,
						models.length !== 0 &&
							(runtimeProviders.has(provider) || !Object.hasOwn(providerEntries(), provider)),
					)
				) {
					throw new ProviderError("This provider does not accept a pasted API key.");
				}
				if (!allowsProviderCredentials(registry, provider, providerModels))
					throw new ProviderError(KEY_NEEDS_HTTPS);
				const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT)]);
				const policy = authPolicyFor(provider)?.login;
				let verifiedKey = key;
				if (policy?.kind === "api-key" && policy.validate) {
					try {
						verifiedKey = await createApiKeyLogin(
							policy,
							provider,
						)({
							onPrompt: async () => key,
							signal: probeSignal,
							fetch: fetchWithKey,
						});
					} catch (error) {
						if (error instanceof ProviderError) throw error;
						throw checkFailure(extractHttpStatusFromError(error));
					}
				} else {
					const model = models.find(model => model.id === DEFAULT_MODEL_PER_PROVIDER[provider]) ?? models[0];
					if (!model)
						throw new ProviderError(
							"No model is available to test this key. Use the provider's sign-in method instead.",
						);
					// A host-configured Authorization header must not stand in for the key we test.
					await checkModel(
						{ ...model, resolveHeaders: undefined },
						{
							apiKey: key,
							fetch: fetchWithKey,
							signal: probeSignal,
							cwd: scope.cwd,
						},
					);
				}
				verify();
				probeSignal.throwIfAborted();
				if (!files.unchanged()) throw new ProviderError("The host's models file changed. Retry the request.");
				await auth.credentials.upsert(provider, {
					type: "api_key",
					key: providerLiteralKey(verifiedKey),
					source: "login",
				});
				break;
			}
			case "custom":
				await saveCustomProvider(scope, auth, registry, action, interaction);
				break;
			case "select":
			case "test": {
				await registry.refreshDiscoverableProviders([action.provider], "offline");
				verify();
				const current =
					action.op === "test"
						? resolveRoleModelFull(settings, "default", registry.getAll().filter(isChat), undefined)
						: undefined;
				const model = current ? current.model : registry.find(action.provider, action.model);
				if (current && (model?.provider !== action.provider || model.id !== action.model)) {
					throw new ProviderError("The host's default model changed. Refresh the list and try again.");
				}
				if (!model || !isChat(model)) throw new ProviderError(MODEL_UNAVAILABLE);
				const requestedEffort = action.op === "select" ? action.effort : undefined;
				const effort =
					requestedEffort === undefined
						? undefined
						: parseThinkingSuffix(requestedEffort, MAX_THINKING_SUFFIX_OPTIONS);
				if (
					requestedEffort &&
					(!effort ||
						(effort !== AUTO_THINKING &&
							effort !== "off" &&
							effort !== "inherit" &&
							!getSupportedEfforts(model).some(item => item === effort)))
				) {
					throw new ProviderError("This model does not support that reasoning setting.");
				}
				const level = concreteThinkingLevel(current ? current.thinkingLevel : effort);
				const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT)]);
				// Try the same credential as a regular turn, but do not let a setup
				// probe invalidate or rotate other stored accounts on failure.
				const authForModel = await registry.getApiKeyWithCredentialForProvider(model.provider, undefined, {
					modelId: model.id,
					baseUrl: model.baseUrl,
					signal: probeSignal,
				});
				if (!authForModel && !getProviderDefinition(model.provider)?.allowsMissingApiKey) {
					throw new ProviderError(NEEDS_AUTH);
				}
				const withCredentials =
					authForModel?.apiKey !== kNoAuth ||
					model.resolveHeaders !== undefined ||
					(model.headers !== undefined && Object.keys(model.headers).length > 0);
				if (withCredentials && model.baseUrl && !allowsKeyAtBaseUrl(model.baseUrl)) {
					throw new ProviderError(KEY_NEEDS_HTTPS);
				}
				await checkModel(model.preferWebsockets ? { ...model, preferWebsockets: false } : model, {
					apiKey: authForModel?.apiKey,
					oauthIdentity: authForModel?.oauthIdentity,
					fetch: withCredentials ? fetchWithKey : fetchWithoutKey,
					signal: probeSignal,
					cwd: scope.cwd,
					disableReasoning: shouldDisableReasoning(level) || undefined,
					reasoning: toReasoningEffort(level),
				});
				verify();
				if (action.op === "test") break;
				const selector = formatModelSelectorValue(`${model.provider}/${model.id}`, effort);
				settings.setModelRole("default", selector);
				await settings.flush();
				verify();
				const saved = await Settings.loadReadOnly(settingsOptions);
				if (saved.getGlobalModelRole("default") !== selector) {
					throw new ProviderError("The tested model worked, but the host could not save it as the default.");
				}
				break;
			}
			case "logout": {
				await auth.credentials.reload();
				const row = auth.credentials.list(action.provider).find(row => String(row.id) === action.account);
				if (!row) throw new ProviderError("This account is no longer connected.");
				verify();
				const result = await auth.oauth.signOut(action.provider, row.id, { signal });
				if (!result.removed) throw new ProviderError("This account is no longer connected.");
				if (result.signOutError)
					throw new ProviderError(
						"The account was removed from the host, but the provider did not confirm revocation.",
					);
				break;
			}
		}
		return { kind: "done" };
	} finally {
		if (action.op === "list") setCommandConfigValuesEnabled(true);
		auth.close();
	}
}
