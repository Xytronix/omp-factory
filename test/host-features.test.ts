/**
 * Account choice, credits, roster, limits and errors through omp's own registry and credential store. Factory is a
 * recording stub and every login is made up. What an omp lacks the hook for is checked to stay off without an error.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as hostOAuth from "@oh-my-pi/pi-ai/oauth";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import * as catalogTypes from "@oh-my-pi/pi-catalog/types";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { clampProviderContextImageBytes } from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { PROVIDER_ID } from "../src/constants";
import { listPrice, toModelConfig } from "../src/discovery";
import { registerFactoryDroidProvider, resetMissingFeaturesForTest } from "../src/provider";
import { FACTORY_DROID_REGISTRY, registryModel } from "../src/registry/registry";
import { streamFactoryDroid } from "../src/transport/stream";
import { factoryModel, workosJwt } from "./helpers";

const HOUR = 3_600_000;
type Pool = { fiveHour: number; weekly?: number };
let used: Record<string, { standard: Pool; core: Pool; extra?: number }> = {};
let blocked: string[] = [];
let logged: string[] = [];
let dir = "";
let storage: AuthStorage;
let registry: ModelRegistry;
let sessionStart: ((event: unknown, ctx: unknown) => void) | undefined;
const realFetch = globalThis.fetch;

const factory = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = String(input instanceof Request ? input.url : input);
	const token = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
	const { sub } = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString() || "{}") as { sub?: string };
	if (url.endsWith("/api/billing/limits")) {
		const account = used[sub ?? ""];
		if (!account) return new Response("", { status: 500 });
		const pool = ({ fiveHour, weekly = 0 }: Pool) => ({
			fiveHour: { usedPercent: fiveHour, windowEnd: new Date(Date.now() + 5 * HOUR).toISOString() },
			weekly: { usedPercent: weekly, windowEnd: new Date(Date.now() + 100 * HOUR).toISOString() },
		});
		return Response.json({
			limits: { standard: pool(account.standard), core: pool(account.core) },
			extraUsageBalanceCents: account.extra ?? 0,
		});
	}
	if (url.endsWith("/api/feature-flags")) return Response.json({ flags: {} });
	if (url.endsWith("/api/organization/managed-settings")) {
		return Response.json({ settings: { modelPolicy: { blockedModelIds: blocked } } });
	}
	throw new Error(`unexpected request ${url}`);
}) as typeof fetch;

const login = (sub: string, orgId = "org-1") => ({
	type: "oauth" as const,
	access: workosJwt({ sub, external_org_id: orgId }),
	refresh: `refresh-${sub}`,
	expires: Date.now() + 24 * HOUR,
	accountId: sub,
	email: `${sub}@example.test`,
	orgId,
});

function register(): void {
	registerFactoryDroidProvider(
		{
			logger: { warn() {}, info: (message: string) => logged.push(message) },
			on: (event: string, handler: typeof sessionStart) => {
				if (event === "session_start") sessionStart = handler;
			},
			registerProvider: (name: string, config: Parameters<ExtensionAPI["registerProvider"]>[1]) =>
				registry.registerProvider(name, config, "omp-factory-test"),
		} as unknown as ExtensionAPI,
		false,
	);
}

beforeEach(async () => {
	used = {};
	blocked = [];
	logged = [];
	globalThis.fetch = factory;
	resetMissingFeaturesForTest();
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-factory-features-"));
	storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "auth.db")));
	registry = new ModelRegistry(storage, path.join(dir, "models.yml"), { cacheDbPath: path.join(dir, "models.db") });
	register();
});
afterEach(() => {
	setSystemTime();
	registry.unregisterProvider(PROVIDER_ID);
	storage.close();
	globalThis.fetch = realFetch;
	fs.rmSync(dir, { recursive: true, force: true });
});

const ranks = () => "rankingFor" in storage.usage;
const rows = () => registry.getAll().filter(model => model.provider === PROVIDER_ID);

describe("account choice", () => {
	const pick = async (session: string, modelId: string) => {
		const key = JSON.parse((await storage.keys.get(PROVIDER_ID, session, { modelId }))!) as { token: string };
		return JSON.parse(Buffer.from(key.token.split(".")[1]!, "base64url").toString()).sub as string;
	};
	const CORE = "kimi-k3";
	const STANDARD = "claude-opus-5-5";

	it("serves each model from the account whose own pool has credits left", async () => {
		if (!ranks()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a"), login("b")]);
		used = {
			a: { standard: { fiveHour: 5 }, core: { fiveHour: 100 }, extra: 5000 },
			b: { standard: { fiveHour: 100 }, core: { fiveHour: 5 } },
		};
		for (let i = 0; i < 6; i++) {
			expect(await pick(`core-${i}`, CORE)).toBe("b");
			expect(await pick(`standard-${i}`, STANDARD)).toBe("a");
		}
	});

	it("a refused Core model blocks Core on that account and leaves Standard serving", async () => {
		if (!ranks()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a"), login("b")]);
		used = {
			a: { standard: { fiveHour: 10 }, core: { fiveHour: 0 } },
			b: { standard: { fiveHour: 60 }, core: { fiveHour: 60 } },
		};
		expect(await pick("one", CORE)).toBe("a");
		await storage.limits.markReached(PROVIDER_ID, "one", { modelId: CORE, retryAfterMs: 5 * HOUR, providerTimed: true });
		expect(await pick("two", "glm-5.3")).toBe("b");
		expect(await pick("three", STANDARD)).toBe("a");
	});

	it("keeps Core blocked while Standard is spent, although Factory reports Core as unused", async () => {
		if (!ranks()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a"), login("b")]);
		used = {
			a: { standard: { fiveHour: 10 }, core: { fiveHour: 0 } },
			b: { standard: { fiveHour: 60 }, core: { fiveHour: 60 } },
		};
		expect(await pick("one", CORE)).toBe("a");
		await storage.limits.markReached(PROVIDER_ID, "one", { modelId: CORE, retryAfterMs: 5 * HOUR, providerTimed: true });
		used.a!.standard.fiveHour = 100;
		// omp trusts a report over a block only once the block is some minutes old.
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await storage.usage.reports({ provider: PROVIDER_ID });
		expect(await pick("two", CORE)).toBe("b");
		used.a!.standard.fiveHour = 10;
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await storage.usage.reports({ provider: PROVIDER_ID });
		expect(await pick("three", CORE)).toBe("a");
	});
});

describe("logins and models", () => {
	it("keeps one user's logins of two organizations where omp can tell them apart", async () => {
		await storage.credentials.upsert(PROVIDER_ID, login("a", "org-1"));
		await storage.credentials.upsert(PROVIDER_ID, login("a", "org-2"));
		// The rules of a built-in provider of this id say it themselves.
		const tellsApart = "usesOrgScopedIdentity" in hostOAuth || getProviderDefinition(PROVIDER_ID) !== undefined;
		expect(storage.credentials.list(PROVIDER_ID)).toHaveLength(tellsApart ? 2 : 1);
	});

	it("hides a model the organization blocks once the account's list was fetched", async () => {
		await storage.credentials.set(PROVIDER_ID, [login("blocked-user")]);
		blocked = ["kimi-k3"];
		expect(rows().some(model => model.id === "kimi-k3")).toBe(true);
		await registry.refreshProvider(PROVIDER_ID, "online");
		expect(rows().some(model => model.id === "glm-5.3")).toBe(true);
		expect(rows().some(model => model.id === "kimi-k3")).toBe(!("usesOrgScopedIdentity" in hostOAuth));
	});

	it("marks the default model and says that every chat model takes tools", () => {
		const configs = FACTORY_DROID_REGISTRY.map(model => toModelConfig(model) as unknown as Record<string, unknown>);
		expect(configs.filter(config => config.isProviderDefault).map(config => config.id)).toEqual(["kimi-k3"]);
		expect(rows().filter(model => model.kind !== "image" && model.supportsTools !== true)).toEqual([]);
	});

	it("names the features this omp lacks once, as information", () => {
		const ctx = { modelRegistry: registry };
		sessionStart?.({}, ctx);
		sessionStart?.({}, ctx);
		const complete = ranks() && "usesOrgScopedIdentity" in hostOAuth && "modelWireApi" in catalogTypes;
		expect(logged).toHaveLength(complete ? 0 : 1);
		if (!ranks()) expect(logged[0]).toContain("choosing the account with the most credits left");
	});
});

describe("prices", () => {
	const usage = (input: number) => ({
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});

	it("prices every model, with the higher rate past the long-context threshold", () => {
		for (const model of rows()) calculateCost(model, usage(400_000));
		const sol = rows().find(model => model.id === "gpt-6-sol")!;
		expect(calculateCost(sol, usage(200_000)).total).toBeCloseTo(0.4);
		expect(calculateCost(sol, usage(400_000)).total).toBeCloseTo(1.6);
	});

	it("follows a dated price change", () => {
		const { cost } = registryModel("gemini-4-argon")!;
		expect(listPrice(cost, Date.UTC(2026, 10, 1))).toMatchObject({ input: 2, output: 10, cacheWrite: 0 });
		expect(listPrice(cost, Date.UTC(2026, 11, 31))).toMatchObject({ input: 4, output: 20, cacheWrite: 0 });
		expect(listPrice(cost, 1_799_740_800_000)).toMatchObject({ input: 4, output: 20, cacheWrite: 5 });
	});
});

describe("image limits", () => {
	it("fits images under Factory's body limit and keeps the newest", () => {
		const images = ["A", "B", "C"].map((letter, index) => ({
			role: "user" as const,
			content: [{ type: "image" as const, mimeType: "image/png", data: letter.repeat(1_600_000) }],
			timestamp: index + 1,
		}));
		for (const id of ["claude-opus-5-5", "gpt-6-sol", "gemini-3.1-pro-preview"]) {
			const model = rows().find(row => row.id === id)!;
			const sent = JSON.stringify(clampProviderContextImageBytes({ messages: images }, model));
			expect(sent.length).toBeLessThan(4_500_000);
			expect(sent).toContain("CCCC");
			// A custom gateway keeps its own limits.
			const gateway = { ...model, baseUrl: "https://gateway.example.test" };
			expect(clampProviderContextImageBytes({ messages: images }, gateway)).toEqual({ messages: images });
		}
	});
});

describe("errors", () => {
	const request = (options: object) =>
		streamFactoryDroid(factoryModel("claude-opus-5-5"), { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, options as never).result();

	it("reports a request cancelled while the account's routes load as cancelled, at once", async () => {
		const controller = new AbortController();
		const hang = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
		const key = JSON.stringify({ token: workosJwt({ sub: "cancel-user", external_org_id: "org-1" }), orgId: "org-1" });
		const result = request({ apiKey: key, fetch: hang, signal: controller.signal });
		controller.abort();
		expect((await result).stopReason).toBe("aborted");
	});

	it("reports a missing login as an error with its message", async () => {
		const result = await request({});
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("/login factory-droid");
	});
});
