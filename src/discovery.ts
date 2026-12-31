/**
 * Account-scoped roster. Factory has no model-listing endpoint: first-party
 * clients ship the registry and narrow it live with `GET /api/feature-flags`
 * (Statsig gates and the `provider_routing` config) and the org model policy
 * in `GET /api/organization/managed-settings`. The same answer decides which
 * models omp lists and, per request, which upstream serves a model and which
 * refusal fallbacks the account may be offered.
 */
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type FactoryDroidKey, parseFactoryDroidKey, requireFactoryOrganization } from "./credentials";
import {
	FACTORY_DROID_REGISTRY,
	type FactoryDroidCost,
	type FactoryDroidRegistryModel,
	factoryDroidRegionalLimits,
	resolveFactoryDroidRotation,
} from "./registry/registry";
import {
	type AccountScope,
	factoryDroidApiBaseUrl,
	factoryDroidClientHeaders,
	jwtClaims,
	resolveFactoryDroidInferenceRegion,
} from "./wire";

/** Org policy subset from `/api/organization/managed-settings` that gates models. */
interface FactoryModelPolicy {
	allowAllFactoryModels?: boolean;
	allowedModelIds?: string[];
	blockedModelIds?: string[];
	/** Models requiring explicit consent are denied when listed here. */
	requireExplicitOptInModelIds?: string[];
	/**
	 * Org switch for the paid fast tiers. Absent means allow: only an explicit
	 * `false` withdraws them.
	 */
	isFastModelsAllowed?: boolean;
}

/**
 * Models a policy entry applies to: the one it names and those listing it as
 * an alias. As in the CLI, an image model follows an alias only while the
 * policy does not name that model itself.
 */
function policyModelIds(id: string, named?: ReadonlySet<string>): string[] {
	const ids = FACTORY_DROID_REGISTRY.filter(
		model =>
			model.id === id || (model.policy.policyAliases.includes(id) && !(model.policy.image && named?.has(model.id))),
	).map(model => model.id);
	return ids.length > 0 ? ids : [id];
}

function readModelPolicy(body: unknown): FactoryModelPolicy | null {
	if (!isRecord(body) || !isRecord(body.settings)) return null;
	const policy = body.settings.modelPolicy;
	if (!isRecord(policy)) return null;
	const listed = (key: "allowedModelIds" | "blockedModelIds" | "requireExplicitOptInModelIds"): string[] | undefined => {
		const value = policy[key];
		return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;
	};
	const named = new Set([...(listed("allowedModelIds") ?? []), ...(listed("blockedModelIds") ?? [])]);
	const ids = (key: Parameters<typeof listed>[0]) => listed(key)?.flatMap(id => policyModelIds(id, named));
	return {
		allowAllFactoryModels:
			typeof policy.allowAllFactoryModels === "boolean" ? policy.allowAllFactoryModels : undefined,
		allowedModelIds: ids("allowedModelIds"),
		blockedModelIds: ids("blockedModelIds"),
		requireExplicitOptInModelIds: ids("requireExplicitOptInModelIds"),
		isFastModelsAllowed: typeof policy.isFastModelsAllowed === "boolean" ? policy.isFastModelsAllowed : undefined,
	};
}

/**
 * Org image-generation settings: `imageGenerationEnabled: false` withdraws
 * every image model, and an `imageGenerationAllowedModelIds` list (empty
 * allows none) narrows them.
 */
interface FactoryImageSettings {
	enabled: boolean;
	allowedModelIds?: readonly string[];
}

function readImageSettings(body: unknown): FactoryImageSettings | null {
	if (!isRecord(body) || !isRecord(body.settings)) return null;
	const { imageGenerationEnabled, imageGenerationAllowedModelIds } = body.settings;
	return {
		enabled: imageGenerationEnabled !== false,
		...(Array.isArray(imageGenerationAllowedModelIds) && {
			allowedModelIds: imageGenerationAllowedModelIds
				.filter((id): id is string => typeof id === "string")
				.flatMap(id => policyModelIds(id)),
		}),
	};
}

/** Live `provider_routing` config: per-model upstream rotations that override the registry order. */
interface FactoryProviderRouting {
	models?: Record<string, readonly string[]>;
	defaults?: Record<string, readonly string[]>;
	blockedProviders?: Record<string, readonly string[]>;
}

function readProviderRouting(body: Record<string, unknown>): FactoryProviderRouting | null {
	if (!isRecord(body.configs) || !isRecord(body.configs.provider_routing)) return null;
	const routing = body.configs.provider_routing;
	const parse = (value: unknown): Record<string, readonly string[]> => {
		if (!isRecord(value)) return {};
		return Object.fromEntries(
			Object.entries(value).filter(
				(entry): entry is [string, string[]] =>
					Array.isArray(entry[1]) && entry[1].every(provider => typeof provider === "string"),
			),
		);
	};
	return {
		models: parse(routing.models),
		defaults: parse(routing.defaults),
		blockedProviders: parse(routing.blockedProviders),
	};
}

