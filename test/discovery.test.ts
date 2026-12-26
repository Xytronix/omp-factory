import { describe, expect, it } from "bun:test";
import { fetchAccountRoster, fetchFactoryDroidModels, SEED_MODELS, seedRoster, toModelConfig } from "../src/discovery";
import { FACTORY_DROID_REGISTRY, registryModel } from "../src/registry/registry";
import { factoryFetch, workosJwt } from "./helpers";

const key = (token = workosJwt({ external_org_id: "org-1", sub: "user_d" })) => ({ token, orgId: "org-1" });

describe("registry", () => {
	it("serves every model on one of Factory's four wires with a route per upstream", () => {
		expect(FACTORY_DROID_REGISTRY.length).toBeGreaterThan(50);
		for (const model of FACTORY_DROID_REGISTRY) {
			expect(["openai-completions", "openai-responses", "anthropic-messages", "google-generate"]).toContain(model.policy.wire);
			for (const upstream of model.policy.rotation) expect(model.routes[upstream]).toBeDefined();
		}
	});
});

describe("plan rate", () => {
	it.each([
		["claude-opus-5-6", 1.6, "claude_opus_5_6"],
		["claude-sonnet-5-6", 0.8, "claude_sonnet_5_6"],
		["gpt-6.3-astra", 3.2, "gpt_6_3_astra"],
		["gpt-6.2-sol-ultrafast", 2.4, "gpt_6_2_sol_ultrafast"],
		["ergo-1.0", 0.4, "amazon_ergo_1_0"],
	] as const)("%s needs its own flag, org policy and mandatory reasoning", async (id, rate, flag) => {
		expect(toModelConfig(registryModel(id)!)).toMatchObject({
			planRate: { rate },
			thinking: { requiresEffort: true, defaultLevel: "medium", efforts: ["low", "medium", "high", "xhigh", "max"] },
		});
		const listed = async (enabled: boolean, blockedModelIds: string[]) => {
			const settings = { settings: { modelPolicy: { allowAllFactoryModels: true, blockedModelIds } } };
			const roster = await fetchAccountRoster(key(), factoryFetch([], [], { flags: { [flag]: enabled }, settings }));
			return roster?.routes.has(id);
		};
		expect(await listed(true, [])).toBe(true);
		expect(await listed(false, [])).toBe(false);
		expect(await listed(true, [id])).toBe(false);
	});

	it("shows the Standard Credits rate and its dated changes as the plan rate", () => {
		expect(toModelConfig(registryModel("gpt-5.6-sol")!)).toMatchObject({
			planRate: {
				rate: 2,
				changes: [
					{ effectiveFrom: 1787356800000, rate: 1.6 },
					{ effectiveFrom: 1795305600000, rate: 2 },
				],
			},
		});
		const flash = toModelConfig(registryModel("gemini-3.5-flash")!) as { planRate?: unknown };
		expect(flash.planRate).toEqual({ rate: 0.6 });
	});
});

describe("wire api", () => {
	it("names the shared wire of chat rows and none for the Gemini route or image rows", () => {
		expect(toModelConfig(registryModel("gpt-5.6-sol")!)).toMatchObject({ wireApi: "openai-responses" });
		expect("wireApi" in toModelConfig(registryModel("gemini-3.5-flash")!)).toBe(false);
		expect("wireApi" in toModelConfig(registryModel("gpt-image-2.6-flare")!)).toBe(false);
	});
});

describe("seed roster", () => {
	it("hides feature-gated, opt-in and image models until an account proves access", () => {
		const roster = seedRoster({});
		expect(roster.routes.has("kimi-k3")).toBe(true);
		expect(roster.routes.has("claude-haiku-5-5")).toBe(false);
		expect(roster.routes.has("gpt-image-2.6-flare")).toBe(false);
		expect(SEED_MODELS.every(model => model.api === undefined)).toBe(true);
	});

	it("narrows routes and limits to an EU inference region", () => {
		const roster = seedRoster({ region: "eu" });
		for (const [id, route] of roster.routes) {
			const entry = registryModel(id);
			for (const upstream of route.rotation) expect(entry?.policy.regionUpstreams.eu).toContain(upstream);
		}
	});
});

