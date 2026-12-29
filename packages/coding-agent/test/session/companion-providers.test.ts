import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { parseDocument } from "yaml";
import { providerAuthorizationUrl } from "../../src/session/companion-provider-oauth";
import {
	type ProviderAction,
	type ProviderCatalog,
	type ProviderChallenge,
	serveCompanionProviders,
} from "../../src/session/companion-providers";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
const HEADER = "ARBALEST-PROVIDERS/1\n";
const CANARY = "fixture-credential-kept-private-85n7";
const PROVIDER = "fixture-provider";
const MODEL = "fixture-model";

type Result = ProviderCatalog | { kind: "done" } | { kind: "error"; message: string };

interface Fixture {
	root: string;
	profile: string;
	env: Record<string, string | undefined>;
}

async function profileFixture(): Promise<Fixture> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-provider-test-")));
	const home = path.join(root, "home");
	const profile = path.join(root, "profile");
	await Promise.all([fs.mkdir(home, { mode: 0o700 }), fs.mkdir(profile, { mode: 0o700 })]);
	const stat = await fs.stat(profile, { bigint: true });
	const identity = `${stat.dev}:${stat.ino}`;
	const env = {
		HOME: home,
		PATH: process.env.PATH,
		PI_CODING_AGENT_DIR: profile,
		OMP_COMPANION_MANAGED_PROFILE: profile,
		OMP_COMPANION_MANAGED_CWD: profile,
		OMP_COMPANION_MANAGED_CONTEXT: `${identity}:${identity}`,
	};
	return { root, profile, env };
}

async function request(fixture: Fixture, action?: ProviderAction): Promise<Result | undefined> {
	const child = Bun.spawn([process.execPath, "--no-env-file", CLI, "--companion-lifecycle", "providers"], {
		cwd: fixture.profile,
		env: fixture.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(5_000),
	});
	const reader = child.stdout.getReader();
	const stderr = new Response(child.stderr).text();
	try {
		const decoder = new TextDecoder();
		let data = "";
		while (!data.includes("\n")) {
			const chunk = await reader.read();
			if (chunk.done) throw new Error("The provider capability probe did not respond");
			data += decoder.decode(chunk.value, { stream: true });
		}
		expect(data).toBe(HEADER);
		if (action) child.stdin.write(`${JSON.stringify(action)}\n`);
		else await child.stdin.end();
		data = "";
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			data += decoder.decode(chunk.value, { stream: true });
			if (data.includes("\n")) break;
		}
		if (action) await child.stdin.end();
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			data += decoder.decode(chunk.value, { stream: true });
		}
		data += decoder.decode();
		expect(data + (await stderr)).not.toContain(CANARY);
		expect(await child.exited).toBe(0);
		if (!action) {
			expect(data).toBe("");
			return;
		}
		const [line, end] = data.split("\n");
		expect(end).toBe("");
		return JSON.parse(line) as Result;
	} finally {
		if (child.exitCode === null) child.kill();
		await child.exited;
		reader.releaseLock();
	}
}

function fixtureProvider(result: Result | undefined) {
	if (result?.kind !== "catalog") throw new Error("No provider catalog");
	return result.providers.find(row => row.id === PROVIDER);
}

