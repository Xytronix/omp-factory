import { describe, expect, it } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { encodeFactoryDroidCompletionsToolName, factoryDroidToolNameCodec, sanitizeFactoryDroidToolName } from "../src/transport/tool-names";
import { assistantTurn } from "./helpers";

function contextWith(toolNames: string[], extra: Partial<Context> = {}): Context {
	return {
		messages: [],
		tools: toolNames.map(name => ({ name, description: name, parameters: { type: "object", properties: {} } })),
		...extra,
	} as Context;
}

describe("factoryDroidToolNameCodec", () => {
	it("maps the policy-blocked omp tools to the Droid tool of the same role and back", () => {
		const names = ["read", "bash", "edit", "write", "glob", "grep", "task", "web_search"];
		const codec = factoryDroidToolNameCodec(contextWith(names));
		const encoded = names.map(codec.encode);
		expect(encoded).toEqual(["Read", "Execute", "Edit", "Create", "Glob", "Grep", "Task", "WebSearch"]);
		expect(encoded.map(codec.decode)).toEqual(names);
	});

	it("keeps names Factory accepts and passes undeclared returned names through", () => {
		const codec = factoryDroidToolNameCodec(contextWith(["lsp", "ast_grep"]));
		expect(codec.encode("lsp")).toBe("lsp");
		expect(codec.decode("ast_grep")).toBe("ast_grep");
		expect(codec.decode("Unknown")).toBe("Unknown");
	});

	it("escapes blocked names without a Droid equivalent and Droid names whose source is also declared", () => {
		const codec = factoryDroidToolNameCodec(contextWith(["read", "Read", "Bash", "omp_Bash", "Shell"]));
		expect(codec.encode("Read")).toBe("omp_Read");
		expect(codec.encode("Bash")).toBe("omp_Bash");
		expect(codec.encode("omp_Bash")).toBe("omp_omp_Bash");
		expect(codec.encode("Shell")).toBe("omp_Shell");
		const all = ["read", "Read", "Bash", "omp_Bash", "Shell"];
		const encoded = all.map(codec.encode);
		expect(new Set(encoded).size).toBe(all.length);
		expect(encoded.map(codec.decode)).toEqual(all);
	});

	it("covers names that appear only in replayed calls and results", () => {
		const context: Context = {
			messages: [
				assistantTurn([{ type: "toolCall", id: "c1", name: "bash", arguments: {} }], "claude-haiku-5-5"),
				{ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [], isError: false, timestamp: 1 },
			],
			tools: [{ name: "Execute", description: "", parameters: { type: "object", properties: {} } }],
		} as unknown as Context;
		const codec = factoryDroidToolNameCodec(context);
		// A caller tool named like Droid's own must not collide with the renamed `bash`.
		expect(codec.encode("Execute")).toBe("omp_Execute");
		expect(codec.decode(codec.encode("bash"))).toBe("bash");
		expect(codec.decode("omp_Execute")).toBe("Execute");
	});
});

describe("completions tool-name bound", () => {
	it("caps only names over the route's bound and keeps them within it", () => {
		const long = `mcp__server__${"x".repeat(80)}`;
		expect(encodeFactoryDroidCompletionsToolName("my.tool", 64)).toBe("my.tool");
		const capped = encodeFactoryDroidCompletionsToolName(long, 64);
		expect(capped.length).toBe(64);
		expect(capped).toBe(sanitizeFactoryDroidToolName(long, 64));
		expect(capped).toMatch(/^[a-zA-Z0-9_-]+$/);
	});
});
