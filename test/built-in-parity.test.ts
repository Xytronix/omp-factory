/**
 * The same made-up inputs through this extension and through the factory-droid provider omp once had built in, on an
 * omp that still ships it. The extension registers under a neutral id, so that the built-in's own rules cannot stand
 * in for one the extension lacks. Every other omp skips this file.
 */
import { afterAll, describe, expect, it, setSystemTime } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { CacheWarmer, promptCacheTtlMs } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { clampProviderContextImageBytes } from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { toModelConfig } from "../src/discovery";
import { registerFactoryDroidProvider } from "../src/provider";
import { factoryDroidRanking } from "../src/ranking";
import { FACTORY_DROID_REGISTRY } from "../src/registry/registry";
import { factoryDroidToolNameCodec } from "../src/transport/tool-names";
import { factoryDroidUsageProvider, parseFactoryDroidUsage } from "../src/usage";
import { factoryFetch, factoryModel, run, WORKOS_TOKEN } from "./helpers";

const load = (specifier: string): Promise<any> => import(specifier).catch(() => undefined);
const usage = await load("@oh-my-pi/pi-ai/usage/factory-droid");
const policies = await load("@oh-my-pi/pi-catalog/compat/factory-droid");
const discovery = await load("@oh-my-pi/pi-catalog/discovery/factory-droid");
const toolNames = await load("@oh-my-pi/pi-ai/providers/factory-droid/tool-names");
const transport = await load("@oh-my-pi/pi-ai/providers/factory-droid");
const catalogModels = await load("@oh-my-pi/pi-catalog/models");
const ships = usage && policies?.factoryDroidRegistry && discovery && toolNames?.factoryDroidToolNameCodec;

const NEUTRAL_ID = "factory-parity";
interface Pair {
	id: string;
	wire: string;
	builtIn: Model;
	extension: Model;
}
const pairs: Pair[] = [];
if (ships) {
	const storage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(storage);
	registerFactoryDroidProvider(
		{
			logger: { warn() {}, info() {} },
			on() {},
			registerProvider: (_name: string, config: Parameters<ExtensionAPI["registerProvider"]>[1]) =>
				registry.registerProvider(NEUTRAL_ID, { ...config, models: FACTORY_DROID_REGISTRY.map(model => toModelConfig(model)) }, "parity"),
		} as unknown as ExtensionAPI,
		false,
	);
	const rows = new Map(registry.getAll("all" as never).filter(model => model.provider === NEUTRAL_ID).map(model => [model.id, model]));
	for (const row of policies.factoryDroidRegistry()) {
		if (row.policy.image) continue;
		const builtIn = buildModel(discovery.buildFactoryDroidModel(row)) as Model;
		pairs.push({ id: builtIn.id, wire: row.policy.wire, builtIn, extension: rows.get(builtIn.id)! });
	}
	afterAll(() => {
		registry.unregisterProvider(NEUTRAL_ID);
		storage.close();
	});
}

