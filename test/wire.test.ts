import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Context, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { FACTORY_DROID_CLIENT_VERSION } from "../src/wire";
import {
	anthropicText,
	anthropicToolCall,
	assistantTurn,
	type CapturedRequest,
	completionsChunks,
	factoryFetch,
	factoryModel,
	geminiChunks,
	responsesChunks,
	run,
	workosJwt,
} from "./helpers";

const hello: Context = { messages: [{ role: "user", content: "say ok", timestamp: 1 }] };

const tools: Context["tools"] = [
	{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
	{ name: "bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } } } },
] as Context["tools"];

describe("wire selection", () => {
	it.each([
		["claude-opus-5-6", "claude-opus-5-5"],
		["claude-sonnet-5-6", "claude-sonnet-5-5"],
	])("%s sends its own id, default effort and refusal fallback to %s", async (id, fallback) => {
		const captured: CapturedRequest[] = [];
		const flags = { [fallback.replaceAll("-", "_")]: true };
		// Rosters are cached per account, so each case signs in to its own.
		const apiKey = JSON.stringify({ token: workosJwt({ external_org_id: `org-${id}`, sub: "user_1" }), orgId: `org-${id}` });
		const message = await run(factoryModel(id), hello, factoryFetch(captured, anthropicText("ok", id), { flags }), { apiKey });
		expect(message.errorMessage).toBeUndefined();
		expect(captured[0].url).toBe("https://prem.factory.ai/api/llm/a/v1/messages");
		expect(captured[0].body).toMatchObject({
			model: id,
			thinking: { type: "adaptive", display: "updates" },
			output_config: { effort: "medium" },
			fallbacks: [{ model: fallback }],
		});
	});

	it.each([
		["claude-haiku-4-5-20251001", "https://prem.factory.ai/api/llm/a/v1/messages", "anthropic", "registry_default", anthropicText("ok", "claude-haiku-4-5-20251001")],
		["gpt-6-luna-fast", "https://prem.factory.ai/api/llm/o/v1/responses", "openai", "registry_default", responsesChunks("ok")],
		["kimi-k3", "https://prem.factory.ai/api/llm/o/v1/chat/completions", "fireworks", "registry_default", completionsChunks("ok", "kimi-k3")],
		// Like every route, Gemini's first request takes the registry order; droid
		// sends `session_lock` only once a turn has been served.
		["gemini-3.5-flash", "https://prem.factory.ai/api/llm/g/v1/generate", "google", "registry_default", geminiChunks("ok")],
	])("%s goes to its family's route and first upstream", async (id, url, upstream, routingSource, chunks) => {
		const captured: CapturedRequest[] = [];
		const message = await run(factoryModel(id), hello, factoryFetch(captured, chunks));
		expect(message.errorMessage).toBeUndefined();
		expect(captured).toHaveLength(1);
		const [request] = captured;
		expect(request.url).toBe(url);
		expect(request.headers["x-api-provider"]).toBe(upstream);
		expect(request.headers["user-agent"]).toBe(`factory-cli/${FACTORY_DROID_CLIENT_VERSION}`);
		expect(request.headers["x-factory-client"]).toBe("cli");
		expect(request.headers["x-factory-org-id"]).toBe("org-1");
		expect(request.headers["x-provider-routing-source"]).toBe(routingSource);
		expect(request.headers.authorization).toStartWith("Bearer ");
		expect(request.headers["x-api-key"]).toBeUndefined();
		expect(Object.keys(request.headers).some(name => name.startsWith("x-stainless"))).toBe(false);
	});

	it("follows the account's EU residency", async () => {
		const captured: CapturedRequest[] = [];
		await run(factoryModel("claude-haiku-4-5-20251001"), hello, factoryFetch(captured, anthropicText("ok")), {
			apiKey: JSON.stringify({ token: "t", region: "eu", inferenceRegion: "global", orgId: "org-1" }),
		});
		expect(captured[0].url).toBe("https://api.eu.factory.ai/api/llm/a/v1/messages");
	});

	it("routes by the account's live configured order", async () => {
		const captured: CapturedRequest[] = [];
		await run(
			factoryModel("claude-haiku-4-5-20251001"),
			hello,
			factoryFetch(captured, anthropicText("ok"), {
				configs: { provider_routing: { models: { "claude-haiku-4-5-20251001": ["bedrock_anthropic", "anthropic"] } } },
			}),
			{ apiKey: JSON.stringify({ token: "live-order", orgId: "org-1" }) },
		);
		expect(captured[0].headers["x-api-provider"]).toBe("bedrock_anthropic");
		expect(captured[0].headers["x-provider-routing-source"]).toBe("configured_order");
	});
});

describe("tool names on the wire", () => {
	it("declares Droid names on Messages and returns calls under the caller's names", async () => {
		const captured: CapturedRequest[] = [];
		const message = await run(
			factoryModel("claude-haiku-4-5-20251001"),
			{ ...hello, tools },
			factoryFetch(captured, anthropicToolCall("Execute", { command: "ls" })),
		);
		const declared = (captured[0].body.tools as Array<{ name: string }>).map(tool => tool.name);
		expect(declared).toEqual(["Read", "Execute"]);
		const call = message.content.find(block => block.type === "toolCall");
		expect(call?.type === "toolCall" && call.name).toBe("bash");
	});

	it("renames replayed calls and results on chat completions", async () => {
		const captured: CapturedRequest[] = [];
		const context: Context = {
			tools,
			messages: [
				{ role: "user", content: "list", timestamp: 1 },
				assistantTurn([{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }], "kimi-k3", "openai-completions"),
				{ role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "a" }], isError: false, timestamp: 2 },
			],
		} as unknown as Context;
		await run(factoryModel("kimi-k3"), context, factoryFetch(captured, completionsChunks("done", "kimi-k3")));
		const body = JSON.stringify(captured[0].body);
		expect(body).toContain('"name":"Execute"');
		expect(body).not.toContain('"name":"bash"');
		expect(captured[0].headers["x-provider-routing-source"]).toBe("session_lock");
	});

	it("declares Droid names on the Gemini route", async () => {
		const captured: CapturedRequest[] = [];
		await run(factoryModel("gemini-3.5-flash"), { ...hello, tools }, factoryFetch(captured, geminiChunks("ok")));
		const declarations = (captured[0].body.tools as Array<{ functionDeclarations: Array<{ name: string }> }>)[0]
			.functionDeclarations;
		expect(declarations.map(declaration => declaration.name)).toEqual(["Read", "Execute"]);
	});
});

