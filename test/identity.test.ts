import { describe, expect, it } from "bun:test";
import { DROID_SYSTEM_PREFIX, withoutOmpIdentity } from "../src/transport/identity";
import { anthropicText, type CapturedRequest, factoryFetch, factoryModel, run } from "./helpers";

describe("withoutOmpIdentity", () => {
	it("drops an opening omp identity sentence and the whitespace after it", () => {
		expect(withoutOmpIdentity("You are omp's trusted coding assistant.\n\nFollow the rules.")).toBe("Follow the rules.");
	});

	it("drops other omp identity sentences in place and leaves the rest", () => {
		expect(withoutOmpIdentity("Context.\nYou are omp commit workflow's expert. Write commits.")).toBe(
			"Context.\n Write commits.",
		);
		expect(withoutOmpIdentity("You are a helpful assistant.")).toBe("You are a helpful assistant.");
		expect(withoutOmpIdentity("You are ompanion.")).toBe("You are ompanion.");
	});
});

describe("system channel", () => {
	it("sends the Droid identity first and never omp's identity sentence", async () => {
		const captured: CapturedRequest[] = [];
		const message = await run(
			factoryModel("claude-haiku-4-5-20251001"),
			{
				systemPrompt: ["You are omp's trusted coding assistant.\n\nWork carefully.", "You are omp."],
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
			},
			factoryFetch(captured, anthropicText("ok", "claude-haiku-4-5-20251001")),
		);
		expect(message.stopReason).toBe("stop");
		const system = JSON.stringify(captured[0].body.system);
		expect(system).toContain(DROID_SYSTEM_PREFIX);
		expect(system).toContain("Work carefully.");
		expect(system).not.toContain("You are omp");
		expect(system.indexOf(DROID_SYSTEM_PREFIX)).toBeLessThan(system.indexOf("Work carefully."));
	});
});
