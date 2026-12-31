/**
 * A Claude body asks for nothing the `anthropic-beta` header does not announce:
 * the header is fixed per model and route, so a setting or payload hook must
 * not leave a field behind that needs another beta.
 */
import { describe, expect, it } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { anthropicText, type CapturedRequest, factoryFetch, factoryModel, run } from "./helpers";

const context = {
	systemPrompt: ["Answer briefly."],
	tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }],
	messages: [{ role: "user", content: "say ok", timestamp: 1 }],
} as unknown as Context;

async function body(id: string, options: object = {}): Promise<Record<string, unknown>> {
	const captured: CapturedRequest[] = [];
	const message = await run(factoryModel(id), context, factoryFetch(captured, anthropicText("ok", id)), { reasoning: "high", ...options });
	expect(message.errorMessage).toBeUndefined();
	return captured[0].body;
}

const hook = (patch: object) => ({ onPayload: async (payload: unknown) => ({ ...(payload as object), ...patch }) });
const MODELS = ["claude-opus-5-5", "claude-opus-5-5-fast", "claude-opus-4-5-20251101", "claude-haiku-4-5-20251001"];

describe("Claude bodies stay within the announced betas", () => {
	const foreign: [string, object][] = [
		["hidden thinking", { hideThinkingSummary: true }],
		["a task budget", { taskBudget: { type: "tokens", total: 50_000 } }],
		["a hook's context management", hook({ context_management: { edits: [{ type: "clear_thinking_20251015" }] } })],
		["a hook's container, servers and body betas", hook({ container: {}, mcp_servers: [], anthropic_beta: ["foreign"], betas: ["foreign"] })],
	];
	it.each(MODELS.flatMap(id => foreign.map(([name, options]) => [id, name, options] as const)))("%s: %s", async (id, _name, options) => {
		expect(await body(id, options)).toEqual(await body(id));
	});

	it.each(MODELS)("%s: a hook cannot change how thinking is shown, in place or not", async id => {
		const own = await body(id);
		const thinking = own.thinking as object;
		const foreignThinking = { ...thinking, display: "titles", block_binding: { prefix_mismatch_behavior: "error" } };
		expect(await body(id, hook({ thinking: foreignThinking }))).toEqual(own);
		const inPlace = {
			onPayload: (payload: unknown) => {
				Object.assign((payload as { thinking: object }).thinking, { display: "titles" });
			},
		};
		expect(await body(id, inPlace)).toEqual(own);
		expect((await body(id, hook({ thinking: { type: "disabled" } }))).thinking).toEqual({ type: "disabled" });
	});

	it("fast mode, fallbacks and task budgets from a hook only where the model sends them", async () => {
		const patch = hook({ speed: "fast", fallbacks: [{ model: "claude-opus-5", speed: "fast" }], output_config: { effort: "low", task_budget: { type: "tokens", total: 1 } } });
		expect(await body("claude-opus-5-5", patch)).toMatchObject({ fallbacks: [{ model: "claude-opus-5" }], output_config: { effort: "low" } });
		const plain = await body("claude-haiku-4-5-20251001", patch);
		for (const field of ["speed", "fallbacks", "output_config"]) expect(plain).not.toHaveProperty(field);
		expect((await body("claude-opus-5-5-fast", {})).speed).toBe("fast");
	});

	it.each(MODELS)("%s: a long cache lifetime reaches the system prompt only, as in droid", async id => {
		const long = await body(id, { cacheRetention: "long" });
		const own = await body(id);
		expect(JSON.stringify(long.system)).toContain('"cache_control":{"type":"ephemeral","ttl":"1h"}');
		expect(JSON.stringify(long.tools)).not.toContain("cache_control");
		expect(long.messages).toEqual(own.messages);
		expect(JSON.stringify(own)).not.toContain("ttl");
		expect(JSON.stringify(await body(id, { cacheRetention: "none" }))).not.toContain("cache_control");
	});
});