describe("route compat the extension applies", () => {
	it("sends the effort beta only on routes that expect it", async () => {
		const model = factoryModel("claude-opus-4-6");
		const direct: CapturedRequest[] = [];
		await run(model, hello, factoryFetch(direct, anthropicText("ok", "claude-opus-4-6")), { reasoning: "high" });
		expect(direct[0].headers["x-api-provider"]).toBe("anthropic");
		expect(direct[0].headers["anthropic-beta"] ?? "").not.toContain("effort-2025-11-24");

		const vertex: CapturedRequest[] = [];
		await run(
			model,
			hello,
			factoryFetch(vertex, anthropicText("ok", "claude-opus-4-6"), {
				configs: { provider_routing: { models: { "claude-opus-4-6": ["vertex_anthropic"] } } },
			}),
			{ reasoning: "high", apiKey: JSON.stringify({ token: "vertex", orgId: "org-1" }) },
		);
		expect(vertex[0].headers["x-api-provider"]).toBe("vertex_anthropic");
		// Both routes carry the effort in the body; only Vertex expects its beta.
		expect(direct[0].body.output_config).toEqual({ effort: "high" });
		expect(vertex[0].body.output_config).toEqual({ effort: "high" });
		expect(vertex[0].headers["anthropic-beta"]).toContain("effort-2025-11-24");
	});

	it("sends a single space as reasoning on DeepSeek tool-call turns that carried none", async () => {
		const captured: CapturedRequest[] = [];
		const context: Context = {
			tools,
			messages: [
				{ role: "user", content: "list", timestamp: 1 },
				assistantTurn(
					[{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }],
					"deepseek-v4-pro",
					"openai-completions",
				),
				{ role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "a" }], isError: false, timestamp: 2 },
			],
		} as unknown as Context;
		await run(factoryModel("deepseek-v4-pro"), context, factoryFetch(captured, completionsChunks("done", "deepseek-v4-pro")), {
			reasoning: "high",
		});
		const messages = captured[0].body.messages as Array<Record<string, unknown>>;
		const replayed = messages.find(message => message.role === "assistant");
		expect(replayed?.reasoning_content).toBe(" ");
	});
});