function chatReply(): Response {
	const chunk = {
		id: "check",
		object: "chat.completion.chunk",
		created: 1,
		model: MODEL,
		choices: [{ index: 0, delta: { content: "pong" }, finish_reason: "stop" }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("managed provider setup", () => {
	it("does not open the profile for discovery until an approved request arrives", async () => {
		const fixture = await profileFixture();
		try {
			await request(fixture);
			expect(await fs.readdir(fixture.profile)).toEqual([]);
			fixture.env.OMP_COMPANION_MANAGED_CONTEXT = "0:0:0:0";
			expect((await request(fixture, { op: "list" }))?.kind).toBe("error");
			expect(await fs.readdir(fixture.profile)).toEqual([]);
		} finally {
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	});

	it("hides credentials and removes only the chosen saved account", async () => {
		const fixture = await profileFixture();
		try {
			const db = path.join(fixture.profile, "agent.db");
			const auth = new AuthStorage(await SqliteAuthCredentialStore.open(db, { encrypt: false }));
			try {
				for (const name of ["first", "second"]) {
					await auth.credentials.upsert(PROVIDER, {
						type: "oauth",
						accountId: name,
						email: `${name}@example.test`,
						access: `${CANARY}-${name}-access`,
						refresh: `${CANARY}-${name}-refresh`,
						expires: name === "first" ? 1 : Date.now() + 3600_000,
					});
				}
			} finally {
				auth.close();
			}
			const original = fixtureProvider(await request(fixture, { op: "list" }));
			expect(original?.detail).toContain("renewed");
			const first = original?.accounts.find(account => account.label === "first@example.test");
			const second = original?.accounts.find(account => account.label === "second@example.test");
			if (!first || !second) throw new Error("Missing fixture accounts");
			expect((await request(fixture, { op: "logout", provider: PROVIDER, account: first.id }))?.kind).toBe("done");
			const current = fixtureProvider(await request(fixture, { op: "list" }));
			expect(current?.accounts).toEqual([second]);
		} finally {
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 15_000);

	it("lists a signed-in extension provider for setup but not for protected tuning", async () => {
		const fixture = await profileFixture();
		try {
			const extension = path.join(fixture.profile, "extensions", "provider-fixture.ts");
			await Bun.write(
				extension,
				`export default pi => pi.registerProvider(${JSON.stringify(PROVIDER)}, {
				baseUrl: "https://example.invalid/v1",
				api: "openai-completions",
				models: [{ id: "fixture-model", name: "Fixture Model", input: ["text"] }],
				oauth: { name: "Fixture Login", login: async () => { throw new Error(${JSON.stringify(CANARY)}); } },
			});`,
			);
			const auth = new AuthStorage(
				await SqliteAuthCredentialStore.open(path.join(fixture.profile, "agent.db"), { encrypt: false }),
			);
			try {
				await auth.credentials.upsert(PROVIDER, { type: "api_key", source: "login", key: CANARY });
			} finally {
				auth.close();
			}
			const installed = fixtureProvider(await request(fixture, { op: "list" }));
			expect(installed).toMatchObject({
				connected: true,
				methods: [{ id: PROVIDER, name: "Fixture Login" }],
			});
			expect(installed?.models).toEqual([{ id: MODEL, name: "Fixture Model" }]);
			expect(await request(fixture, { op: "login", provider: PROVIDER, method: "openai-codex" })).toMatchObject({
				kind: "error",
				message: expect.stringContaining("method"),
			});
			expect((await request(fixture, { op: "login", provider: PROVIDER, method: PROVIDER }))?.kind).toBe("error");
			await fs.unlink(extension);
			expect(fixtureProvider(await request(fixture, { op: "list" }))).toMatchObject({ methods: [], models: [] });
		} finally {
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 15_000);

	it("does not save a rejected key or a failed model selection; persists a working keyless default", async () => {
		const fixture = await profileFixture();
		let reject = 401;
		let seenAuth: string | null | undefined;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
				seenAuth = req.headers.get("authorization");
				if (reject)
					return Response.json(
						{ error: { message: `${CANARY}: rejected synthetic request` } },
						{ status: reject },
					);
				return chatReply();
			},
		});
		try {
			const baseUrl = `${server.url.origin}/v1`;
			const setup = { op: "custom", provider: PROVIDER, baseUrl, model: "fixture-model" } as const;
			const refused = await request(fixture, { ...setup, key: CANARY });
			expect(refused).toMatchObject({ kind: "error", message: expect.stringContaining("credentials") });
			expect(seenAuth).toBe(`Bearer ${CANARY}`);
			expect(await Bun.file(path.join(fixture.profile, "models.yml")).exists()).toBeFalse();
			reject = 0;
			expect((await request(fixture, setup))?.kind).toBe("done");
			expect(seenAuth).not.toBe(`Bearer ${CANARY}`);
			expect(fixtureProvider(await request(fixture, { op: "list" }))).toMatchObject({
				connected: true,
				accounts: [],
				models: [{ id: MODEL, tuningAvailable: true }],
			});
			const select = { op: "select", provider: PROVIDER, model: "fixture-model" } as const;
			reject = 404;
			expect(await request(fixture, select)).toMatchObject({
				kind: "error",
				message: expect.stringContaining("model"),
			});
			const unchanged = await request(fixture, { op: "list" });
			expect(unchanged?.kind === "catalog" && unchanged.selected).toBeUndefined();
			reject = 0;
			expect((await request(fixture, select))?.kind).toBe("done");
			expect(await request(fixture, { op: "list" })).toMatchObject({
				selected: { provider: PROVIDER, model: "fixture-model" },
			});
		} finally {
			server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 15_000);

	it("reloads a keyed custom provider and tests its current default without rewriting the selector", async () => {
		const fixture = await profileFixture();
		let seenAuth: string | null = null;
		let seenEffort: unknown;
		let redirect = false;
		let followedRedirect = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const pathname = new URL(req.url).pathname;
				if (pathname === "/redirected") {
					followedRedirect = true;
					return chatReply();
				}
				if (pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
				seenAuth = req.headers.get("authorization");
				if (seenAuth !== `Bearer ${CANARY}`) return new Response(null, { status: 401 });
				if (redirect) return new Response(null, { status: 307, headers: { location: "/redirected" } });
				const payload: unknown = await req.json();
				if (payload && typeof payload === "object" && "reasoning_effort" in payload) {
					seenEffort = payload.reasoning_effort;
				}
				return chatReply();
			},
		});
		try {
			const baseUrl = `${server.url.origin}/v1`;
			const modelsFile = path.join(fixture.profile, "models.yml");
			const settingsFile = path.join(fixture.profile, "config.yml");
			const select = { op: "select", provider: PROVIDER, model: MODEL } as const;
			const testCurrent = { op: "test", provider: PROVIDER, model: MODEL } as const;
			expect(await request(fixture, { ...select, op: "custom", baseUrl, key: CANARY })).toEqual({ kind: "done" });

			const yaml = await Bun.file(modelsFile).text();
			expect(yaml).not.toContain(CANARY);
			expect(fixtureProvider(await request(fixture, { op: "list" }))).toMatchObject({
				connected: true,
				accounts: [{ label: "Saved API key" }],
				models: [{ id: MODEL, tuningAvailable: true }],
			});
			seenAuth = null;
			expect(await request(fixture, select)).toEqual({ kind: "done" });
			expect<string | null>(seenAuth).toBe(`Bearer ${CANARY}`);
			expect(await request(fixture, { op: "list" })).toMatchObject({
				selected: { provider: PROVIDER, model: MODEL },
			});

			const models = parseDocument(yaml);
			models.setIn(["providers", PROVIDER, "models", 0, "reasoning"], true);
			models.setIn(["providers", PROVIDER, "compat"], { supportsReasoningEffort: true });
			await Bun.write(modelsFile, models.toString());
			for (const selector of [`${PROVIDER}/${MODEL}:high`, `${PROVIDER}/missing, @fixture`]) {
				const settings = `modelRoles:\n  default: ${selector}\n  fixture: ${PROVIDER}/${MODEL}:high\n`;
				await Bun.write(settingsFile, settings);
				seenEffort = undefined;
				expect(await request(fixture, testCurrent)).toEqual({ kind: "done" });
				expect(seenEffort).toBe("high");
				expect(await Bun.file(settingsFile).text()).toBe(settings);
			}

			const override = { ...testCurrent, effort: "off" };
			expect(await request(fixture, override)).toMatchObject({
				kind: "error",
				message: expect.stringContaining("Invalid provider setup request"),
			});

			redirect = true;
			expect((await request(fixture, testCurrent))?.kind).toBe("error");
			expect(followedRedirect).toBeFalse();
		} finally {
			server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 25_000);

	it("rejects a stale test request without probing or replacing the host's newer default", async () => {
		const fixture = await profileFixture();
		const otherModel = `${MODEL}-other`;
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				requests++;
				return chatReply();
			},
		});
		try {
			const settingsFile = path.join(fixture.profile, "config.yml");
			await Bun.write(
				path.join(fixture.profile, "models.yml"),
				`providers:
  ${PROVIDER}:
    baseUrl: ${server.url.origin}/v1
    api: openai-completions
    auth: none
    models:
      - id: ${MODEL}
      - id: ${otherModel}
        reasoning: true
`,
			);
			await Bun.write(settingsFile, `modelRoles:\n  default: ${PROVIDER}/${MODEL}\n`);
			expect(await request(fixture, { op: "list" })).toMatchObject({
				selected: { provider: PROVIDER, model: MODEL },
			});

			const newerSettings = `modelRoles:\n  default: ${PROVIDER}/${otherModel}:high\n`;
			await Bun.write(settingsFile, newerSettings);
			const testCurrent = { op: "test", provider: PROVIDER, model: MODEL } as const;
			expect(await request(fixture, testCurrent)).toMatchObject({
				kind: "error",
				message: expect.stringContaining("default model changed"),
			});
			expect(requests).toBe(0);
			expect(await Bun.file(settingsFile).text()).toBe(newerSettings);
			expect(await request(fixture, { op: "list" })).toMatchObject({
				selected: { provider: PROVIDER, model: otherModel },
			});
		} finally {
			server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 15_000);

	it("does not sign in or send an existing credential to a non-loopback HTTP provider", async () => {
		const fixture = await profileFixture();
		let requests = 0;
		const proxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				requests++;
				return chatReply();
			},
		});
		try {
			fixture.env.PI_PROXY = proxy.url.origin;
			fixture.env.HTTP_PROXY = proxy.url.origin;
			await Bun.write(
				path.join(fixture.profile, "extensions", "provider-fixture.ts"),
				`export default pi => pi.registerProvider(${JSON.stringify(PROVIDER)}, {
					baseUrl: "http://provider.example.invalid/v1",
					api: "openai-completions",
					models: [{ id: ${JSON.stringify(MODEL)}, input: ["text"] }],
					oauth: { name: "Fixture Login", login: async () => ${JSON.stringify(CANARY)} },
				});`,
			);
			expect(await request(fixture, { op: "login", provider: PROVIDER, method: PROVIDER })).toMatchObject({
				kind: "error",
				message: expect.stringContaining("HTTPS"),
			});
			expect(fixtureProvider(await request(fixture, { op: "list" }))).toMatchObject({
				methods: [],
				accounts: [],
			});

			const auth = new AuthStorage(
				await SqliteAuthCredentialStore.open(path.join(fixture.profile, "agent.db"), { encrypt: false }),
			);
			try {
				await auth.credentials.upsert(PROVIDER, { type: "api_key", source: "login", key: CANARY });
			} finally {
				auth.close();
			}
			expect(await request(fixture, { op: "select", provider: PROVIDER, model: MODEL })).toMatchObject({
				kind: "error",
				message: expect.stringContaining("HTTPS"),
			});
			expect(requests).toBe(0);
		} finally {
			proxy.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 15_000);

	it.each(["keyless", "saved credential", "configured header"] as const)(
		"refreshes non-loopback HTTP discovery only without credentials: %s",
		async authType => {
			const fixture = await profileFixture();
			const seen: string[] = [];
			let redirect = false;
			let sentCredentials = false;
			const proxy = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(req) {
					const { hostname, pathname } = new URL(req.url);
					if (hostname !== "provider.example.invalid") return new Response(null, { status: 502 });
					seen.push(pathname);
					if (req.headers.has("authorization") || req.headers.has("x-private-token")) {
						sentCredentials = true;
						return new Response(null, { status: 401 });
					}
					if (pathname === "/other/v1/models") return Response.json({ data: [{ id: MODEL }] });
					if (pathname === "/v1/models") {
						if (redirect) return new Response(null, { status: 307, headers: { location: "/redirected" } });
						return Response.json({ data: [{ id: MODEL }] });
					}
					if (pathname === "/v1/chat/completions") return chatReply();
					return new Response(null, { status: 404 });
				},
			});
			try {
				fixture.env.PI_PROXY = proxy.url.origin;
				fixture.env.HTTP_PROXY = proxy.url.origin;
				fixture.env.HTTPS_PROXY = proxy.url.origin;
				// The header-bearing provider must stay blocked even when another provider permits traffic to this origin.
				const sharedOrigin =
					authType === "configured header"
						? `    headers:
      X-Private-Token: ${CANARY}
  other-provider:
    baseUrl: http://provider.example.invalid/other/v1
    api: openai-completions
    auth: none
    discovery:
      type: openai-models-list
`
						: "";
				await Bun.write(
					path.join(fixture.profile, "models.yml"),
					`providers:
  ${PROVIDER}:
    baseUrl: http://provider.example.invalid/v1
    api: openai-completions
    auth: none
    discovery:
      type: openai-models-list
${sharedOrigin}`,
				);
				if (authType === "saved credential") {
					const auth = new AuthStorage(
						await SqliteAuthCredentialStore.open(path.join(fixture.profile, "agent.db"), { encrypt: false }),
					);
					try {
						await auth.credentials.upsert(PROVIDER, { type: "api_key", source: "login", key: CANARY });
					} finally {
						auth.close();
					}
				}
				if (authType === "keyless") {
					expect(fixtureProvider(await request(fixture, { op: "list" }))?.models).toEqual([]);
					expect(seen).toEqual([]);
				}
				const refreshed = fixtureProvider(await request(fixture, { op: "list", refresh: true }));
				expect(sentCredentials).toBeFalse();
				if (authType !== "keyless") {
					expect(refreshed?.models).toEqual([]);
					expect(seen).not.toContain("/v1/models");
					if (authType === "configured header") expect(seen).toContain("/other/v1/models");
					return;
				}
				expect(refreshed?.models.map(model => model.id)).toEqual([MODEL]);
				expect(seen).toContain("/v1/models");

				seen.length = 0;
				expect(fixtureProvider(await request(fixture, { op: "list" }))?.models).toMatchObject([
					{ id: MODEL, tuningAvailable: true },
				]);
				expect(seen).toEqual([]);
				expect(await request(fixture, { op: "select", provider: PROVIDER, model: MODEL })).toEqual({
					kind: "done",
				});
				expect(seen).toContain("/v1/chat/completions");

				redirect = true;
				seen.length = 0;
				await request(fixture, { op: "list", refresh: true });
				expect(seen).toContain("/v1/models");
				expect(seen).not.toContain("/redirected");
			} finally {
				proxy.stop(true);
				await fs.rm(fixture.root, { recursive: true, force: true });
			}
		},
		15_000,
	);

	it("does not add a key to a saved non-loopback HTTP endpoint", async () => {
		const fixture = await profileFixture();
		try {
			await Bun.write(
				path.join(fixture.profile, "models.yml"),
				`providers:
  ${PROVIDER}:
    baseUrl: http://provider.example.invalid/v1
    api: openai-completions
    auth: none
    models:
      - id: fixture-model
`,
			);
			const result = await request(fixture, { op: "list" });
			expect(fixtureProvider(result)).toMatchObject({ key: false, connected: true });
			expect(await request(fixture, { op: "key", provider: PROVIDER, key: CANARY })).toMatchObject({
				kind: "error",
				message: expect.stringContaining("HTTPS"),
			});
		} finally {
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 10_000);

	it("does not forward spoofed login addresses or login credentials in URL parameters", () => {
		const url = "https://auth.openai.com/codex/device";
		expect(providerAuthorizationUrl("openai-codex-device", url)).toBe(url);
		expect(providerAuthorizationUrl("openai-codex-device", `${url}?access_token=${CANARY}`)).toBeUndefined();
		expect(
			providerAuthorizationUrl("openai-codex-device", "https://auth.openai.com@attacker.test/codex/device"),
		).toBeUndefined();
		expect(providerAuthorizationUrl("openai-codex", "https://accounts.google.com/o/oauth2/v2/auth")).toBeUndefined();
	});

	it("cancels an outstanding secret prompt on EOF without returning provider error text", async () => {
		const input = new TransformStream<Uint8Array, Uint8Array>();
		const stdin = input.writable.getWriter();
		const encoder = new TextEncoder();
		const challenge = Promise.withResolvers<ProviderChallenge>();
		const stopped = Promise.withResolvers<void>();
		let output = "";
		const exchange = serveCompanionProviders(
			input.readable,
			line => {
				output += line;
				if (line === HEADER) return;
				const event = JSON.parse(line) as ProviderChallenge;
				if (event.kind === "challenge") challenge.resolve(event);
			},
			async (_action, interaction) => {
				try {
					await interaction.ask("Paste the callback address.", true);
				} finally {
					stopped.resolve();
				}
				throw new Error(CANARY);
			},
		);
		await stdin.write(encoder.encode('{"op":"login","provider":"openai-codex","method":"openai-codex"}\n'));
		expect(await challenge.promise).toMatchObject({ input: true, secret: true });
		await stdin.close();
		await Promise.all([exchange, stopped.promise]);
		expect(output).toContain('"kind":"error"');
		expect(output).not.toContain(CANARY);
	});
});
