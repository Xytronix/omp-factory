/**
 * omp-factory: registers the `factory-droid` provider (Factory Droid
 * subscription over Factory's LLM proxy).
 *
 * On an omp without a built-in `factory-droid` provider the extension
 * registers it. On an omp whose built-in still sends tools under names
 * Factory's usage policy refuses (so every request is rejected), the
 * extension takes the provider over under the same id: stored logins and
 * `factory-droid/<model>` selectors keep working. An omp whose built-in
 * already sends Droid's tool names keeps it and the extension stays inactive.
 *
 * A host older than the supported floor, or one that lacks one of the
 * internals the provider calls, gets one error line saying so and no
 * provider. The implementation is imported only after these checks, so such
 * a host never evaluates it.
 */
// Host internals are imported by subpaths a compiled omp serves; the bare
// `@oh-my-pi/pi-ai` root is reached only through `host-root.ts`.
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { MIN_OMP_VERSION, PROVIDER_ID, TESTED_OMP_VERSION } from "./constants";

const TESTED_WITH = `omp ${TESTED_OMP_VERSION}`;

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** What the extension needs to know about the host's own `factory-droid` provider. */
export interface HostBuiltIn {
	/** Whether the host ships a built-in `factory-droid` provider. */
	exists(): boolean;
	/** Whether that built-in sends tools under names Factory's usage policy accepts. */
	works(): Promise<boolean>;
}

const HOST_BUILT_IN: HostBuiltIn = {
	exists: () => getProviderDefinition(PROVIDER_ID) !== undefined,
	works: async () => {
		// Imported dynamically: the built-in's tool-name module exists only on
		// hosts that ship the provider, and one without it cannot have the fix.
		try {
			const { builtInSendsDroidToolNames } = await import("./host-builtin");
			return builtInSendsDroidToolNames();
		} catch {
			return false;
		}
	},
};

/** Registers, replaces or leaves the host's `factory-droid` provider, as {@link HostBuiltIn} says. */
export async function activateFactoryExtension(pi: ExtensionAPI, builtIn: HostBuiltIn): Promise<void> {
	const replacesBuiltIn = builtIn.exists();
	if (replacesBuiltIn && (await builtIn.works())) {
		pi.logger.info(
			`omp-factory: the host's built-in ${PROVIDER_ID} provider sends Droid's tool names; the extension stays inactive`,
		);
		return;
	}
	let problem: string | undefined;
	try {
		// Loaded only when the extension registers, so a host that keeps its
		// built-in never evaluates the guard's imports.
		const compat = await import("./host-compat");
		const old = compat.hostBelowFloor();
		const missing = compat.missingHostExports();
		if (old !== undefined) problem = `this omp is ${old}, older than ${MIN_OMP_VERSION}`;
		else if (missing.length > 0) problem = `this omp lacks ${missing.join(", ")}`;
	} catch (error) {
		problem = `this omp lacks ${describe(error)}`;
	}
	if (problem !== undefined) {
		pi.logger.error(`omp-factory: ${problem} (tested with ${TESTED_WITH}); ${PROVIDER_ID} is not registered`);
		return;
	}
	try {
		const { registerFactoryDroidProvider } = await import("./provider");
		registerFactoryDroidProvider(pi, replacesBuiltIn);
	} catch (error) {
		pi.logger.error(`omp-factory: registering ${PROVIDER_ID} failed (tested with ${TESTED_WITH}): ${describe(error)}`);
		return;
	}
	if (replacesBuiltIn) {
		pi.logger.warn(
			`omp-factory: replaced omp's built-in ${PROVIDER_ID} provider, whose requests Factory refuses for their tool names; ${PROVIDER_ID} logins and models now go through the extension`,
		);
	}
}

export default async function factoryExtension(pi: ExtensionAPI): Promise<void> {
	await activateFactoryExtension(pi, HOST_BUILT_IN);
}