describe("live roster", () => {
	it("applies feature flags, the org model policy and policy aliases", async () => {
		const haiku = registryModel("claude-haiku-5-5");
		const flag = haiku?.policy.entitlement.featureFlag ?? "";
		const roster = await fetchAccountRoster(
			key(),
			factoryFetch([], [], {
				flags: { [flag]: true },
				settings: { settings: { modelPolicy: { blockedModelIds: ["kimi-k3"] }, imageGenerationEnabled: false } },
			}),
		);
		expect(roster?.routes.has("claude-haiku-5-5")).toBe(true);
		expect(roster?.routes.has("kimi-k3")).toBe(false);
		expect(roster?.routes.has("gpt-image-2.6-flare")).toBe(false);
	});

	it("keeps an explicitly configured empty rotation from widening", async () => {
		const roster = await fetchAccountRoster(
			key(),
			factoryFetch([], [], { configs: { provider_routing: { models: { "kimi-k3": [] } } } }),
		);
		expect(roster?.routes.has("kimi-k3")).toBe(false);
	});

	it("fails without a login so omp does not cache the offline rows as the account's list", async () => {
		await expect(fetchFactoryDroidModels(undefined)).rejects.toThrow("omp login factory-droid");
	});

	it("returns null when the flags cannot be read", async () => {
		const failing = (async () => new Response("down", { status: 503 })) as unknown as Parameters<typeof fetchAccountRoster>[1];
		expect(await fetchAccountRoster(key(), failing)).toBeNull();
	});

	it("lists image models on an image api omp knows", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = factoryFetch([], [], { settings: { settings: { imageGenerationEnabled: true } } }) as typeof fetch;
		try {
			const models = await fetchFactoryDroidModels(JSON.stringify(key(workosJwt({ external_org_id: "org-1", sub: "user_img" }))));
			const image = models.find(model => model.id === "gpt-image-2.6-flare");
			expect(image).toMatchObject({ api: "openai-images", kind: "image" });
			expect(models.find(model => model.id === "gemini-3-pro-image-preview")).toMatchObject({ api: "google-generative-ai", kind: "image" });
		} finally {
			globalThis.fetch = original;
		}
	});

	// droid 1.42.0's behaviour with an organization policy written before Nano Banana 2.1.
	it.each([
		["blocked old id", { modelPolicy: { blockedModelIds: ["gemini-3-pro-image-preview"] } }, ["gemini-nano-banana-3"]],
		[
			"allowed old id",
			{ modelPolicy: { allowedModelIds: ["gemini-3-pro-image-preview"] } },
			["gemini-nano-banana-2.1", "gemini-3-pro-image-preview"],
		],
		[
			"2.1 allowed beside a blocked old id",
			{ modelPolicy: { allowedModelIds: ["gemini-nano-banana-2.1"], blockedModelIds: ["gemini-3-pro-image-preview"] } },
			["gemini-nano-banana-2.1"],
		],
		[
			"old id in the image allowlist",
			{ imageGenerationAllowedModelIds: ["gemini-3-pro-image-preview"] },
			["gemini-nano-banana-2.1", "gemini-3-pro-image-preview"],
		],
	] as const)("applies Gemini 3 Pro Image policies to Nano Banana 2.1 only: %s", async (_, settings, expected) => {
		const roster = await fetchAccountRoster(key(), factoryFetch([], [], { settings: { settings } }));
		const gemini = [...(roster?.routes.keys() ?? [])].filter(id => id.startsWith("gemini-") && registryModel(id)?.policy.image);
		expect(gemini).toEqual([...expected]);
	});
});