/**
 * Mirrors the client-side model gating: feature flags first, then org model
 * policy; image models also need the org's image-generation settings, so they
 * stay hidden until a managed-settings payload proves them enabled.
 */
function isModelAvailable(
	model: FactoryDroidRegistryModel,
	flags: Record<string, boolean>,
	policy: FactoryModelPolicy | null,
	region: string | undefined,
	images: FactoryImageSettings | null,
): boolean {
	const registry = model.policy;
	const gates = registry.entitlement;
	if (resolveFactoryDroidRotation(registry, region).length === 0) return false;
	if (registry.image && (!images?.enabled || (images.allowedModelIds && !images.allowedModelIds.includes(model.id))))
		return false;
	if (gates.featureFlag !== undefined && flags[gates.featureFlag] !== true) return false;
	if (gates.deprecationFlag !== undefined && flags[gates.deprecationFlag] === true) return false;
	// Fast tiers are withdrawn as a class: `baseVariant` marks an entry as one.
	if (gates.baseVariant !== undefined && policy?.isFastModelsAllowed === false) return false;
	if (policy?.requireExplicitOptInModelIds?.includes(model.id) || (!policy && gates.requiresExplicitOptIn))
		return false;
	const allowlist = policy?.allowAllFactoryModels === false || Boolean(policy?.allowedModelIds?.length);
	if (policy?.blockedModelIds?.includes(model.id)) return false;
	if (allowlist && !policy?.allowedModelIds?.includes(model.id)) return false;
	return true;
}

/**
 * Intersect live rotations with registry eligibility and explicit blocks. An
 * explicitly configured model rotation never widens. Without a model route, a
 * family default that leaves no eligible upstream falls back to the registry
 * rotation, which the droid CLI then uses; live routing did not choose it, so
 * it is not reported as configured order.
 */
function resolveRotation(
	model: FactoryDroidRegistryModel,
	routing: FactoryProviderRouting | null,
	region: string | undefined,
): { rotation: readonly string[]; configured: boolean } {
	const blocked = routing?.blockedProviders?.[model.id] ?? [];
	const eligible = resolveFactoryDroidRotation(model.policy, region).filter(provider => !blocked.includes(provider));
	const modelRoute = routing?.models?.[model.id];
	if (modelRoute !== undefined) {
		return { rotation: modelRoute.filter(provider => eligible.includes(provider)), configured: true };
	}
	const family = model.policy.routingFamily;
	const familyRoute = ((family === undefined ? undefined : routing?.defaults?.[family]) ?? []).filter(provider =>
		eligible.includes(provider),
	);
	return familyRoute.length > 0
		? { rotation: familyRoute, configured: true }
		: { rotation: eligible, configured: false };
}

/** How the account reaches one model. */
export interface AccountModelRoute {
	/** Upstreams in preference order; the first is the default `x-api-provider`. */
	rotation: readonly string[];
	/** Live routing chose the rotation (`x-provider-routing-source: configured_order`). */
	configured: boolean;
}

/** The models one account can use and how it reaches them. */
export interface AccountRoster {
	/** Organization the roster was resolved for. */
	orgId: string | undefined;
	routes: ReadonlyMap<string, AccountModelRoute>;
}

/**
 * Offline roster: the registry narrowed by the same availability rule live
 * discovery applies, with no flags or org policy known yet. Feature-gated and
 * explicit-opt-in models stay hidden until an online refresh proves access.
 */
export function seedRoster(scope: AccountScope): AccountRoster {
	const region = resolveFactoryDroidInferenceRegion(scope);
	const routes = new Map<string, AccountModelRoute>();
	for (const model of FACTORY_DROID_REGISTRY) {
		if (!isModelAvailable(model, {}, null, region, null)) continue;
		routes.set(model.id, { rotation: resolveFactoryDroidRotation(model.policy, region), configured: false });
	}
	return { orgId: scope.orgId, routes };
}

/**
 * Live roster for an account. Returns null when the flags fetch fails: the
 * caller keeps an offline answer, not evidence of current entitlement. A
 * missing org policy denies explicit-opt-in models.
 */
