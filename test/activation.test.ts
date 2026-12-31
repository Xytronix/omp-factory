import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { BUILT_IN_API, PROVIDER_API, PROVIDER_ID } from "../src/constants";
import { activateFactoryExtension, type HostBuiltIn } from "../src/index";

interface Activation {
	registered: Array<{ name: string; api: unknown; stream: boolean; streamSimple: boolean }>;
	logs: Array<{ level: string; message: string }>;
}

async function activate(builtIn: HostBuiltIn): Promise<Activation> {
	const result: Activation = { registered: [], logs: [] };
	const log = (level: string) => (message: string) => result.logs.push({ level, message });
	const pi = {
		logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
		on() {},
		registerProvider: (name: string, config: { api?: unknown; stream?: unknown; streamSimple?: unknown }) =>
			result.registered.push({
				name,
				api: config.api,
				stream: config.stream !== undefined,
				streamSimple: config.streamSimple !== undefined,
			}),
	} as unknown as ExtensionAPI;
	await activateFactoryExtension(pi, builtIn);
	return result;
}

const replacedLines = (activation: Activation) =>
	activation.logs.filter(entry => entry.message.includes(`replaced omp's built-in ${PROVIDER_ID}`));

describe("activation", () => {
	it("takes over a built-in that sends refused tool names, under the same id", async () => {
		const activation = await activate({ exists: () => true, works: async () => false });
		expect(activation.registered).toEqual([{ name: PROVIDER_ID, api: BUILT_IN_API, stream: true, streamSimple: false }]);
		expect(replacedLines(activation)).toHaveLength(1);
		expect(activation.logs.filter(entry => entry.level === "error")).toEqual([]);
	});

	it("stays inactive when the built-in already sends Droid's tool names", async () => {
		const activation = await activate({ exists: () => true, works: async () => true });
		expect(activation.registered).toEqual([]);
		expect(activation.logs).toHaveLength(1);
		expect(activation.logs[0]?.message).toContain("stays inactive");
	});

	it("registers without a takeover line on a host with no built-in", async () => {
		let probed = false;
		const activation = await activate({
			exists: () => false,
			works: async () => {
				probed = true;
				return true;
			},
		});
		expect(activation.registered).toEqual([{ name: PROVIDER_ID, api: PROVIDER_API, stream: false, streamSimple: true }]);
		expect(replacedLines(activation)).toEqual([]);
		expect(probed).toBe(false);
	});
});

// An omp without a built-in provider lacks the module this check reads.
const hostBuiltIn = await import("../src/host-builtin").catch(() => undefined);

describe.skipIf(!hostBuiltIn)("built-in tool-name fix detection", () => {
	it("finds the fix exactly where the built-in renames the tools Factory refuses", async () => {
		const names = await import("@oh-my-pi/pi-ai/providers/factory-droid/tool-names" as string);
		const encoded = names.factoryDroidToolNameCodec?.({ messages: [], tools: [{ name: "bash" }] }).encode("bash");
		expect(hostBuiltIn!.builtInSendsDroidToolNames()).toBe(encoded === "Execute");
	});

	it("recognizes a built-in that exports the per-request tool-name codec", () => {
		expect(hostBuiltIn!.sendsDroidToolNames({ factoryDroidToolNameCodec: () => ({}) })).toBe(true);
		expect(hostBuiltIn!.sendsDroidToolNames({ sanitizeFactoryDroidToolName: (name: string) => name })).toBe(false);
	});
});
