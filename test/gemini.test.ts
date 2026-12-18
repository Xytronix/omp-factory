import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai/types";
import { type CapturedRequest, factoryFetch, factoryModel, run } from "./helpers";

const signed = "c2lnbmF0dXJl";

function geminiTurn(chunks: readonly object[]): string[] {
	return chunks.map(chunk => JSON.stringify(chunk));
}

// gemini-4-neon is served on a route that replays native content.
describe("Gemini native replay", () => {
	it("replays the model's own streamed content unchanged, and rebuilds when the stored copy was altered", async () => {
		const model = factoryModel("gemini-4-neon");
		const first: CapturedRequest[] = [];
		const turn = await run(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			factoryFetch(
				first,
				geminiTurn([
					{ candidates: [{ content: { role: "model", parts: [{ text: "thinking", thought: true, thoughtSignature: signed }] } }] },
					{
						candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" }],
						usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 },
					},
				]),
			),
		);
		expect(turn.stopReason).toBe("stop");
		const payload = turn.providerPayload as unknown as { type: string; content: { parts: object[] } };
		expect(payload.type).toBe("geminiNativeContent");

		const followUp = (assistant: AssistantMessage): Context => ({
			messages: [
				{ role: "user", content: "hi", timestamp: 1 },
				assistant,
				{ role: "user", content: "again", timestamp: 3 },
			],
		});
		const native: CapturedRequest[] = [];
		await run(model, followUp(turn), factoryFetch(native, geminiTurn([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }])));
		const nativeModel = (native[0].body.contents as Array<{ role: string; parts: object[] }>)[1];
		expect(nativeModel.parts).toEqual(payload.content.parts);

		// A session store that rewrote part of the recorded content must not send it.
		const altered = structuredClone(turn);
		(altered.providerPayload as unknown as { content: { parts: Array<{ text?: string }> } }).content.parts[1].text = "hel";
		const rebuilt: CapturedRequest[] = [];
		await run(model, followUp(altered), factoryFetch(rebuilt, geminiTurn([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }])));
		const rebuiltModel = (rebuilt[0].body.contents as Array<{ role: string; parts: Array<{ text?: string }> }>)[1];
		expect(rebuiltModel.parts.some(part => part.text === "hello")).toBe(true);
		expect(rebuiltModel.parts.some(part => part.text === "hel")).toBe(false);
	});
});
