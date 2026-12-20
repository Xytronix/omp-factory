/**
 * What leaves the process: the full serialized request of every wire and the
 * image route, built from omp's own system prompt and tool names. Factory's
 * usage policy check refuses omp's identity sentence and these tool names
 * anywhere in a request, and the header set is the client's identity.
 */
import { describe, expect, it } from "bun:test";
import type { ImageGenerationOptions } from "@oh-my-pi/pi-ai/images";
import type { Context } from "@oh-my-pi/pi-ai/types";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { generateFactoryDroidImage } from "../src/images";
import {
	anthropicText,
	assistantTurn,
	type CapturedRequest,
	completionsChunks,
	factoryFetch,
	factoryModel,
	geminiChunks,
	responsesChunks,
	run,
	WORKOS_TOKEN,
} from "./helpers";

/** Every tool name Factory's policy check refuses. */
const BLOCKED = ["read", "bash", "Bash", "edit", "write", "Write", "glob", "grep", "task", "web_search", "Shell"];
const OMP_IDENTITY = "You are omp's trusted coding assistant.";

function contextFor(model: string, api: string): Context {
	return {
		systemPrompt: [`${OMP_IDENTITY} Answer briefly.\n\nYou are omp commit workflow's expert.`],
		tools: BLOCKED.map(name => ({
			name,
			description: `The ${name} tool`,
			parameters: { type: "object", properties: { arg: { type: "string" } } },
		})) as Context["tools"],
		messages: [
			{ role: "user", content: "list the files", timestamp: 1 },
			assistantTurn([{ type: "toolCall", id: "call_1", name: "bash", arguments: { arg: "ls" } }], model, api),
			{ role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "a" }], isError: false, timestamp: 2 },
			{ role: "user", content: "thanks", timestamp: 3 },
		],
	} as unknown as Context;
}

/** Every string under a `name` key: tool declarations, calls and results on every wire. */
function namesIn(value: unknown, found: string[] = []): string[] {
	if (Array.isArray(value)) for (const item of value) namesIn(item, found);
	else if (value && typeof value === "object") {
		for (const [key, inner] of Object.entries(value)) {
			if (key === "name" && typeof inner === "string") found.push(inner);
			else namesIn(inner, found);
		}
	}
	return found;
}

function expectClean(request: CapturedRequest): void {
	const serialized = JSON.stringify(request.body);
	expect(serialized).not.toMatch(/You are omp/);
	expect(namesIn(request.body).filter(name => BLOCKED.includes(name))).toEqual([]);
	expect(serialized).toContain("You are Droid");
}

const CLIENT = [
	"authorization",
	"content-type",
	"user-agent",
	"x-api-provider",
	"x-assistant-message-id",
	"x-client-version",
	"x-factory-client",
	"x-factory-org-id",
	"x-factory-request-surface",
	"x-factory-turn-id",
	"x-factory-turn-trigger",
	"x-provider-routing-source",
	"x-session-id",
];

describe("full outgoing request", () => {
	it.each([
		[
			"anthropic-messages",
			"claude-haiku-4-5-20251001",
			anthropicText("ok", "claude-haiku-4-5-20251001"),
			[...CLIENT, "accept", "anthropic-beta", "anthropic-version"],
		],
		["openai-responses", "gpt-6-luna-fast", responsesChunks("ok"), [...CLIENT, "accept", "openai-platform"]],
		["openai-completions", "kimi-k3", completionsChunks("ok", "kimi-k3"), [...CLIENT, "accept"]],
		["google-generate", "gemini-3.5-flash", geminiChunks("ok"), CLIENT],
	])("%s carries no omp identity or blocked tool name, and exactly the client's headers", async (api, id, chunks, headers) => {
		const captured: CapturedRequest[] = [];
		const message = await run(factoryModel(id), contextFor(id, api), factoryFetch(captured, chunks));
		expect(message.errorMessage).toBeUndefined();
		expect(captured).toHaveLength(1);
		expectClean(captured[0]);
		expect(Object.keys(captured[0].headers).sort()).toEqual([...headers].sort());
	});

	it.each([
		["openai-responses", "gpt-image-2.6-flare", [...CLIENT, "accept", "openai-platform", "x-message-call-type"]],
		["google-generate", "gemini-3-pro-image-preview", [...CLIENT, "x-message-call-type"]],
	])("the %s image route carries no omp identity, and exactly the client's headers", async (_api, id, headers) => {
		const captured: CapturedRequest[] = [];
		const chat = factoryFetch(captured, [
			JSON.stringify({
				candidates: [{ content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: "aGk=" } }] }, finishReason: "STOP" }],
			}),
		]);
		const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const response = await chat(input, init);
			return String(input).includes("/images/") ? Response.json({ data: [{ b64_json: "aGk=" }] }) : response;
		};
		const result = await generateFactoryDroidImage(
			factoryModel(id),
			{ prompt: "Draw a cat." },
			{ apiKey: JSON.stringify({ token: WORKOS_TOKEN, orgId: "org-1" }), fetch: impl as FetchImpl, sessionId: "session-1" } as ImageGenerationOptions,
		);
		expect(result.images).toHaveLength(1);
		expect(captured).toHaveLength(1);
		expectClean(captured[0]);
		expect(Object.keys(captured[0].headers).sort()).toEqual([...headers].sort());
	});
});
