import { describe, expect, it } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { factoryDroidImageRoute } from "../src/transport/stream";
import { type CapturedRequest, factoryFetch, factoryModel, responsesChunks, run, workosJwt } from "./helpers";

const hello: Context = { messages: [{ role: "user", content: "say ok", timestamp: 1 }] };
const accountA = JSON.stringify({ token: workosJwt({ external_org_id: "org-a", sub: "user_a" }), orgId: "org-a" });
/** Account A after a token refresh: a new bearer for the same user and organization. */
const accountARefreshed = JSON.stringify({ token: workosJwt({ external_org_id: "org-a", sub: "user_a", exp: 9 }), orgId: "org-a" });
const accountB = JSON.stringify({ token: workosJwt({ external_org_id: "org-b", sub: "user_b" }), orgId: "org-b" });

/** The three per-session identifiers one Responses request carries. */
async function sessionIds(apiKey: string, sessionId = "session-1"): Promise<string[]> {
	const captured: CapturedRequest[] = [];
	await run(factoryModel("gpt-6-luna-fast"), hello, factoryFetch(captured, responsesChunks("ok")), { apiKey, sessionId });
	const [request] = captured;
	return [request.headers["x-session-id"], String(request.body.prompt_cache_key), String(request.body.safety_identifier)];
}

describe("session identifiers per account", () => {
	it("stay stable for one account across a session's requests and token refreshes", async () => {
		const first = await sessionIds(accountA);
		expect(new Set(first).size).toBe(1);
		expect(first[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(await sessionIds(accountA)).toEqual(first);
		expect(await sessionIds(accountARefreshed)).toEqual(first);
	});

	it("differ between two accounts in the same session", async () => {
		const [a] = await sessionIds(accountA);
		const [b] = await sessionIds(accountB);
		expect(a).not.toBe(b);
		expect(await sessionIds(accountA, "session-2")).not.toContain(a);
	});

	it("differ between two accounts on the image route", async () => {
		const model = factoryModel("gpt-image-2.6-flare");
		const fetchImpl = factoryFetch([], []);
		const route = async (raw: string) =>
			(await factoryDroidImageRoute(model, JSON.parse(raw), "session-1", fetchImpl)).headers["x-session-id"];
		expect(await route(accountA)).toBe(await route(accountARefreshed));
		expect(await route(accountA)).not.toBe(await route(accountB));
	});
});
