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

// https://docs.factory.com/models: both 5.6 models require effort (medium
// by default), like Opus 5.5. Keep each family's prices and route order.
const opus = models.find(model => model.id === "claude-opus-5-5");
if (!opus) throw new Error("Missing Claude adaptive reasoning profile");
for (const family of ["opus", "sonnet"]) {
	const id = `claude-${family}-5-6`;
	if (models.some(model => model.id === id)) continue;
	const index = models.findIndex(model => model.id === `claude-${family}-5-5`);
	if (index < 0) throw new Error(`Missing Claude ${family} profile`);
	const base = models[index];
	const routes: Record<string, unknown> = {};
	for (const upstream of base.policy.rotation) {
		// The older model's refusal fallback is not a 5.6 route.
		const { fallbacks: _, ...route } = opus.routes[upstream] as Record<string, unknown>;
		routes[upstream] = route;
	}
	models.splice(index, 0, {
		...base,
		id,
		name: base.name.replace("5.5", "5.6"),
		thinking: opus.thinking,
		policy: { ...base.policy, entitlement: { requiresExplicitOptIn: false } },
		routes,
	});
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
