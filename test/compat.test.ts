import { expect, it } from "bun:test";
import { shouldStripThinkingHistory } from "../src/compat/anthropic";
import { extractGoogleErrorMessage, FunctionCallOrder, googleStreamChunkError, mapStopReasonString } from "../src/compat/google-shared";
import { assistantTurn } from "./helpers";

it("strips thinking history only once the new turn opens without reasoning", () => {
	const thinking = assistantTurn([{ type: "thinking", thinking: "plan" }], "claude-opus-4-6");
	const reply = assistantTurn([{ type: "text", text: "answer" }], "claude-opus-4-6");
	const user = { role: "user", content: "next", timestamp: 2 } as const;
	expect(shouldStripThinkingHistory([thinking, user])).toBe(false);
	expect(shouldStripThinkingHistory([thinking, user, reply])).toBe(true);
});

it("restores parallel responses to call order without moving unrelated parts", () => {
	const order = new FunctionCallOrder();
	order.call("a");
	order.call("b");
	const a = { text: "first" };
	const b = { text: "second" };
	const other = { text: "unrelated" };
	order.response(b, "b");
	order.response(a, "a");
	const parts = [b, other, a];
	order.apply([{ parts }]);
	expect(parts).toEqual([a, other, b]);
});

it("distinguishes continuation from an unknown finish reason", () => {
	expect(mapStopReasonString("CONTINUATION")).toBe("length");
	expect(mapStopReasonString("UNKNOWN")).toBe("error");
});

it("retains quota details for both HTTP and stream errors", () => {
	const error = { message: "limit", code: 429, status: "RESOURCE_EXHAUSTED", details: [{ reason: "quota" }] };
	expect(extractGoogleErrorMessage(JSON.stringify({ error }), 429)).toContain("quota");
	expect(googleStreamChunkError(error, "factory-droid").message).toContain("quota");
});
