/** GPT models edit through omp's `apply_patch` mode, sent as droid's freeform ApplyPatch tool. */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Context, ToolCall } from "@oh-my-pi/pi-ai/types";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditMode, cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { resolveEditMode } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";
import { syncPatchMode } from "../src/edit-mode";
import { type CapturedRequest, anthropicText, assistantTurn, factoryFetch, factoryModel, responsesChunks, run, workosJwt } from "./helpers";

const PATCH = "*** Begin Patch\n*** Delete File: a.txt\n*** End Patch\n";
const MODELS = [
	["factory-droid", "gpt-5.4"],
	["factory-droid", "gpt-5.4-mini"],
	["factory-droid", "claude-opus-5-5"],
	["gateway", "factory-droid/gpt-5.4"],
	["openai", "gpt-5.4"],
].map(([provider, id]) => ({ provider, id }));

function sync(settings: Settings, models = MODELS): void {
	withActiveSettings(settings, () => syncPatchMode({ modelRegistry: { getAll: () => models } } as never));
}
const mode = (settings: Settings, model: string) => resolveEditMode({ settings, getActiveModelString: () => model });

describe("edit mode of Factory's GPT models", () => {
	it("is apply_patch by default, for them alone", () => {
		const settings = Settings.isolated({});
		sync(settings);
		expect(mode(settings, "factory-droid/gpt-5.4")).toBe("apply_patch");
		expect(mode(settings, "factory-droid/gpt-5.4-mini")).toBe("apply_patch");
		for (const other of ["factory-droid/claude-opus-5-5", "gateway/factory-droid/gpt-5.4", "openai/gpt-5.4"]) {
			expect(mode(settings, other)).toBe(cfgEditMode.default);
		}
	});

	it("follows the user's edit.mode, also one set or removed later", () => {
		const settings = Settings.isolated({ "edit.mode": "replace" });
		sync(settings);
		expect(mode(settings, "factory-droid/gpt-5.4")).toBe("replace");
		expect(cfgEditModelVariants.isConfigured(settings)).toBe(false);

		cfgEditMode.clearOverride(settings);
		sync(settings);
		expect(mode(settings, "factory-droid/gpt-5.4")).toBe("apply_patch");
		cfgEditMode.set(settings, "sloppy");
		sync(settings);
		expect(mode(settings, "factory-droid/gpt-5.4")).toBe("sloppy");
		expect(cfgEditModelVariants.isConfigured(settings)).toBe(false);
	});

	it("follows an edit.mode set after the session moved to another folder", async () => {
		const settings = Settings.isolated({});
		sync(settings);
		const moved = await settings.cloneForCwd("/");
		expect(mode(moved, "factory-droid/gpt-5.4")).toBe("apply_patch");
		cfgEditMode.override(moved, "replace");
		sync(moved);
		expect(mode(moved, "factory-droid/gpt-5.4")).toBe("replace");
	});

	it.each([
		["PI_EDIT_VARIANT", "hashline", "hashline"],
		["PI_STRICT_EDIT_MODE", "1", cfgEditMode.default],
	] as const)("follows %s", (name, value, expected) => {
		const before = process.env[name];
		process.env[name] = value;
		try {
			const settings = Settings.isolated({});
			sync(settings);
			expect(mode(settings, "factory-droid/gpt-5.4")).toBe(expected);
		} finally {
			if (before === undefined) delete process.env[name];
			else process.env[name] = before;
		}
	});

	it("follows the user's model patterns, however short, and keeps their other entries", () => {
		const settings = Settings.isolated({});
		cfgEditModelVariants.set(settings, { "5.4-mini": "patch", claude: "replace" });
		sync(settings);
		sync(settings);
		expect(mode(settings, "factory-droid/gpt-5.4-mini")).toBe("patch");
		expect(mode(settings, "factory-droid/gpt-5.4")).toBe("apply_patch");
		expect(mode(settings, "factory-droid/claude-opus-5-5")).toBe("replace");

		cfgEditModelVariants.set(settings, { gpt: "replace" });
		sync(settings);
		expect(mode(settings, "factory-droid/gpt-5.4")).toBe("replace");
		expect(mode(settings, "gateway/factory-droid/gpt-5.4")).toBe("replace");
	});
});

/** omp's `edit` as a provider receives it: every mode but `replace` and `patch` carries a grammar. */
const editTool = (editMode: "apply_patch" | "sloppy") => ({
	name: "edit",
	description: "Edit files.",
	parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
	customFormat: { syntax: "lark", definition: 'start: "x"' },
	...(editMode === "apply_patch" && { customWireName: "apply_patch" }),
});
const contextWith = (tool: "apply_patch" | "sloppy", messages: unknown[] = []) =>
	({ tools: [editTool(tool)], messages: [{ role: "user", content: "go", timestamp: 1 }, ...messages] }) as unknown as Context;
