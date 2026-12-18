/**
 * omp-factory: registers the `factory-droid` provider (Factory Droid
 * subscription over Factory's LLM proxy) on omp builds that no longer ship it.
 *
 * A host that ships a built-in `factory-droid` provider keeps it: the
 * extension logs one line and registers nothing. A host older than the
 * supported floor, or one that lacks one of the internals the provider calls,
 * gets one error line saying so and no provider. The implementation is
 * imported only after these checks, so such a host never evaluates it.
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

export default async function factoryExtension(pi: ExtensionAPI): Promise<void> {
	if (getProviderDefinition(PROVIDER_ID) !== undefined) {
		pi.logger.info(`omp-factory: the host has a built-in ${PROVIDER_ID} provider; the extension stays inactive`);
		return;
	}
	let problem: string | undefined;
	try {
		// Loaded only on hosts without the built-in provider, so a host that has
		// it never evaluates the guard's imports.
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
		registerFactoryDroidProvider(pi);
	} catch (error) {
		pi.logger.error(`omp-factory: registering ${PROVIDER_ID} failed (tested with ${TESTED_WITH}): ${describe(error)}`);
	}
}
