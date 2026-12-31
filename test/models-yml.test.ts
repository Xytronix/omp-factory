/**
 * Factory models a user writes into `models.yml`: with a stored login omp must
 * hand every request to the extension instead of building it itself.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { shouldUseOpenAiRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction/openai";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { BUILT_IN_API, PROVIDER_API, PROVIDER_BASE_URL, PROVIDER_ID } from "../src/constants";
import { generateFactoryDroidImage } from "../src/images";
import { registerFactoryDroidProvider } from "../src/provider";
import { factoryDroidUsageProvider } from "../src/usage";
import { type CapturedRequest, factoryFetch, factoryModel, responsesChunks, run, workosJwt } from "./helpers";

let dir = "";
let storage: AuthStorage;

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-factory-models-"));
	process.env.OMP_FACTORY_STATE_DIR = dir;
	storage = await AuthStorage.create(path.join(dir, "auth.db"));
	await storage.credentials.set(PROVIDER_ID, [
		{
			type: "oauth",
			access: workosJwt({ sub: "user_1", external_org_id: "org-1" }),
			refresh: "r",
			expires: Date.now() + 3_600_000,
			accountId: "user_1",
			orgId: "org-1",
		},
	]);
});
afterEach(() => {
	storage.close();
	delete process.env.OMP_FACTORY_STATE_DIR;
	fs.rmSync(dir, { recursive: true, force: true });
});

/** The provider's rows as omp serves them with `config` as its `models.yml`. */
async function rows(config: object, replacesBuiltIn = false): Promise<Map<string, Model>> {
	const file = path.join(dir, `models-${Bun.hash(JSON.stringify(config))}.yml`);
	fs.writeFileSync(file, JSON.stringify({ providers: config }));
	const registry = new ModelRegistry(storage, file);
	registerFactoryDroidProvider(
		{
			logger: { warn() {}, info() {}, error() {}, debug() {} },
			on() {},
			registerProvider: (name: string, provider: Parameters<ExtensionAPI["registerProvider"]>[1]) =>
				registry.registerProvider(name, provider, "omp-factory-test"),
		} as unknown as ExtensionAPI,
		replacesBuiltIn,
	);
	// As a session does once its extensions are loaded; until then omp leaves out the rows of models.yml.
	await registry.refresh("offline");
	const listed = new Map(registry.getAll().filter(model => model.provider === PROVIDER_ID).map(model => [model.id, model]));
	registry.unregisterProvider(PROVIDER_ID);
	return listed;
}

const COMPACTION = {
	enabled: true,
	api: "openai-responses",
	endpoint: "https://api.factory.ai/api/llm/o/v1/responses/compact",
	v2StreamingEnabled: true,
	v2Endpoint: "https://prem.factory.ai/api/llm/o/v1/responses",
};

