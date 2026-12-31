import { afterEach, beforeEach, expect, test } from "bun:test";
import { requestSessionTitle } from "../src/session-title";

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
const delta = (text: string) => ({ type: "content_block_delta", delta: { type: "text_delta", text } });
const stop = { type: "message_stop" };
function stream(...events: unknown[]) {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "Content-Type": "text/event-stream" },
	});
}

test("title uses the active EU session, a bounded prompt and only the completed text", async () => {
	let request: Request | undefined;
	const send = async (url: string, init: RequestInit) => {
		request = new Request(url, init);
		return stream(delta("Parser"), delta(" fixes"), { type: "message_delta", delta: { stop_reason: "end_turn" } }, stop);
	};
	const title = await requestSessionTitle({ ...input, region: "eu", text: "a".repeat(1000) + "private tail" }, send);
	expect(title).toBe("Parser fixes");
	expect(request!.url).toBe("https://api.eu.factory.ai/api/llm/a/v1/messages");
	expect(request!.headers.get("x-message-call-type")).toBe("session-title-generation");
	expect(request!.headers.get("x-session-id")).toBe(input.sessionUuid);
	expect(request!.headers.get("x-factory-turn-id")).toBe(input.turnId);
	expect(request!.headers.get("x-factory-org-id")).toBe(input.orgId);
	const body = await request!.text();
	expect(body).not.toContain("private tail");
	expect(JSON.parse(body)).toMatchObject({ model: "claude-haiku-5-5", tools: [], max_tokens: 32 });
});

test("--no-title prevents requests even when called directly with a configured model", async () => {
	process.env.PI_NO_TITLE = "1";
	process.env.OMP_FACTORY_TITLE_MODEL = "claude-sonnet-5-5";
	let calls = 0;
	await requestSessionTitle(input, async () => { calls++; return stream(stop); });
	expect(calls).toBe(0);
});

test("no title request without an organization, first message or active signal", async () => {
	let calls = 0;
	const send = async () => { calls++; return stream(stop); };
	for (const overrides of [{ orgId: undefined }, { text: "  " }, { signal: AbortSignal.abort() }]) {
		await requestSessionTitle({ ...input, ...overrides }, send);
	}
	expect(calls).toBe(0);
});

test("no retries or title on quota error, partial output, truncation, terminal controls or SSE error", async () => {
	for (const response of [
		new Response("quota", { status: 402 }), stream(delta("partial")),
		stream(delta("cut"), { type: "message_delta", delta: { stop_reason: "max_tokens" } }, stop),
		stream(delta("bad\x1b[2J"), stop), stream(delta("partial"), { type: "error" }, stop),
	]) {
		let calls = 0;
		const send = async () => { calls++; return response; };
		expect(await requestSessionTitle(input, send)).toBeUndefined();
		expect(calls).toBe(1);
	}
});
