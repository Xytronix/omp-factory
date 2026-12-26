/**
 * Regenerates `src/registry/registry.json`, the Factory Droid model registry
 * and per-route wire policy the extension ships, from the factory-droid rules
 * of the pinned omp catalog (`@oh-my-pi/pi-catalog` devDependency, 19.8.2),
 * corrected by what the captured droid release (`droid-release.json`) sends.
 *
 * omp builds without a built-in factory-droid provider have no such rules, so
 * the extension carries their resolved result instead of resolving rules at
 * run time. Run with `bun scripts/generate-registry.ts`.
 *
 * Moving to a new droid release is manual:
 * 1. Read `VER=` from the install script (`droid-release.json#source`), download
 *    the linux x64 archive it names and check it against its `.sha256`.
 * 2. Run the release against a local stub (no account: `FACTORY_API_KEY` set
 *    to a dummy key, `FACTORY_API_BASE_URL` at the stub; or a stubbed WorkOS
 *    device login behind a hosts override) and diff its requests with
 *    `test/fixtures/droid-<version>/`.
 * 3. Record the release and its per-model facts in `droid-release.json`,
 *    regenerate, and refresh the fixtures and golden tests.
 */
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { quotaTierFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { factoryDroidRegistry } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { serverSideFallbackModels } from "@oh-my-pi/pi-catalog/compat/server-side-fallback";
import { buildFactoryDroidModel } from "@oh-my-pi/pi-catalog/discovery/factory-droid";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import release from "./droid-release.json" with { type: "json" };

const OUTPUT = path.join(import.meta.dir, "../src/registry/registry.json");

/** Drops undefined members so the JSON stays stable and small. */
function clean<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** Interns identical objects into a table and returns their index. */
function interner(): { table: unknown[]; ref(value: unknown): number | undefined } {
	const table: unknown[] = [];
	const index = new Map<string, number>();
	return {
		table,
		ref(value) {
			if (value === undefined) return undefined;
			const key = JSON.stringify(value);
			let at = index.get(key);
			if (at === undefined) {
				at = table.length;
				table.push(value);
				index.set(key, at);
			}
			return at;
		},
	};
}

/**
 * A route's request dialect as droid sends it. droid declares
 * `registry_default` routing on a session's first request on every route and
 * `session_lock` only once a turn has been served, so the catalog's
 * first-turn session lock is dropped.
 */
function requestPolicy(request: object): Record<string, unknown> {
	const { routingSessionLock: _lock, ...rest } = clean(request) as Record<string, unknown>;
	return rest;
}

const requests = interner();
const compats = interner();
const thinkings = interner();
const regions = interner();

const models = factoryDroidRegistry().map(entry => {
	const { spec, policy } = entry;
	const built = buildFactoryDroidModel(entry);
	const routes: Record<string, unknown> = {};
	for (const upstream of policy.rotation) {
		if (policy.wire === "google-generate") {
			const resolved = resolveModelPolicy(built, { upstream });
			routes[upstream] = clean({ request: requests.ref(requestPolicy(resolved.request)) });
			continue;
		}
		const wireSpec = { ...built, api: policy.wire } as ModelSpec<Api>;
		const resolved = resolveModelPolicy(wireSpec, { upstream });
		const inner = buildModel({
			...wireSpec,
			compat: resolved.compat,
			thinking: resolved.thinking,
		} as ModelSpec<Api>);
		const fallbacks = serverSideFallbackModels(wireSpec, { upstream });
		const compat = clean(inner.compat) as Record<string, unknown>;
		if (policy.wire === "anthropic-messages") {
			// droid sends neither context management nor its beta, and asks for
			// thinking progress updates only on the models it lists.
			compat.supportsContextManagement = release.anthropic.contextManagement;
			compat.supportsThinkingDisplayUpdates = release.anthropic.thinkingDisplayUpdates.includes(spec.id);
		}
		const toolCallNameMaxLength = resolveCatalogPolicy(inner).toolCallNameMaxLength;
		routes[upstream] = clean({
			request: requests.ref(requestPolicy(resolved.request)),
			compat: compats.ref(compat),
			thinking: thinkings.ref(inner.thinking ? clean(inner.thinking) : undefined),
			...(inner.promptCache ? { promptCache: inner.promptCache } : {}),
			...(fallbacks.length > 0 ? { fallbacks } : {}),
			...(typeof toolCallNameMaxLength === "number" ? { toolCallNameMaxLength } : {}),
		});
	}
	return clean({
		id: spec.id,
		name: spec.name,
		input: spec.input,
		cost: built.cost,
		contextWindow: spec.contextWindow,
		maxTokens: spec.maxTokens,
		thinking: built.thinking,
		quotaTier: quotaTierFor("factory-droid", spec.id),
		policy: {
			wire: policy.wire,
			rotation: policy.rotation,
			regionUpstreams: regions.ref(policy.regionUpstreams),
			euLimits: policy.euLimits,
			creditRates: policy.creditRates,
			routingFamily: policy.routingFamily,
			policyAliases: policy.policyAliases,
			entitlement: policy.entitlement,
			defaultReasoningOff: policy.defaultReasoningOff,
			image: policy.image,
		},
		routes,
	});
});

/** A model's served regions with some of them replaced; interned like the catalog's own. */
function regionsLike(base: (typeof models)[number], change: Record<string, readonly string[]>) {
	const from = regions.table[base.policy.regionUpstreams ?? 0] as Record<string, readonly string[]>;
	return regions.ref({ ...from, ...change });
}

// droid 1.42.0 serves both 5.6 models with Opus 5.5's mandatory effort and wire
// profile, each behind its own flag and without a Snowflake or EU route. Anthropic
// refusals fall back to the same family's 5.5; the pinned catalog predates them.
const opus = models.find(model => model.id === "claude-opus-5-5");
if (!opus) throw new Error("Missing Claude adaptive reasoning profile");
for (const family of ["opus", "sonnet"]) {
	const id = `claude-${family}-5-6`;
	if (models.some(model => model.id === id)) continue;
	const previous = `claude-${family}-5-5`;
	const index = models.findIndex(model => model.id === previous);
	if (index < 0) throw new Error(`Missing Claude ${family} profile`);
	const base = models[index];
	const rotation = base.policy.rotation.filter(upstream => upstream !== "snowflake");
	const routes: Record<string, unknown> = {};
	for (const upstream of rotation) {
		const { fallbacks: _, ...route } = opus.routes[upstream] as Record<string, unknown>;
		routes[upstream] = upstream === "anthropic" ? { ...route, fallbacks: [previous] } : route;
	}
	models.splice(index, 0, {
		...base,
		id,
		name: base.name.replace("5.5", "5.6"),
		thinking: opus.thinking,
		policy: {
			...base.policy,
			rotation,
			regionUpstreams: regionsLike(base, { eu: [] }),
			entitlement: { requiresExplicitOptIn: false, featureFlag: `claude_${family}_5_6` },
		},
		routes,
	});
}

// droid 1.42.0 serves the 1214 checkpoint like 1017, on Baseten alone and behind
// its own flag; the pinned catalog predates it.
const flash1017 = models.findIndex(model => model.id === "deepseek-v4.1-flash-1017");
if (!models.some(model => model.id === "deepseek-v4.1-flash-1214")) {
	const base = models[flash1017];
	models.splice(flash1017, 0, {
		...base,
		id: "deepseek-v4.1-flash-1214",
		name: "DeepSeek V4.1 Flash 1214",
		policy: {
			...base.policy,
			rotation: ["baseten"],
			entitlement: { ...base.policy.entitlement, featureFlag: "deepseek_v4_1_flash_1214" },
			creditRates: { ...base.policy.creditRates, input: 0.1 },
		},
		routes: { baseten: base.routes.baseten },
	});
}

/** A droid 1.42.0 model the pinned catalog predates, described by its difference from a sibling. */
interface AddedModel {
	id: string;
	name: string;
	/** Sibling whose request profile droid gives this model; the row is listed before it. */
	like: string;
	/** Upstreams in rotation order, each with the sibling upstream whose route it takes. */
	routes: Record<string, string>;
	serviceTier?: "priority" | "ultrafast";
	input?: string[];
	contextWindow: number;
	maxTokens: number;
	cost?: object;
	efforts: string[];
	defaultLevel: string;
	rates: { input: number; output: number; cacheRead?: number };
	flag: string;
	baseVariant?: string;
	/** Upstreams served in the US; no added model has an EU route. */
	us: string[];
}

const FULL = ["low", "medium", "high", "xhigh", "max"];
const GPT = {
	like: "gpt-6-astra",
	contextWindow: 922000,
	maxTokens: 128000,
	efforts: FULL,
	defaultLevel: "medium",
	us: ["openai"],
};
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const ASTRA_COST = {
	input: 8,
	output: 40,
	cacheRead: 0.4,
	cacheWrite: 10,
	longContext: { inputThreshold: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
};
const SOL_COST = {
	input: 2,
	output: 10,
	cacheRead: 0.1,
	cacheWrite: 2.5,
	longContext: { inputThreshold: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
};
const gptRates = (input: number) => ({ input, output: 5, cacheRead: 0.05 });

// Routes, regions, limits and efforts are what droid 1.42.0 sends and reports.
// Vertex and Google take the Bedrock profile: same body, and effort changes stay
// on the request because it is unknown whether they accept `configuration_update`.
const added: AddedModel[] = [
	{
		...GPT,
		id: "gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		routes: { openai: "openai", vertex_openai: "bedrock_openai", bedrock_openai: "bedrock_openai" },
		cost: ASTRA_COST,
		rates: gptRates(3.2),
		flag: "gpt_6_3_astra",
	},
	{
		...GPT,
		id: "gpt-6.3-astra-fast",
		name: "GPT-6.3 Astra Fast Mode",
		routes: { openai: "openai" },
		serviceTier: "priority",
		rates: gptRates(6.4),
		flag: "gpt_6_3_astra_fast",
		baseVariant: "gpt-6.3-astra",
	},
	{
		...GPT,
		id: "gpt-6.2-astra",
		name: "GPT-6.2 Astra",
		routes: { openai: "openai", vertex_openai: "bedrock_openai" },
		cost: ASTRA_COST,
		rates: gptRates(3.2),
		flag: "gpt_6_2_astra",
	},
	{
		...GPT,
		id: "gpt-6.2-astra-fast",
		name: "GPT-6.2 Astra Fast Mode",
		routes: { openai: "openai" },
		serviceTier: "priority",
		rates: gptRates(6.4),
		flag: "gpt_6_2_astra_fast",
		baseVariant: "gpt-6.2-astra",
	},
	{
		...GPT,
		id: "gpt-6.2-astra-ultrafast",
		name: "GPT-6.2 Astra Ultra Fast",
		routes: { openai: "openai" },
		serviceTier: "ultrafast",
		rates: gptRates(9.6),
		flag: "gpt_6_2_astra_ultrafast",
		baseVariant: "gpt-6.2-astra",
	},
	{
		...GPT,
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		like: "gpt-6.1-sol",
		routes: {
			openai: "openai",
			vertex_openai: "bedrock_openai",
			databricks: "databricks",
			google: "bedrock_openai",
		},
		cost: SOL_COST,
		rates: gptRates(0.8),
		flag: "gpt_6_2_sol",
	},
	{
		...GPT,
		id: "gpt-6.2-sol-fast",
		name: "GPT-6.2 Sol Fast Mode",
		like: "gpt-6.1-sol",
		routes: { openai: "openai", databricks: "databricks" },
		serviceTier: "priority",
		rates: gptRates(1.6),
		flag: "gpt_6_2_sol_fast",
		baseVariant: "gpt-6.2-sol",
	},
	{
		...GPT,
		id: "gpt-6.2-sol-ultrafast",
		name: "GPT-6.2 Sol Ultra Fast",
		like: "gpt-6.1-sol",
		routes: { openai: "openai" },
		serviceTier: "ultrafast",
		rates: gptRates(2.4),
		flag: "gpt_6_2_sol_ultrafast",
		baseVariant: "gpt-6.2-sol",
	},
	{
		id: "gemini-helium",
		name: "Gemini Helium",
		like: "gemini-4-neon",
		routes: { google: "google" },
		contextWindow: 983040,
		maxTokens: 65536,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
		efforts: ["minimal", "low", "medium", "high", "xhigh"],
		defaultLevel: "high",
		rates: { input: 0.6, output: 5, cacheRead: 0.05 },
		flag: "gemini_helium",
		us: [],
	},
	{
		id: "mistral-5-flash",
		name: "Mistral 5 Flash",
		like: "mistral-large-4",
		routes: { mistral: "mistral" },
		contextWindow: 524288,
		maxTokens: 64000,
		efforts: ["low", "high", "max"],
		defaultLevel: "high",
		// https://docs.mistral.ai/inference/pricing
		cost: { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 },
		rates: { input: 0.084, output: 2.8571, cacheRead: 0.119 },
		flag: "mistral_5_flash",
		us: [],
	},
	{
		id: "mistral-5-nano",
		name: "Mistral 5 Nano",
		like: "mistral-large-4",
		routes: { mistral: "mistral" },
		contextWindow: 524288,
		maxTokens: 64000,
		efforts: ["low", "high", "max"],
		defaultLevel: "high",
		cost: { input: 0.105, output: 0.3, cacheRead: 0.0125, cacheWrite: 0 },
		rates: { input: 0.042, output: 2.8571, cacheRead: 0.119 },
		flag: "mistral_5_nano",
		us: [],
	},
	{
		id: "glm-5.4",
		name: "GLM-5.4",
		like: "glm-5.3",
		routes: { baseten: "baseten" },
		input: ["text", "image"],
		contextWindow: 908928,
		maxTokens: 131072,
		efforts: ["low", "high", "max"],
		defaultLevel: "max",
		// https://www.baseten.co/pricing
		cost: { input: 1.4, output: 4.4, cacheRead: 0.18, cacheWrite: 0 },
		rates: { input: 0.56, output: 3.15 },
		flag: "glm_5_4",
		us: [],
	},
	{
		id: "minimax-m3.1-flash",
		name: "MiniMax M3.1 Flash",
		like: "minimax-m3",
		routes: { fireworks: "fireworks" },
		contextWindow: 868928,
		maxTokens: 131072,
		efforts: FULL,
		defaultLevel: "max",
		// https://docs.fireworks.ai/serverless/pricing
		cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
		rates: { input: 0.06, output: 4, cacheRead: 0.1 },
		flag: "minimax_m3_1_flash",
		us: [],
	},
	{
		// Listed under Droid Core, but Factory bills it from Standard.
		id: "ergo-1.0",
		name: "Ergo 1.0",
		like: "muse-spark-1.3",
		routes: { bedrock_openai: "google" },
		input: ["text"],
		contextWindow: 1015800,
		maxTokens: 32768,
		efforts: FULL,
		defaultLevel: "medium",
		// Bedrock's global cross-region price, which Factory's rate follows:
		// https://aws.amazon.com/products/ergo/pricing/
		cost: { input: 1, output: 3, cacheRead: 0.03, cacheWrite: 1.25 },
		rates: { input: 0.4, output: 3, cacheRead: 0.03 },
		flag: "amazon_ergo_1_0",
		us: ["bedrock_openai"],
	},
];
for (const model of added) {
	if (models.some(({ id }) => id === model.id)) continue;
	const index = models.findIndex(({ id }) => id === model.like);
	if (index < 0) throw new Error(`Missing ${model.like}, the profile ${model.id} is based on`);
	const base = models[index];
	const ladder = { efforts: model.efforts, requiresEffort: true, defaultLevel: model.defaultLevel };
	const routes: Record<string, unknown> = {};
	for (const [upstream, source] of Object.entries(model.routes)) {
		const route = base.routes[source] as { request: number; thinking?: number };
		const request = requests.table[route.request] as object;
		routes[upstream] = {
			...route,
			request: requests.ref(model.serviceTier ? { ...request, responsesServiceTier: model.serviceTier } : request),
			...(route.thinking === undefined
				? {}
				: { thinking: thinkings.ref({ ...(thinkings.table[route.thinking] as object), ...ladder }) }),
		};
	}
	const rotation = Object.keys(model.routes);
	models.splice(index, 0, {
		...base,
		id: model.id,
		name: model.name,
		input: (model.input ?? base.input) as typeof base.input,
		cost: (model.cost ?? FREE) as typeof base.cost,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		thinking: { ...base.thinking, ...ladder } as typeof base.thinking,
		policy: {
			...base.policy,
			rotation,
			regionUpstreams: regions.ref({ global: rotation, us: model.us, eu: [] }),
			euLimits: {},
			creditRates: model.rates,
			entitlement: {
				featureFlag: model.flag,
				requiresExplicitOptIn: false,
				...(model.baseVariant ? { baseVariant: model.baseVariant } : {}),
			},
		},
		routes,
	});
}

// droid 1.42.0's Gemini image models, sent like Gemini 3 Pro Image except that
// Nano Banana 3 takes no sampling parameters. Factory publishes no credit rate
// for them. 2.1 replaced Gemini 3 Pro Image, and policies naming the old id apply to it.
const oldImage = models.findIndex(({ id }) => id === "gemini-3-pro-image-preview");
if (oldImage < 0) throw new Error("Missing Gemini 3 Pro Image profile");
const imageRoute = models[oldImage].routes.google as { request: number };
const imageRow = (id: string, name: string, policyAliases: string[], request: number) => ({
	...models[oldImage],
	id,
	name,
	policy: { ...models[oldImage].policy, creditRates: undefined, policyAliases },
	routes: { google: { ...imageRoute, request } },
});
models.splice(
	oldImage,
	0,
	imageRow(
		"gemini-nano-banana-3",
		"Gemini Nano Banana 3",
		[],
		requests.ref({ ...(requests.table[imageRoute.request] as object), googleOmitSampling: true }) as number,
	),
	imageRow("gemini-nano-banana-2.1", "Gemini Nano Banana 2.1", ["gemini-3-pro-image-preview"], imageRoute.request),
);

// Facts the pinned catalog has wrong for droid 1.42.0.
for (const model of models) {
	if (model.id === "muse-spark-1.2") model.input = ["text", "image"];
	if (model.id === "gemini-4-neon") model.contextWindow = 983040;
}

const registry = {
	clientVersion: release.version,
	requests: requests.table,
	compats: compats.table,
	thinkings: thinkings.table,
	regions: regions.table,
	models,
};

await Bun.write(OUTPUT, `${JSON.stringify(registry, null, "\t")}\n`);
console.log(
	`${models.length} models, ${requests.table.length} request policies, ${compats.table.length} compat profiles -> ${path.relative(process.cwd(), OUTPUT)}`,
);