export async function fetchAccountRoster(
	key: FactoryDroidKey,
	fetchImpl: FetchImpl = fetch,
): Promise<AccountRoster | null> {
	// droid names its organization on both calls.
	if (!key.token || !key.orgId) return null;
	const client = { Authorization: `Bearer ${key.token}`, ...factoryDroidClientHeaders(key.orgId) };
	const apiBaseUrl = factoryDroidApiBaseUrl(key.region);
	const region = resolveFactoryDroidInferenceRegion(key);
	const signal = AbortSignal.timeout(ROSTER_TIMEOUT_MS);
	let flags: Record<string, boolean>;
	let policy: FactoryModelPolicy | null;
	let routing: FactoryProviderRouting | null;
	let images: FactoryImageSettings | null;
	try {
		const [flagsResponse, settingsResponse] = await Promise.all([
			// droid's own extras per route: flags ask for fresh routing, settings
			// for its computer-model and MCP-proxy fields.
			fetchImpl(`${apiBaseUrl}/api/feature-flags`, {
				headers: { ...client, "x-provider-routing-refresh": "1" },
				signal,
			}),
			fetchImpl(`${apiBaseUrl}/api/organization/managed-settings`, {
				headers: { ...client, "x-factory-computer-oidc-models": "1", "x-factory-mcp-proxy": "1" },
				signal,
			}).catch(() => null),
		]);
		if (!flagsResponse.ok) return null;
		const body: unknown = await flagsResponse.json();
		if (!isRecord(body) || !isRecord(body.flags)) return null;
		flags = Object.fromEntries(Object.entries(body.flags).map(([name, value]) => [name, value === true]));
		// An unreadable settings body leaves policy and image settings unknown, so
		// gated rows fail closed instead of the whole refresh keeping stale ones.
		const settings: unknown = settingsResponse?.ok ? await settingsResponse.json().catch(() => null) : null;
		policy = readModelPolicy(settings);
		images = readImageSettings(settings);
		routing = readProviderRouting(body);
	} catch {
		return null;
	}
	const routes = new Map<string, AccountModelRoute>();
	for (const model of FACTORY_DROID_REGISTRY) {
		if (!isModelAvailable(model, flags, policy, region, images)) continue;
		const route = resolveRotation(model, routing, region);
		if (route.rotation.length > 0) routes.set(model.id, route);
	}
	return { orgId: key.orgId, routes };
}

/** A successful roster is reused this long, as omp reuses a provider's model list. */
const ROSTER_TTL_MS = 2 * 60 * 60 * 1000;
/** Longest wait for the account endpoints; a request then goes out by the registry's route order. */
const ROSTER_TIMEOUT_MS = 10_000;
/** A failed fetch is retried after this long. */
const ROSTER_RETRY_MS = 5 * 60 * 1000;

const rosters = new Map<string, { at: number; ttl: number; roster: Promise<AccountRoster | null> }>();

/**
 * Cache key for an account: WorkOS access tokens rotate, but the roster
 * belongs to the organization and user, plus the account's residency.
 */
function rosterKey(key: FactoryDroidKey): string {
	const claims = jwtClaims(key.token);
	const sub = typeof claims?.sub === "string" ? claims.sub : undefined;
	const account = sub ? `account\u0000${sub}` : `bearer\u0000${Bun.hash(key.token).toString(36)}`;
	const region = key.region === "eu" ? "eu" : "global";
	return `${account}\u0000${key.orgId ?? ""}\u0000${region}\u0000${key.inferenceRegion ?? region}`;
}

/** The account's roster, fetched once per two hours (five minutes after a failure). */
export function accountRoster(key: FactoryDroidKey, fetchImpl: FetchImpl = fetch): Promise<AccountRoster | null> {
	const cacheKey = rosterKey(key);
	const cached = rosters.get(cacheKey);
	if (cached && Date.now() - cached.at < cached.ttl) return cached.roster;
	const entry = { at: Date.now(), ttl: ROSTER_TTL_MS, roster: fetchAccountRoster(key, fetchImpl) };
	rosters.set(cacheKey, entry);
	void entry.roster.then(roster => {
		if (roster === null) entry.ttl = ROSTER_RETRY_MS;
	});
	return entry.roster;
}

/** The model a new session starts on when omp picks this provider itself. */
const DEFAULT_MODEL_ID = "kimi-k3";

/** Apis whose turns keep their thinking on the Gemini route; `adoptFactoryReplay` drops every other turn's. */
const GEMINI_REPLAY_APIS = ["google-generative-ai", "google-vertex", "google-gemini-cli"];