describe("Factory models in models.yml", () => {
	it.each([false, true])("own rows with their own key go through the extension (takeover %p)", async takeover => {
		const listed = await rows(
			{
				[PROVIDER_ID]: {
					baseUrl: "https://api.factory.ai/api/llm/o/v1",
					apiKey: "own-key",
					models: [
						{ id: "my-row", api: "openai-responses" },
						{ id: "gpt-5.4", api: "openai-responses" },
						{ id: "claude-opus-5-5", api: "anthropic-messages", baseUrl: "https://api.eu.factory.ai/api/llm/a" },
						{ id: "gemini-3.8-flash", api: "google-generative-ai", baseUrl: "https://prem.factory.ai/api/llm/g/v1" },
					],
				},
			},
			takeover,
		);
		for (const id of ["my-row", "gpt-5.4", "claude-opus-5-5", "gemini-3.8-flash"]) {
			expect([id, listed.get(id)?.api, listed.get(id)?.baseUrl]).toEqual([id, takeover ? BUILT_IN_API : PROVIDER_API, PROVIDER_BASE_URL]);
		}
	});

	it("a session that picked its model before the extension loaded is moved to the extension's row", async () => {
		const file = path.join(dir, "early.yml");
		const own = { baseUrl: "https://api.factory.ai/api/llm/o/v1", apiKey: "own-key", models: [{ id: "gpt-5.4", api: "openai-responses" }] };
		fs.writeFileSync(file, JSON.stringify({ providers: { [PROVIDER_ID]: own } }));
		const registry = new ModelRegistry(storage, file);
		const early = registry.find(PROVIDER_ID, "gpt-5.4");
		expect(early?.api).toBe("openai-responses");
		const selected: Model[] = [];
		const started: ((event: object, ctx: object) => unknown)[] = [];
		registerFactoryDroidProvider(
			{
				logger: { warn() {}, info() {}, error() {}, debug() {} },
				on: (event: string, handler: (event: object, ctx: object) => unknown) => {
					if (event === "session_start") started.push(handler);
				},
				setModel: async (model: Model) => selected.push(model) > 0,
				registerProvider: (name: string, provider: Parameters<ExtensionAPI["registerProvider"]>[1]) =>
					registry.registerProvider(name, provider, "omp-factory-test"),
			} as unknown as ExtensionAPI,
			false,
		);
		await registry.refresh("offline");
		for (const handler of started) await handler({}, { model: early, modelRegistry: registry });
		expect(selected.map(model => [model.id, model.api, model.baseUrl])).toEqual([["gpt-5.4", PROVIDER_API, PROVIDER_BASE_URL]]);
		// The right row is left alone.
		for (const handler of started) await handler({}, { model: selected[0], modelRegistry: registry });
		expect(selected).toHaveLength(1);
		registry.unregisterProvider(PROVIDER_ID);
	});

	it("an api override does not take a listed row off the extension", async () => {
		const listed = await rows({ [PROVIDER_ID]: { modelOverrides: { "gpt-5.4": { api: "openai-responses" } } } });
		expect(listed.get("gpt-5.4")).toMatchObject({ api: PROVIDER_API, baseUrl: PROVIDER_BASE_URL });
	});

	it("no row compacts at a Factory address", async () => {
		const gateway = { id: "elsewhere", api: "openai-responses", baseUrl: "https://gateway.example.test/v1" };
		const listed = await rows({ [PROVIDER_ID]: { baseUrl: "https://api.factory.ai", apiKey: "own-key", remoteCompaction: COMPACTION, models: [gateway] } });
		expect(listed.size).toBeGreaterThan(10);
		for (const model of listed.values()) {
			expect([model.id, shouldUseOpenAiRemoteCompaction(model), model.remoteCompaction]).toEqual([model.id, false, undefined]);
		}
		expect(listed.get("elsewhere")).toMatchObject({ api: "openai-responses", baseUrl: gateway.baseUrl });
	});
});

describe("a Factory key without an organization", () => {
	const apiKey = "own-key";
	const hello = { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as Context;

	it("sends nothing to Factory", async () => {
		const sent: string[] = [];
		const fetchImpl = (async (input: string | URL | Request) => {
			sent.push(String(input));
			return new Response("{}", { status: 500 });
		}) as unknown as Parameters<typeof run>[2];
		const message = await run(factoryModel("gpt-5.4"), hello, fetchImpl, { apiKey });
		expect(message.errorMessage).toContain("omp login factory-droid");
		await expect(
			generateFactoryDroidImage(factoryModel("gpt-image-2.6-flare"), { prompt: "x" }, { apiKey, fetch: fetchImpl }),
		).rejects.toThrow("omp login factory-droid");
		const usage = { provider: PROVIDER_ID, credential: { type: "oauth", accessToken: apiKey } };
		await factoryDroidUsageProvider.fetchUsage(usage as never, { fetch: fetchImpl } as never);
		expect(sent).toEqual([]);
	});

	it("still works when the token itself names the organization", async () => {
		const captured: CapturedRequest[] = [];
		const token = workosJwt({ external_org_id: "org-claim", sub: "user_c" });
		await run(factoryModel("gpt-5.4"), hello, factoryFetch(captured, responsesChunks("ok")), { apiKey: JSON.stringify({ token }) });
		expect(captured[0].headers["x-factory-org-id"]).toBe("org-claim");
	});
});
