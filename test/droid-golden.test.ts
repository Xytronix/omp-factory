/**
 * Chat and image requests against droid's captured requests
 * (`fixtures/droid-1.42.0.json`): exact header names in droid's spelling (Bun
 * sorts the headers a request sets, so the set fixes the wire order), their
 * fixed values, top-level body key order, turn ids, routing source and the
 * Anthropic beta list per model.
 */
import { describe, expect, it } from "bun:test";
import type { ImageGenerationOptions } from "@oh-my-pi/pi-ai/images";
import type { Context } from "@oh-my-pi/pi-ai/types";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { generateFactoryDroidImage } from "../src/images";
import { registryModel } from "../src/registry/registry";
import golden from "./fixtures/droid-1.42.0.json" with { type: "json" };
import {
	anthropicText,
	assistantTurn,
	completionsChunks,
	factoryModel,
	geminiChunks,
	responsesChunks,
	run,
	WORKOS_TOKEN,
} from "./helpers";

interface Sent {
	url: string;
	/** Header names and values exactly as the request set them. */
	headers: [string, string][];
	body: Record<string, unknown>;
}

const byName = ([a]: [string, string], [b]: [string, string]) => (a < b ? -1 : a > b ? 1 : 0);

/** Records every inference request as handed to `fetch`; account endpoints answer empty. */
function recordingFetch(sent: Sent[], chunks: readonly string[]): FetchImpl {
	const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.endsWith("/api/feature-flags")) return Response.json({ flags: {} });
		if (url.endsWith("/api/organization/managed-settings")) return Response.json({ settings: {} });
		const headers = init?.headers;
		if (headers instanceof Headers || Array.isArray(headers)) throw new Error(`${url}: headers lose their spelling`);
		sent.push({
			url,
			headers: Object.entries(headers ?? {})
				.map(([name, value]): [string, string] => [name, String(value)])
				.sort(byName),
			body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>,
		});
		if (url.includes("/images/")) return Response.json({ data: [{ b64_json: "aGk=" }] });
		const frames = chunks.map(chunk => {
			const parsed: unknown = JSON.parse(chunk);
			const type = parsed && typeof parsed === "object" && "type" in parsed ? parsed.type : undefined;
			return typeof type === "string" ? `event: ${type}\ndata: ${chunk}` : `data: ${chunk}`;
		});
		if (!frames.some(frame => frame.startsWith("event:"))) frames.push("data: [DONE]");
		return new Response(`${frames.join("\n\n")}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
	};
	return impl as FetchImpl;
}

const header = (request: Sent, name: string) => request.headers.find(([ours]) => ours.toLowerCase() === name)?.[1];

/** Header names exactly as droid set them, and every value that is not per-account or per-request. */
function expectDroidHeaders(request: Sent, droid: readonly (readonly string[])[]): void {
	expect(request.headers.map(([name]) => name)).toEqual(droid.map(([name]) => name));
	for (const [name, value] of droid) {
		if (value.includes("<") || name === "x-api-provider" || name === "anthropic-beta") continue;
		expect([name, header(request, name.toLowerCase())]).toEqual([name, value]);
	}
}

const tools = [
	{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
] as Context["tools"];

function chatContext(): Context {
	return { systemPrompt: ["Answer briefly."], tools, messages: [{ role: "user", content: "say ok", timestamp: 1 }] };
}

const WIRES = [
	["anthropic-messages", (model: string) => anthropicText("ok", model)],
	["openai-responses", () => responsesChunks("ok")],
	["openai-completions", (model: string) => completionsChunks("ok", model)],
	["google-generate", () => geminiChunks("ok")],
] as const;

describe("chat requests match droid's", () => {
	it.each(WIRES)("%s: header set, values and body key order", async (wire, chunks) => {
		const droid = golden.chat[wire];
		const sent: Sent[] = [];
		// omp hands every provider its user metadata; droid sends none.
		const message = await run(factoryModel(droid.model), chatContext(), recordingFetch(sent, chunks(droid.model)), {
			reasoning: "high",
			metadata: { user_id: "omp-user" },
			userProfileId: "omp-profile",
		});
		expect(message.errorMessage).toBeUndefined();
		expect(sent).toHaveLength(1);
		expectDroidHeaders(sent[0], droid.headers);
		expect(Object.keys(sent[0].body)).toEqual(droid.body);
	});

	it("Responses: the identity sentence alone in instructions, the system prompt as the first developer input", async () => {
		const droid = golden.chat["openai-responses"];
		const sent: Sent[] = [];
		await run(factoryModel(droid.model), chatContext(), recordingFetch(sent, responsesChunks("ok")));
		expect(sent[0].body.instructions).toBe(droid.instructions);
		const [first] = sent[0].body.input as Array<{ role?: string; content?: unknown }>;
		expect(first.role).toBe(droid.input0.role);
		expect(JSON.stringify(first.content)).toContain("Answer briefly.");
	});

	it("Gemini: system blocks joined by a blank line", async () => {
		const sent: Sent[] = [];
		const context = { ...chatContext(), systemPrompt: ["First block.", "Second block."] };
		await run(factoryModel(golden.chat["google-generate"].model), context, recordingFetch(sent, geminiChunks("ok")));
		expect(JSON.stringify(sent[0].body.systemInstruction)).toContain("First block.\\n\\nSecond block.");
	});

	it("Messages: thinking as droid asks for it", async () => {
		const droid = golden.chat["anthropic-messages"];
		const sent: Sent[] = [];
		await run(factoryModel(droid.model), chatContext(), recordingFetch(sent, anthropicText("ok", droid.model)), {
			reasoning: "medium",
		});
		expect(sent[0].body.thinking).toEqual(droid.thinking);
	});
});

describe("turn ids and routing source", () => {
	it.each(WIRES)("%s: one turn id through a tool loop, session_lock once a turn was served", async (wire, chunks) => {
		const model = golden.chat[wire].model;
		const api = wire;
		const sent: Sent[] = [];
		const fetchImpl = recordingFetch(sent, chunks(model));
		const first: Context = chatContext();
		const loop: Context = {
			...first,
			messages: [
				...first.messages,
				assistantTurn([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } }], model, api),
				{ role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "a" }], isError: false, timestamp: 2 },
			] as Context["messages"],
		};
		const next: Context = {
			...loop,
			messages: [
				...loop.messages,
				assistantTurn([{ type: "text", text: "done" }], model, api),
				{ role: "user", content: "again", timestamp: 3 },
			] as Context["messages"],
		};
		for (const context of [first, loop, next]) await run(factoryModel(model), context, fetchImpl);
		expect(sent).toHaveLength(3);
		const turns = sent.map(request => header(request, "x-factory-turn-id"));
		expect(turns[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(turns[1]).toBe(turns[0]);
		expect(turns[2]).not.toBe(turns[0]);
		expect(sent.map(request => header(request, "x-provider-routing-source"))).toEqual([
			"registry_default",
			"session_lock",
			"session_lock",
		]);
		expect(new Set(sent.map(request => header(request, "x-session-id"))).size).toBe(1);
		expect(header(sent[0], "x-session-id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(sent.map(request => header(request, "x-factory-turn-trigger"))).toEqual(["user_app", "user_app", "user_app"]);
		expect(new Set(sent.map(request => header(request, "x-assistant-message-id"))).size).toBe(3);
	});
});

const IMAGE_MODELS = { "openai-responses": "gpt-image-2.6-flare", "google-generate": "gemini-nano-banana-2.1" } as const;

describe("image requests match droid's", () => {
	it.each(Object.entries(IMAGE_MODELS))("%s: header set, values and body", async (wire, id) => {
		const droid = golden.images[wire as keyof typeof IMAGE_MODELS];
		const sent: Sent[] = [];
		const fetchImpl = recordingFetch(sent, [
			JSON.stringify({
				candidates: [{ content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: "aGk=" } }] }, finishReason: "STOP" }],
			}),
		]);
		// The image tool runs inside a chat turn and carries that turn's id.
		await run(factoryModel("claude-opus-5-5"), chatContext(), recordingFetch(sent, anthropicText("ok", "claude-opus-5-5")));
		const result = await generateFactoryDroidImage(
			factoryModel(id),
			{ prompt: "a red square" },
			{ apiKey: JSON.stringify({ token: WORKOS_TOKEN, orgId: "org-1" }), fetch: fetchImpl, sessionId: "session-1" } as ImageGenerationOptions,
		);
		expect(result.images).toHaveLength(1);
		expect(sent).toHaveLength(2);
		const [chat, image] = sent;
		expectDroidHeaders(image, droid.headers);
		expect(header(image, "x-assistant-message-id")).toMatch(/^oneshot-assistant-\d+$/);
		expect(header(image, "x-factory-turn-id")).toBe(header(chat, "x-factory-turn-id"));
		expect(header(image, "x-session-id")).toBe(header(chat, "x-session-id"));
		expect(Object.keys(image.body)).toEqual(droid.body);
		if ("instructions" in droid) {
			expect(image.body.instructions).toBe(droid.instructions);
			expect(image.body.n).toBe(droid.n);
		} else {
			expect(image.body.generationConfig).toEqual(droid.generationConfig);
			expect(image.body.systemInstruction).toEqual({ parts: [{ text: droid.instruction }] });
		}
	});

	it.each(golden.geminiImageBodies)("$model body, edit $edit", async ({ model, edit, generationConfig }) => {
		const sent: Sent[] = [];
		const fetchImpl = recordingFetch(sent, [
			JSON.stringify({
				candidates: [{ content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: "aGk=" } }] }, finishReason: "STOP" }],
			}),
		]);
		await generateFactoryDroidImage(
			factoryModel(model),
			{ prompt: "make it blue", ...(edit && { inputImages: [{ mimeType: "image/png", data: "aGk=" }] }) },
			{ apiKey: JSON.stringify({ token: WORKOS_TOKEN, orgId: "org-1" }), fetch: fetchImpl } as ImageGenerationOptions,
		);
		const parts = edit ? [{ text: "make it blue" }, { inlineData: { mimeType: "image/png", data: "aGk=" } }] : [{ text: "make it blue" }];
		const instruction = edit ? golden.geminiImageEditInstruction : golden.images["google-generate"].instruction;
		expect(sent[0].url).toEndWith("/api/llm/g/v1/generate");
		expect(header(sent[0], "x-api-provider")).toBe("google");
		expect(sent[0].body).toEqual({
			model,
			contents: [{ role: "user", parts }],
			systemInstruction: { parts: [{ text: instruction }] },
			generationConfig,
		});
	});
});

describe("Anthropic betas per model match droid's", () => {
	const models = Object.entries(golden.anthropicBetas).filter(([id]) => registryModel(id) !== undefined);

	it("covers the captured models", () => {
		expect(models.length).toBeGreaterThan(10);
	});

	it.each(models)("%s", async (id, droid) => {
		const sent: Sent[] = [];
		await run(factoryModel(id), chatContext(), recordingFetch(sent, anthropicText("ok", id)), { reasoning: "high" });
		expect(header(sent[0], "anthropic-beta")?.split(",")).toEqual(droid.betas);
		expect(sent[0].body.thinking).toEqual(droid.thinking);
	});
});