describe("regional context window", () => {
	it("serves a row whose window omp's catalog widened past the one Factory serves", async () => {
		// omp 19.8.4's catalog rules list gpt-5.4 at 1M; Factory serves 922k.
		const captured: CapturedRequest[] = [];
		const model = { ...factoryModel("gpt-5.4"), contextWindow: 1_000_000 };
		const message = await run(model, hello, factoryFetch(captured, responsesChunks("ok")));
		expect(message.errorMessage).toBeUndefined();
		expect(captured).toHaveLength(1);
	});

	it("refuses a row listed for a wider region than the account's", async () => {
		const captured: CapturedRequest[] = [];
		const message = await run(factoryModel("glm-5.2"), hello, factoryFetch(captured, completionsChunks("ok", "glm-5.2")), {
			apiKey: JSON.stringify({ token: "t", region: "eu", inferenceRegion: "eu", orgId: "org-1" }),
		});
		expect(message.errorMessage).toContain("200000-token context window in eu");
		expect(captured).toHaveLength(0);
	});
});

describe("OMP_FACTORY_TOOL_NAMES=droid-mcp", () => {
	const mixed = [
		...(tools ?? []),
		{ name: "ast_grep", description: "Search syntax", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
		{ name: "mcp__github__search", description: "Search GitHub", parameters: { type: "object", properties: { q: { type: "string" } } } },
	] as Context["tools"];
	const declaredNames = (request: CapturedRequest) => (request.body.tools as Array<{ name: string }>).map(tool => tool.name);
	let states: Map<string, ProviderSessionState>[] = [];
	const sessionState = () => {
		const state = new Map<string, ProviderSessionState>();
		states.push(state);
		return state;
	};

	beforeEach(() => {
		process.env.OMP_FACTORY_TOOL_NAMES = "droid-mcp";
	});
	afterEach(() => {
		delete process.env.OMP_FACTORY_TOOL_NAMES;
		for (const state of states) for (const entry of state.values()) entry.close();
		states = [];
	});

	it("keeps Droid names and MCP tools, offers the rest through workspace, and returns calls under omp's names", async () => {
		const context: Context = { ...hello, tools: mixed };
		const before = structuredClone(context);
		const captured: CapturedRequest[] = [];
		const message = await run(
			factoryModel("claude-haiku-4-5-20251001"),
			context,
			factoryFetch(captured, anthropicToolCall("workspace___ast_grep", { pattern: "foo($A)" })),
			{ providerSessionState: sessionState(), sessionId: "session-mixed" },
		);
		expect(message.errorMessage).toBeUndefined();
		expect(declaredNames(captured[0]).sort()).toEqual(["Execute", "Read", "mcp__github__search", "workspace___ast_grep"]);
		const call = message.content.find(block => block.type === "toolCall");
		expect(call).toMatchObject({ type: "toolCall", id: "toolu_1", name: "ast_grep", arguments: { pattern: "foo($A)" } });
		expect(context).toEqual(before);
	});

	it("names forced choices by their encoded names", async () => {
		const captured: CapturedRequest[] = [];
		const state = sessionState();
		for (const [choice, sent] of [
			["ast_grep", "workspace___ast_grep"],
			["read", "Read"],
		]) {
			await run(factoryModel("claude-haiku-4-5-20251001"), { ...hello, tools: mixed }, factoryFetch(captured, anthropicText("ok")), {
				providerSessionState: state,
				sessionId: "session-choice",
				toolChoice: { type: "tool", name: choice },
			});
			expect(captured.at(-1)?.body.tool_choice).toMatchObject({ type: "tool", name: sent });
		}
	});

	it("replays workspace calls and results under their projected names with ids and arguments intact", async () => {
		const state = sessionState();
		const first: CapturedRequest[] = [];
		const turn = await run(
			factoryModel("claude-haiku-4-5-20251001"),
			{ ...hello, tools: mixed },
			factoryFetch(first, anthropicToolCall("workspace___ast_grep", { pattern: "x" })),
			{ providerSessionState: state, sessionId: "session-replay" },
		);
		const context: Context = {
			tools: mixed,
			messages: [
				...hello.messages,
				turn,
				{ role: "toolResult", toolCallId: "toolu_1", toolName: "ast_grep", content: [{ type: "text", text: "a.ts" }], isError: false, timestamp: 2 },
			],
		} as unknown as Context;
		const captured: CapturedRequest[] = [];
		const message = await run(factoryModel("claude-haiku-4-5-20251001"), context, factoryFetch(captured, anthropicText("done")), {
			providerSessionState: state,
			sessionId: "session-replay",
		});
		expect(message.errorMessage).toBeUndefined();
		const body = JSON.stringify(captured[0].body);
		expect(body).toContain('{"type":"tool_use","id":"toolu_1","name":"workspace___ast_grep","input":{"pattern":"x"}');
		expect(body).toContain('"tool_use_id":"toolu_1"');
		expect(body).not.toContain('"name":"ast_grep"');
	});
});