const spent = { input: 0, output: 900, cacheRead: 0, cacheWrite: 0, totalTokens: 900, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const turn = (model: Model, api: string, overrides: object = {}) =>
	({
		role: "assistant",
		api,
		provider: model.provider,
		model: model.id,
		content: [
			{ type: "thinking", thinking: "t".repeat(400), thinkingSignature: "s".repeat(4000) },
			{ type: "text", text: "x".repeat(40) },
		],
		usage: spent,
		stopReason: "stop",
		timestamp: 2,
		...overrides,
	}) as unknown as AssistantMessage;
/** The api the shared transports and the Gemini client record a turn under. */
const recordedApi = (wire: string) => (wire === "google-generate" ? "google-generative-ai" : wire);

describe.skipIf(!ships)("compared with the built-in provider", () => {
	it("covers every model of the built-in", () => {
		expect(pairs.length).toBeGreaterThan(80);
		expect(pairs.filter(pair => !pair.extension).map(pair => pair.id)).toEqual([]);
	});

	const end = "2026-12-31T10:00:00Z";
	const at = Date.parse("2026-12-31T08:00:00Z");
	const pool = (five: number, week: number, month = 0) => ({
		fiveHour: { usedPercent: five, windowEnd: end },
		weekly: { usedPercent: week, windowEnd: end },
		monthly: { usedPercent: month, windowEnd: "2026-12-01T00:00:00Z" },
	});
	const payloads = [
		{ limits: { standard: pool(10, 20, 100), core: pool(100, 40) } },
		{ limits: { standard: pool(100, 100), core: pool(0, 0) }, extraUsageBalanceCents: 1250 },
		{ limits: { core: pool(5, 5) } },
		{ limits: { standard: pool(99.9, 0) }, extraUsageBalanceCents: 0 },
		{ usesTokenRateLimitsBilling: false },
		{ limits: {} },
		{},
	];

	it("reads the same credits, balance and notes", () => {
		for (const payload of payloads) {
			const report = parseFactoryDroidUsage(payload, at);
			for (const limit of report?.limits ?? []) delete (limit.scope as { meter?: string }).meter;
			expect(report).toEqual(usage.parseFactoryDroidUsage(payload, at));
		}
		// Reports of the built-in lack `meter`, so neither may serve the other's cached ones.
		expect(factoryDroidUsageProvider.cacheVersion).not.toBe(usage.factoryDroidUsageProvider.cacheVersion);
	});

	it("ranks, scopes, blocks and heals every model alike", () => {
		const builtIn = usage.factoryDroidRankingStrategy;
		const reports = payloads.flatMap(payload => usage.parseFactoryDroidUsage(payload, at) ?? []);
		for (const context of [undefined, {}, { modelId: "unknown-model" }, ...pairs.map(pair => ({ modelId: pair.id }))]) {
			expect(factoryDroidRanking.blockScope(context)).toBe(builtIn.blockScope(context));
			expect(factoryDroidRanking.blockScopes(context)).toEqual(builtIn.blockScopes(context));
			for (const report of reports) {
				expect(factoryDroidRanking.scopeLimits(report, context)).toEqual(builtIn.scopeLimits(report, context));
				expect(factoryDroidRanking.findWindowLimits(report, context)).toEqual(builtIn.findWindowLimits(report, context));
				expect(factoryDroidRanking.healableBlockScopes(report)).toEqual(builtIn.healableBlockScopes(report));
			}
		}
		expect(factoryDroidRanking.windowDefaults).toEqual(builtIn.windowDefaults);
	});

	it("shows the same credit rate and next change", () => {
		for (const { builtIn, extension } of pairs) {
			for (const time of [Date.UTC(2026, 6, 1), Date.UTC(2026, 9, 1), at, Date.UTC(2027, 1, 1)]) {
				expect(catalogModels.planRateAt(extension, time)).toEqual(catalogModels.getFactoryDroidCreditRate(builtIn, time));
			}
		}
	});

	it("has the same limits, inputs and cache lifetimes", () => {
		for (const { builtIn, extension } of pairs) {
			for (const field of ["name", "input", "contextWindow", "maxTokens", "reasoning", "promptCache", "tokenizer"] as const) {
				expect([builtIn.id, field, extension[field]]).toEqual([builtIn.id, field, builtIn[field]]);
			}
			expect(extension.thinking?.efforts).toEqual(builtIn.thinking?.efforts);
			expect(extension.thinking?.defaultLevel).toEqual(builtIn.thinking?.defaultLevel);
			for (const tier of ["short", "long"] as const) expect(promptCacheTtlMs(extension, tier)).toBe(promptCacheTtlMs(builtIn, tier));
		}
	});

	it("takes the same warming decision and never sends a paid refresh", async () => {
		const cached = { ...spent, cacheRead: 200_000, cacheWrite: 5000, cttl: { ephemeral1h: 5000 } };
		try {
			for (const { builtIn, extension, wire } of pairs) {
				const observe = async (model: Model) => {
					setSystemTime(new Date(at));
					let refreshes = 0;
					const warmer = new CacheWarmer({
						getMode: () => "idle",
						getPromptTokens: () => 205_000,
						stream: () => {
							refreshes++;
							throw new Error("a refresh was sent");
						},
					} as never);
					const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
					warmer.start({ model, context, options: { apiKey: "made-up", reasoning: "high" as never } }, () => undefined)();
					const started = structuredClone(warmer.status);
					warmer.onResponse(turn(model, recordedApi(wire), { usage: cached }));
					setSystemTime(new Date(at + 270_000));
					warmer.onAgentSettled();
					const settled = structuredClone(warmer.status);
					warmer.cancel();
					return { started, settled, refreshes };
				};
				const seen = await observe(extension);
				expect([builtIn.id, seen]).toEqual([builtIn.id, await observe(builtIn)]);
				expect(seen).toMatchObject({ refreshes: 0, started: { state: "inactive", reason: "provider has no prompt-cache refresh" } });
			}
		} finally {
			setSystemTime();
		}
	});

	it("drops the same images", async () => {
		// Gemini turns as the route records them, with the native content it replays in their place.
		const nativeTurns = new Map<string, AssistantMessage>();
		for (const { id, wire } of pairs) {
			if (wire !== "google-generate") continue;
			const chunk = {
				candidates: [{ content: { role: "model", parts: [{ text: "t".repeat(1_600_000), thought: true }, { text: "ok" }] }, finishReason: "STOP" }],
			};
			nativeTurns.set(id, await run(factoryModel(id), { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, factoryFetch([], [JSON.stringify(chunk)])));
		}
		const image = (letter: string, length: number) => ({ type: "image" as const, mimeType: "image/png", data: letter.repeat(length) });
		const user = (timestamp: number, ...content: object[]) => ({ role: "user", content, timestamp });
		const result = (timestamp: number, ...content: object[]) => ({ role: "toolResult", toolCallId: `call-${timestamp}`, toolName: "read", content, isError: false, timestamp });
		const text = (length: number) => ({ type: "text", text: "w\"".repeat(length / 2) });
		const contexts: Array<[string, (model: Model, api: string) => unknown[]]> = [
			["within the budget", () => [user(1, image("A", 900_000)), user(2, image("B", 900_000))]],
			["over the image budget", () => [user(1, image("A", 1_500_000)), user(2, image("B", 1_500_000)), user(3, image("C", 1_500_000))]],
			["one newest image over the budget", () => [user(1, image("A", 500_000)), user(2, image("B", 3_800_000))]],
			["text that crowds images out", () => [user(1, image("A", 1_000_000), text(1_000_000)), result(2, image("B", 1_000_000)), user(3, image("C", 1_000_000))]],
			["the model's own long reasoning", (model, api) => [
				user(1, image("A", 1_400_000)),
				turn(model, api, { content: [{ type: "thinking", thinking: "t".repeat(1_600_000), thinkingSignature: "s" }, { type: "text", text: "ok" }] }),
				user(3, image("B", 1_400_000)),
			]],
			["its own native history", (model, api) => [
				user(1, image("A", 1_400_000)),
				nativeTurns.has(model.id)
					? { ...nativeTurns.get(model.id), provider: model.provider }
					: turn(model, api, {
							content: [{ type: "text", text: "ok" }],
							...(api === "openai-responses" && {
								providerPayload: { type: "openaiResponsesHistory", provider: model.provider, items: [{ type: "reasoning", encrypted_content: "e".repeat(1_800_000) }] },
							}),
						}),
				user(3, image("B", 1_400_000)),
			]],
			["another provider's reasoning", () => [
				user(1, image("A", 1_400_000)),
				turn({ provider: "openai", id: "gpt-x" } as Model, "openai-responses", { content: [{ type: "thinking", thinking: "t".repeat(1_600_000), thinkingSignature: "s" }, { type: "text", text: "ok" }] }),
				user(3, image("B", 1_400_000)),
			]],
		];
		const kept = (model: Model, messages: unknown[]) =>
			(JSON.stringify(clampProviderContextImageBytes({ messages } as Context, model)).match(/"data":"[A-Z]/g) ?? []).join();
		const differing: string[] = [];
		for (const { builtIn, extension, wire } of pairs) {
			for (const [name, messages] of contexts) {
				const expected = kept(builtIn, messages(builtIn, recordedApi(wire)));
				const actual = kept(extension, messages(extension, recordedApi(wire)));
				if (actual !== expected) differing.push(`${builtIn.id} (${wire}), ${name}: ${actual} instead of ${expected}`);
			}
		}
		expect(differing).toEqual([]);
	});

	it("counts the same tokens for text, tool calls, own turns and what the Gemini route drops", () => {
		const differing: string[] = [];
		for (const { builtIn, extension, wire } of pairs) {
			// Built-in rows do not know that these two read no reasoning back; the request carries none.
			const readsOwnReasoning = !["muse-spark-1.3", "ergo-1.0"].includes(builtIn.id);
			const messages = (model: Model) => ({
				text: { role: "user", content: "hello ".repeat(200), timestamp: 1 },
				call: turn(model, recordedApi(wire), { content: [{ type: "toolCall", id: "c", name: "read", arguments: { path: "a".repeat(300) } }] }),
				...(readsOwnReasoning && { own: turn(model, recordedApi(wire)) }),
				...(wire === "google-generate" && {
					claude: turn({ provider: "anthropic", id: "claude-x" } as Model, "anthropic-messages"),
					google: turn({ provider: "google", id: "gemini-x" } as Model, "google-generative-ai"),
				}),
			});
			const ours = messages(extension);
			for (const [name, message] of Object.entries(messages(builtIn))) {
				const expected = new Tokenizer(builtIn).countMessage(message as never);
				const actual = new Tokenizer(extension).countMessage(ours[name as keyof typeof ours] as never);
				if (actual !== expected) differing.push(`${builtIn.id} ${name}: ${actual} instead of ${expected}`);
			}
		}
		expect(differing).toEqual([]);
	});

	it("tries as often and ends with the same status, error class and message", async () => {
		const json = (status: number, message: string, extra: object = {}) => () => Response.json({ error: { message, ...extra } }, { status });
		const failures: Record<string, () => Response> = {
			"bad login": json(401, "bad token"),
			"spent pool": json(402, "Droid Core usage limit reached"),
			"bare refusal": () => new Response("Forbidden", { status: 403 }),
			"policy refusal": json(403, "rejected", { code: "content_policy_rejected" }),
			"region refusal": json(403, "This model is not available in this region"),
			"usage limit": json(429, "usage limit reached"),
			"cut stream": () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }),
		};
		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
		const ids = ["claude-opus-5-5", "gpt-6-sol", "kimi-k3", "gemini-3.1-pro-preview"];
		const cases = ids.flatMap(id => Object.entries(failures).map(([name, answer]) => ({ id, name, answer })));
		const outcomes = await Promise.all(
			cases.map(async ({ id, name, answer }) => {
				const observe = async (send: (fetchImpl: never) => Promise<AssistantMessage>) => {
					let attempts = 0;
					const result = await send((async (input: string | URL | Request) => {
						const url = String(input instanceof Request ? input.url : input);
						if (url.endsWith("/api/feature-flags")) return Response.json({ flags: {} });
						if (url.endsWith("/api/organization/managed-settings")) return Response.json({ settings: {} });
						attempts++;
						return answer();
					}) as never);
					return [id, name, attempts, result.stopReason, result.errorStatus, result.errorId, result.errorMessage];
				};
				const builtIn = pairs.find(pair => pair.id === id)!.builtIn;
				return Promise.all([
					observe(fetchImpl => run(factoryModel(id), context, fetchImpl, { maxRetryDelayMs: 1 })),
					observe(fetchImpl => transport.streamFactoryDroid(builtIn, context, { apiKey: WORKOS_TOKEN, fetch: fetchImpl, sessionId: "s", maxRetryDelayMs: 1 }).result()),
				]);
			}),
		);
		expect(outcomes.map(([ours]) => ours)).toEqual(outcomes.map(([, theirs]) => theirs));
	}, 60_000);

	it("sends the same tool names", () => {
		const names = ["read", "bash", "edit", "write", "glob", "grep", "task", "web_search", "Read", "Bash", "Shell", "omp_Read", "omp_omp_Bash", "ast_grep", "my.tool/name"];
		for (const subset of [names, names.slice(8), ["Read"], []]) {
			const context = { messages: [], tools: subset.map(name => ({ name })) } as unknown as Context;
			const ours = factoryDroidToolNameCodec(context);
			const theirs = toolNames.factoryDroidToolNameCodec(context);
			for (const name of names) {
				expect(ours.encode(name)).toBe(theirs.encode(name));
				expect(ours.decode(ours.encode(name))).toBe(theirs.decode(theirs.encode(name)));
			}
		}
	});
});
