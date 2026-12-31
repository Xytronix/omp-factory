import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { requestSessionTitle } from "../src/session-title";
import { anthropicText, type CapturedRequest, completionsChunks, factoryFetch, geminiChunks, responsesText } from "./helpers";

const saved = ["PI_NO_TITLE", "OMP_FACTORY_TITLE_MODEL"].map(key => [key, process.env[key]] as const);
beforeEach(() => {
	for (const [key] of saved) delete process.env[key];
});
afterEach(() => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const input = {
	sessionUuid: crypto.randomUUID(), turnId: crypto.randomUUID(), orgId: "org_test", token: "dummy",
	text: "Fix the parser", signal: new AbortController().signal,
};

/** Counts title requests and answers them with `answer`; account endpoints get an empty account. */
function sender(answer: (init?: RequestInit) => Response | Promise<Response>) {
	const account = factoryFetch([], []);
	const sent = { calls: 0 };
	const send = (async (url: string | URL | Request, init?: RequestInit) => {
		if (!String(url).includes("/api/llm/")) return account(url, init);
		sent.calls++;
		return answer(init);
	}) as FetchImpl;
	return { sent, send };
}

/** Exactly these SSE frames, without the `[DONE]` that `factoryFetch` appends. */
function stream(chunks: readonly string[]): Response {
	const body = chunks.map(chunk => {
		const { type } = JSON.parse(chunk) as { type?: string };
		return `${type ? `event: ${type}\n` : ""}data: ${chunk}\n\n`;
	});
	return new Response(body.join(""), { headers: { "Content-Type": "text/event-stream" } });
}

test("the default model gets the active EU session, a bounded prompt and nothing else", async () => {
	const captured: CapturedRequest[] = [];
	const text = "a".repeat(1000) + "private tail";
	const title = await requestSessionTitle({ ...input, region: "eu", text }, factoryFetch(captured, responsesText("Parser fixes")));
	expect(title).toBe("Parser fixes");
	expect(captured).toHaveLength(1);
	const [{ url, headers, body }] = captured;
	expect(url).toBe("https://api.eu.factory.ai/api/llm/o/v1/responses");
	expect(headers).toMatchObject({
		authorization: "Bearer dummy",
		"x-message-call-type": "session-title-generation",
		"x-session-id": input.sessionUuid,
		"x-factory-turn-id": input.turnId,
		"x-factory-org-id": input.orgId,
	});
	expect(headers["x-assistant-message-id"]).toMatch(/^oneshot-assistant-\d+$/);
	expect(body.model).toBe("gpt-6-luna");
	expect(body.tools ?? []).toEqual([]);
	expect(JSON.stringify(body)).toContain("a".repeat(1000));
	expect(JSON.stringify(body)).not.toContain("private tail");
});

test.each([
	["gpt-6-luna-fast", "/o/v1/responses", "openai", responsesText("Parser fixes")],
	["grok-4.7", "/o/v1/responses", "xai", responsesText("Parser fixes")],
	["gemini-3.8-flash", "/g/v1/generate", "google", geminiChunks("Parser fixes")],
	["kimi-k3", "/o/v1/chat/completions", "fireworks", completionsChunks("Parser fixes", "kimi-k3")],
	["claude-haiku-5-5", "/a/v1/messages", "anthropic", anthropicText("Parser fixes", "claude-haiku-5-5")],
	["claude-opus-5-5", "/a/v1/messages", "anthropic", anthropicText("Parser fixes", "claude-opus-5-5")],
	["minimax-m2.7", "/a/v1/messages", "fireworks", anthropicText("Parser fixes", "minimax-m2.7")],
])("a configured %s is asked once on its own route", async (model, path, upstream, chunks) => {
	process.env.OMP_FACTORY_TITLE_MODEL = model;
	const captured: CapturedRequest[] = [];
	expect(await requestSessionTitle(input, factoryFetch(captured, chunks))).toBe("Parser fixes");
	expect(captured).toHaveLength(1);
	const [{ url, headers, body }] = captured;
	expect(url).toBe(`https://prem.factory.ai/api/llm${path}`);
	expect(headers["x-api-provider"]).toBe(upstream);
	expect(headers["x-message-call-type"]).toBe("session-title-generation");
	expect(headers["x-session-id"]).toBe(input.sessionUuid);
	expect(body.model).toBe(model);
	expect(body.tools ?? []).toEqual([]);
	expect(body.fallbacks).toBeUndefined();
});

test("--no-title prevents requests even when called directly with a configured model", async () => {
	process.env.PI_NO_TITLE = "1";
	process.env.OMP_FACTORY_TITLE_MODEL = "claude-sonnet-5-5";
	const { sent, send } = sender(() => stream(anthropicText("Parser fixes", "claude-sonnet-5-5")));
	expect(await requestSessionTitle(input, send)).toBeUndefined();
	expect(sent.calls).toBe(0);
});

test("no title request without an organization, first message, active signal or known text model", async () => {
	const { sent, send } = sender(() => stream(responsesText("Parser fixes")));
	for (const overrides of [{ orgId: undefined }, { text: "  " }, { signal: AbortSignal.abort() }]) {
		await requestSessionTitle({ ...input, ...overrides }, send);
	}
	for (const model of ["unknown", "gpt-image-2.6-flare"]) {
		process.env.OMP_FACTORY_TITLE_MODEL = model;
		await requestSessionTitle(input, send);
	}
	expect(sent.calls).toBe(0);
});

/** Per route: a complete reply, how many of its chunks carry the text but no ending, and its output-limit ending. */
const ROUTES: [string, (text: string) => string[], number, (chunk: string) => string][] = [
	[
		"gpt-6-luna",
		responsesText,
		2,
		chunk => chunk.replace("response.completed", "response.incomplete").replace('"status":"completed"', '"status":"incomplete"'),
	],
	["gemini-3.8-flash", geminiChunks, 1, chunk => chunk.replace('"STOP"', '"MAX_TOKENS"')],
	["kimi-k3", text => completionsChunks(text, "kimi-k3"), 1, chunk => chunk.replace('"finish_reason":"stop"', '"finish_reason":"length"')],
	["claude-haiku-5-5", text => anthropicText(text, "claude-haiku-5-5"), 3, chunk => chunk.replace("end_turn", "max_tokens")],
];

describe.each(ROUTES)("%s", (model, reply, partial, cutShort) => {
	test.each<[string, () => Response]>([
		["a quota error", () => new Response("quota", { status: 402 })],
		["a rate limit", () => new Response("slow down", { status: 429 })],
		["a server error", () => new Response("down", { status: 503 })],
		["a dropped connection", () => { throw new TypeError("connection reset"); }],
		["an empty body", () => stream([])],
		["malformed JSON", () => new Response("data: {not json\n\n", { headers: { "Content-Type": "text/event-stream" } })],
		["a page instead of a stream", () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } })],
		["a stream that breaks off", () => stream(reply("Parser").slice(0, partial))],
		["a title cut at the output limit", () => stream(reply("Parser").map(cutShort))],
		["blank text", () => stream(reply("  "))],
		["terminal controls", () => stream(reply("bad\x1b[2J"))],
		["several lines", () => stream(reply("Parser\nfixes"))],
		["overlong text", () => stream(reply("x".repeat(257)))],
	])("neither names the session nor retries after %s", async (_name, answer) => {
		process.env.OMP_FACTORY_TITLE_MODEL = model;
		const { sent, send } = sender(answer);
		expect(await requestSessionTitle(input, send)).toBeUndefined();
		expect(sent.calls).toBe(1);
	});

	test("cancelling the turn ends the request", async () => {
		process.env.OMP_FACTORY_TITLE_MODEL = model;
		const cancel = new AbortController();
		const started = Promise.withResolvers<void>();
		const { sent, send } = sender(init => {
			started.resolve();
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			return promise;
		});
		const title = requestSessionTitle({ ...input, signal: cancel.signal }, send);
		await started.promise;
		cancel.abort();
		expect(await title).toBeUndefined();
		expect(sent.calls).toBe(1);
	});
});

test("a refusal, an error after text and another model's reply are not titles", async () => {
	const [added, , , completed] = responsesText("");
	const refusal = JSON.stringify({ type: "response.refusal.delta", output_index: 0, item_id: "msg_1", delta: "I can't help" });
	const error = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "busy" } });
	for (const [model, chunks] of [
		["gpt-6-luna", [added, refusal, completed]],
		["claude-haiku-5-5", [...anthropicText("Parser", "claude-haiku-5-5").slice(0, 3), error]],
		["claude-haiku-5-5", anthropicText("Parser", "claude-opus-5")],
	] as const) {
		process.env.OMP_FACTORY_TITLE_MODEL = model;
		const { sent, send } = sender(() => stream(chunks));
		expect(await requestSessionTitle(input, send)).toBeUndefined();
		expect(sent.calls).toBe(1);
	}
});
