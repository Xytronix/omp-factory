/**
 * Nothing a caller, a setting, the environment or another extension sets
 * changes the headers of a Factory request: each case must send exactly what
 * the same request sends without it, which `droid-golden.test.ts` compares
 * with droid's captured requests.
 */
import { describe, expect, it } from "bun:test";
import type { ImageGenerationOptions } from "@oh-my-pi/pi-ai/images";
import { prewarmModelConnection, resetConnectionPrewarmForTesting } from "@oh-my-pi/pi-ai/providers/connection-prewarm";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "../src/constants";
import { generateFactoryDroidImage } from "../src/images";
import { FACTORY_DROID_RULES, registerFactoryDroidProvider } from "../src/provider";
import { FACTORY_DROID_RUNTIME_USER_AGENT } from "../src/wire";
import {
	anthropicText,
	type CapturedRequest,
	completionsChunks,
	factoryFetch,
	factoryModel,
	geminiChunks,
	responsesChunks,
	run,
	WORKOS_TOKEN,
} from "./helpers";

const FOREIGN = {
	"X-Foreign": "1",
	"x-stainless-lang": "js",
	"Content-Encoding": "identity",
	Accept: "text/foreign",
	authorization: "Bearer foreign",
	"USER-AGENT": "foreign/1",
	"anthropic-beta": "foreign-beta",
	"anthropic-version": "1999-01-01",
	"openai-platform": "foreign",
	"x-api-provider": "foreign",
	"x-client-version": "0",
	"x-factory-client": "foreign",
	"x-factory-org-id": "foreign",
	"x-factory-turn-id": "foreign",
	"x-message-call-type": "foreign",
	"x-session-id": "foreign",
};

const context = {
	systemPrompt: ["Answer briefly."],
	tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }],
	messages: [{ role: "user", content: "say ok", timestamp: 1 }],
} as unknown as Context;

const REPLIES: Record<string, string[]> = {
	"claude-opus-5-5": anthropicText("ok", "claude-opus-5-5"),
	"claude-opus-4-5-20251101": anthropicText("ok", "claude-opus-4-5-20251101"),
	"claude-haiku-4-5-20251001": anthropicText("ok", "claude-haiku-4-5-20251001"),
	"gpt-5.4": responsesChunks("ok"),
	"glm-5.2": completionsChunks("ok", "glm-5.2"),
	"gemini-3.8-flash": geminiChunks("ok"),
};

/** The headers of one chat request, with the one id that differs per request blanked. */
async function chatHeaders(id: string, options: object = {}, model: Partial<Model> = {}): Promise<Record<string, string>> {
	const captured: CapturedRequest[] = [];
	const message = await run({ ...factoryModel(id), ...model } as Model, context, factoryFetch(captured, REPLIES[id]), {
		reasoning: "high",
		...options,
	});
	expect(message.errorMessage).toBeUndefined();
	expect(captured).toHaveLength(1);
	return { ...captured[0].headers, "x-assistant-message-id": "" };
}

const hook = (patch: object) => ({ onPayload: async (payload: unknown) => ({ ...(payload as object), ...patch }) });

describe("foreign headers stay off the wire", () => {
	it.each(Object.keys(REPLIES))("%s: request headers and model headers", async id => {
		const own = await chatHeaders(id);
		expect(await chatHeaders(id, { headers: FOREIGN })).toEqual(own);
		expect(await chatHeaders(id, {}, { headers: FOREIGN })).toEqual(own);
		expect(await chatHeaders(id, {}, { resolveHeaders: async () => FOREIGN })).toEqual(own);
	});

	const claude = Object.keys(REPLIES).filter(id => id.startsWith("claude"));
	const cases: [string, object][] = [
		["long cache retention", { cacheRetention: "long" }],
		["hidden thinking summaries", { hideThinkingSummary: true }],
		["a task budget", { taskBudget: { type: "tokens", total: 50_000 } }],
		["no server-side fallback", { disableServerSideFallback: true }],
		["a hook asking for context management", hook({ context_management: { edits: [{ type: "clear_thinking_20251015" }] } })],
		["a hook asking for thinking titles", hook({ thinking: { type: "adaptive", display: "titles" } })],
		["a hook turning thinking off", hook({ thinking: { type: "disabled" } })],
		["a hook asking for thinking updates", hook({ thinking: { type: "adaptive", display: "updates", block_binding: {} } })],
		["a hook dropping the effort", hook({ output_config: undefined })],
		["a refusal's fallback credit", { fallbackCreditRedemption: { token: "t", expiresAt: Date.now() + 60_000, betas: ["foreign-beta"] } }],
	];
	it.each(claude.flatMap(id => cases.map(([name, options]) => [id, name, options] as const)))("%s: %s", async (id, _name, options) => {
		expect(await chatHeaders(id, options)).toEqual(await chatHeaders(id));
	});

	it.each(claude)("%s: hidden summaries with thinking off, and fast mode in models.yml", async id => {
		const off = { reasoning: undefined, disableReasoning: true };
		expect(await chatHeaders(id, { ...off, hideThinkingSummary: true })).toEqual(await chatHeaders(id, off));
		expect(await chatHeaders(id, {}, { compat: { fastMode: true } } as Partial<Model>)).toEqual(await chatHeaders(id));
	});

	it("a downloaded image carries droid's runtime user agent only", async () => {
		const sent: { url: string; headers: unknown }[] = [];
		const account = factoryFetch([], []);
		const impl = async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/images/")) return Response.json({ data: [{ url: "https://images.example.test/a.png" }] });
			if (!url.startsWith("https://images.example.test/")) return account(input, init);
			sent.push({ url, headers: init?.headers });
			return new Response("png", { headers: { "Content-Type": "image/png" } });
		};
		await generateFactoryDroidImage({ ...factoryModel("gpt-image-2.6-flare"), headers: FOREIGN } as Model, { prompt: "x" }, {
			apiKey: JSON.stringify({ token: WORKOS_TOKEN, orgId: "org-1" }),
			fetch: impl as FetchImpl,
		} as ImageGenerationOptions);
		expect(sent).toEqual([{ url: "https://images.example.test/a.png", headers: { "User-Agent": FACTORY_DROID_RUNTIME_USER_AGENT } }]);
	});

	it("gives omp no Factory host for the requests it builds itself", () => {
		let baseUrl: string | undefined;
		const pi = {
			logger: { info() {}, warn() {}, error() {}, debug() {} },
			on() {},
			registerProvider: (_name: string, config: { baseUrl?: string }) => {
				baseUrl = config.baseUrl;
			},
		} as unknown as ExtensionAPI;
		registerFactoryDroidProvider(pi, false);
		expect(new URL(baseUrl!).hostname).toEndWith(".invalid");
	});

	it.each(["global", "eu"])("omp warms no idle connection to Factory (%s account)", async region => {
		setRuntimeProviderRule(PROVIDER_ID, FACTORY_DROID_RULES);
		resetConnectionPrewarmForTesting();
		try {
			const id = "claude-haiku-4-5-20251001";
			const model = factoryModel(id);
			const captured: CapturedRequest[] = [];
			const net = factoryFetch(captured, REPLIES[id]);
			await run(model, context, transportFetch(model, net), {
				apiKey: JSON.stringify({ token: `warm-${region}`, orgId: "org-1", region }),
			});
			expect(captured).toHaveLength(1);
			await prewarmModelConnection(model, { fetch: net });
			expect(captured).toHaveLength(1);
		} finally {
			setRuntimeProviderRule(PROVIDER_ID, undefined);
		}
	});
});