const call = (block: Partial<ToolCall>, model = "gpt-5.4", api = "openai-responses", provider = "factory-droid") => [
	{
		...assistantTurn([{ type: "toolCall", id: "call_1|ctc_1", name: "edit", arguments: { input: PATCH }, ...block }], model, api),
		provider,
	} as AssistantMessage,
	{ role: "toolResult", toolCallId: "call_1|ctc_1", toolName: block.name ?? "edit", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 },
	{ role: "user", content: "next", timestamp: 3 },
];

type Item = Record<string, any>;
async function send(model: string, context: Context, account = {}, chunks = responsesChunks("ok"), options = {}) {
	const captured: CapturedRequest[] = [];
	const message = await run(factoryModel(model), context, factoryFetch(captured, chunks, account), options);
	expect(message.errorMessage).toBeUndefined();
	const body = captured[0].body as { tools: Item[]; input: Item[]; messages: Item[]; tool_choice: unknown };
	return { message, body, upstream: captured[0].headers["x-api-provider"] };
}

describe("ApplyPatch on the wire", () => {
	it("is the freeform tool droid declares, and a call comes back under omp's names", async () => {
		const item = { id: "ctc_9", type: "custom_tool_call", call_id: "call_9", name: "ApplyPatch" };
		const { body, message } = await send("gpt-5.4", contextWith("apply_patch"), {}, [
			JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } }),
			...[PATCH.slice(0, 20), PATCH.slice(20)].map(delta =>
				JSON.stringify({ type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_9", delta }),
			),
			JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { ...item, input: PATCH } }),
			JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
		]);
		expect(body.tools).toHaveLength(1);
		expect(body.tools[0]).toMatchObject({ type: "custom", name: "ApplyPatch", format: { type: "grammar", syntax: "lark" } });
		expect(message.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "apply_patch", customWireName: "apply_patch", arguments: { input: PATCH } }),
		]);
	});

	it("stays the JSON function Edit in every other edit mode", async () => {
		const { body } = await send("gpt-5.4", contextWith("sloppy"));
		expect(body.tools).toEqual([expect.objectContaining({ type: "function", name: "Edit" })]);
	});

	it("is a JSON function on upstreams whose freeform support is unknown, calls included", async () => {
		const history = call({ name: "apply_patch", customWireName: "apply_patch" });
		const account = { configs: { provider_routing: { models: { "gpt-5.4": ["bedrock_openai"] } } } };
		const { body, upstream } = await send("gpt-5.4", contextWith("apply_patch", history), account, undefined, {
			apiKey: JSON.stringify({ token: workosJwt({ external_org_id: "org-bedrock", sub: "user_bedrock" }), orgId: "org-bedrock" }),
		});
		expect(upstream).toBe("bedrock_openai");
		expect(body.tools).toEqual([expect.objectContaining({ type: "function", name: "Edit" })]);
		expect(body.input.filter(i => i.call_id).map(i => [i.type, i.name])).toEqual([
			["function_call", "Edit"],
			["function_call_output", undefined],
		]);
	});

	it("is a forced tool under its own name", async () => {
		const { body } = await send("gpt-5.4", contextWith("apply_patch"), {}, undefined, { toolChoice: { type: "tool", name: "edit" } });
		expect(body.tool_choice).toEqual({ type: "custom", name: "ApplyPatch" });
	});

	it("replays older Edit calls, patches and other providers' custom calls", async () => {
		const old = await send("gpt-5.4", contextWith("apply_patch", call({ id: "call_1|ctc_1" })));
		expect(old.body.input.find(i => i.call_id && i.arguments)).toMatchObject({ type: "function_call", name: "Edit" });

		const patch = call({ name: "apply_patch", customWireName: "apply_patch" });
		const same = await send("gpt-5.4", contextWith("apply_patch", patch));
		expect(same.body.input.filter(i => i.call_id)).toEqual([
			expect.objectContaining({ type: "custom_tool_call", name: "ApplyPatch", input: PATCH }),
			expect.objectContaining({ type: "custom_tool_call_output" }),
		]);

		// Codex sends every edit mode as a custom tool, named `edit`, which Factory's policy refuses.
		const codex = call({ customWireName: "edit" }, "gpt-6.3-astra", "openai-codex-responses", "openai-codex");
		const other = await send("gpt-5.4", contextWith("apply_patch", codex));
		expect(other.body.input.filter(i => i.call_id)).toEqual([
			expect.objectContaining({ type: "function_call", name: "Edit", arguments: JSON.stringify({ input: PATCH }) }),
			expect.objectContaining({ type: "function_call_output" }),
		]);

		const claude = await send("claude-opus-5-5", contextWith("sloppy", patch), {}, anthropicText("ok", "claude-opus-5-5"));
		expect(claude.body.tools[0].name).toBe("Edit");
		expect(JSON.stringify(claude.body.messages)).toContain('"name":"ApplyPatch"');
	});
});
