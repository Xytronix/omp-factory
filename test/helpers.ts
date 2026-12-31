import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { PROVIDER_BASE_URL, PROVIDER_ID } from "../src/constants";
import { toModelConfig } from "../src/discovery";
import { registryModel } from "../src/registry/registry";
import { streamFactoryDroid } from "../src/transport/stream";

/** One captured request: URL, lowercased headers, and the parsed JSON body. */
export interface CapturedRequest {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

/** Fake WorkOS-shaped JWT carrying the given claims. */
export function workosJwt(claims: Record<string, unknown> = {}): string {
	const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${b64({ alg: "none" })}.${b64(claims)}.sig`;
}

/** Bearer with an org claim and a user, as `/login factory-droid` stores it. */
export const WORKOS_TOKEN = workosJwt({ external_org_id: "org-1", sub: "user_1" });

function sseBody(chunks: readonly string[]): string {
	const frames = chunks.map(chunk => {
		const parsed: unknown = JSON.parse(chunk);
		const type = parsed && typeof parsed === "object" && "type" in parsed ? parsed.type : undefined;
		return typeof type === "string" ? `event: ${type}\ndata: ${chunk}` : `data: ${chunk}`;
	});
	if (!frames.some(frame => frame.startsWith("event:"))) frames.push("data: [DONE]");
	return `${frames.join("\n\n")}\n\n`;
}

/**
 * Mock fetch: answers Factory's account endpoints (`flags`, managed settings)
 * with JSON and every inference route with the given SSE chunks, recording
 * the inference requests into `captured`.
 */
export function factoryFetch(
	captured: CapturedRequest[],
	chunks: readonly string[],
	account: { flags?: Record<string, boolean>; settings?: unknown; configs?: unknown } = {},
): FetchImpl {
	const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.endsWith("/api/feature-flags")) {
			return Response.json({ flags: account.flags ?? {}, ...(account.configs ? { configs: account.configs } : {}) });
		}
		if (url.endsWith("/api/organization/managed-settings")) {
			return Response.json(account.settings ?? { settings: {} });
		}
		const raw = init?.body;
		const text = typeof raw === "string" ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : "{}";
		captured.push({
			url,
			headers: Object.fromEntries(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))),
			body: JSON.parse(text || "{}") as Record<string, unknown>,
		});
		return new Response(sseBody(chunks), { status: 200, headers: { "Content-Type": "text/event-stream" } });
	};
	return impl as FetchImpl;
}

/** A Factory model as omp builds it from the extension's row. */
export function factoryModel(id: string): Model {
	const entry = registryModel(id);
	if (!entry) throw new Error(`no registry model ${id}`);
	const config = toModelConfig(entry);
	return { ...config, provider: PROVIDER_ID, baseUrl: PROVIDER_BASE_URL } as Model;
}

/** Stream one request and collect its final message. */
export async function run(
	model: Model,
	context: Context,
	fetchImpl: FetchImpl,
	options: Record<string, unknown> = {},
): Promise<AssistantMessage> {
	const stream = streamFactoryDroid(model, context, {
		apiKey: JSON.stringify({ token: WORKOS_TOKEN, orgId: "org-1" }),
		fetch: fetchImpl,
		sessionId: "session-1",
		maxRetryDelayMs: 0,
		...options,
	});
	return stream.result();
}

export function anthropicChunks(events: readonly object[], model = "claude-haiku-5-5"): string[] {
	return [
		JSON.stringify({
			type: "message_start",
			message: { id: "msg_t", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 7 } },
		}),
		...events.map(event => JSON.stringify(event)),
		JSON.stringify({ type: "message_stop" }),
	];
}

export function anthropicText(text: string, model?: string): string[] {
	return anthropicChunks(
		[
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
		],
		model,
	);
}

export function anthropicToolCall(name: string, input: object): string[] {
	return anthropicChunks([
		{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
	]);
}

export function completionsChunks(text: string, model: string): string[] {
	return [
		JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 1,
			model,
			choices: [{ index: 0, delta: { role: "assistant", content: text } }],
		}),
		JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 1,
			model,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
		}),
	];
}

export function responsesChunks(text: string): string[] {
	return [
		JSON.stringify({ type: "response.output_text.delta", delta: text }),
		JSON.stringify({
			type: "response.completed",
			response: { status: "completed", usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } },
		}),
	];
}

/** A complete Responses stream with one message item. */
export function responsesText(text: string): string[] {
	const item = { id: "msg_1", type: "message", role: "assistant" };
	return [
		JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } }),
		JSON.stringify({ type: "response.output_text.delta", output_index: 0, item_id: item.id, delta: text }),
		JSON.stringify({
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, content: [{ type: "output_text", text, annotations: [] }] },
		}),
		JSON.stringify({
			type: "response.completed",
			response: { status: "completed", usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } },
		}),
	];
}

export function geminiChunks(text: string): string[] {
	return [
		JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] } }] }),
		JSON.stringify({
			candidates: [{ content: { role: "model", parts: [{ text: "" }] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 6 },
		}),
	];
}

/** A stored assistant turn. */
export function assistantTurn(content: AssistantMessage["content"], model: string, api = "anthropic-messages"): AssistantMessage {
	return {
		role: "assistant",
		content,
		api,
		provider: PROVIDER_ID,
		model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 1,
	} as AssistantMessage;
}