/** Whether this omp takes the long-context price as a list of tiers; pricing a request throws there on a single tier. */
const HOST_LISTS_PRICE_TIERS = (() => {
	const tier = { inputThreshold: 1, input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
	const usage = { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
	try {
		calculateCost(
			{ cost: { ...tier, longContext: tier } } as unknown as Parameters<typeof calculateCost>[0],
			{ ...usage, cost: { ...usage, total: 0 } } as unknown as Parameters<typeof calculateCost>[1],
		);
		return false;
	} catch {
		return true;
	}
})();

/**
 * A model's list price as of `now`. omp drops the dated schedule of an extension's row, so the card in force is
 * picked here, each time the list is built.
 */
export function listPrice(cost: FactoryDroidCost, now = Date.now()): ProviderModelConfig["cost"] {
	const { timeBased, longContext, ...base } = cost;
	const cards = isRecord(timeBased) && Array.isArray(timeBased.effectiveRates) ? timeBased.effectiveRates : [];
	const due = cards.findLast(card => card.effectiveFrom <= now);
	const { effectiveFrom: _from, longContext: dueTier, ...rates } = due ?? { ...base, longContext };
	const row = dueTier ? { ...rates, longContext: HOST_LISTS_PRICE_TIERS ? [dueTier] : dueTier } : rates;
	return row as ProviderModelConfig["cost"];
}

/** The model row omp lists for a registry model in an account's inference region. */
export function toModelConfig(model: FactoryDroidRegistryModel, scope: AccountScope = {}): ProviderModelConfig {
	const limits = factoryDroidRegionalLimits(model.policy, resolveFactoryDroidInferenceRegion(scope));
	return {
		id: model.id,
		name: model.name,
		// Image rows ride an image api omp knows; the provider's image hook serves
		// them. Chat rows take the api the provider registers with.
		...(model.policy.image && {
			api: model.policy.wire === "google-generate" ? "google-generative-ai" : "openai-images",
			kind: "image" as ProviderModelConfig["kind"],
		}),
		// Chat rows on a shared wire send that api's requests: omp counts and budgets them as it. The Gemini
		// route's own request shape matches no built-in api, so it only says which turns keep their thinking. omp
		// records a turn under the shared transport that carried it, which `replayApis` names.
		// An omp without these fields leaves them unread.
		...(!model.policy.image &&
			(model.policy.wire === "google-generate"
				? { replayApis: GEMINI_REPLAY_APIS }
				: { wireApi: model.policy.wire, replayApis: [model.policy.wire] })),
		// omp would otherwise borrow the answer from another provider's model of the same name.
		...(!model.policy.image && { supportsTools: true }),
		...(model.id === DEFAULT_MODEL_ID && { isProviderDefault: true }),
		// How long Factory's upstreams keep a prompt cache. No refresh is declared, so omp never pays to keep one warm.
		...promptCacheOf(model),
		reasoning: model.thinking !== undefined,
		...(model.thinking ? { thinking: model.thinking } : {}),
		input: [...model.input],
		cost: listPrice(model.cost),
		// The Standard Credits rate the model picker shows beside the price (`2×`). An omp without
		// `planRate` leaves the field unread.
		...planRateOf(model),
		contextWindow: limits.contextWindow ?? model.contextWindow,
		maxTokens: limits.maxTokens ?? model.maxTokens,
	};
}

/** `{ promptCache }` in seconds per retention tier, the same on every upstream that declares it. */
function promptCacheOf(model: FactoryDroidRegistryModel): object {
	const promptCache = Object.values(model.routes).find(route => route.promptCache)?.promptCache;
	return promptCache ? { promptCache: { ...promptCache } } : {};
}

/** `{ planRate }` from the registry's Standard Credits rate; empty for a model without one. */
function planRateOf(model: FactoryDroidRegistryModel): object {
	const credits = model.policy.creditRates;
	if (credits?.input === undefined) return {};
	const base = credits.input;
	const changes = (credits.effectiveRates ?? []).map(card => ({ effectiveFrom: card.effectiveFrom, rate: card.input ?? base }));
	return { planRate: changes.length > 0 ? { rate: base, changes } : { rate: base } };
}

/** Rows listed before any login: the offline roster of a global account. */
export const SEED_MODELS: readonly ProviderModelConfig[] = (() => {
	const roster = seedRoster({});
	return FACTORY_DROID_REGISTRY.filter(model => roster.routes.has(model.id)).map(model => toModelConfig(model));
})();

/**
 * `fetchDynamicModels`: the account's live roster. Without a login, or when
 * Factory cannot be reached, it fails, so omp keeps the offline rows and
 * retries soon instead of caching an unproven list.
 */
export async function fetchFactoryDroidModels(apiKey: string | undefined): Promise<readonly ProviderModelConfig[]> {
	// Without a login there is nothing to discover; failing keeps omp from
	// caching the offline rows as this provider's list after a login.
	if (!apiKey) throw new Error("No Factory Droid login; run `omp login factory-droid` to list the account's models");
	const key = parseFactoryDroidKey(apiKey);
	requireFactoryOrganization(key);
	const roster = await accountRoster(key);
	if (!roster) throw new Error("Factory feature flags could not be read; the Factory model list was not refreshed");
	return FACTORY_DROID_REGISTRY.filter(model => roster.routes.has(model.id)).map(model => toModelConfig(model, key));
}
