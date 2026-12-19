/** The `registerProvider` call for factory-droid. */
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ACCOUNT_RISK_NOTICE, BUILT_IN_API, PROVIDER_API, PROVIDER_ID, PROVIDER_NAME } from "./constants";
import { factoryDroidApiKey } from "./credentials";
import { fetchFactoryDroidModels, SEED_MODELS } from "./discovery";
import { generateFactoryDroidImage } from "./images";
import { loginFactoryDroid, refreshFactoryDroidToken } from "./oauth";
import { streamFactoryDroid } from "./transport/stream";
import { factoryDroidUsageProvider } from "./usage";
import { factoryDroidApiBaseUrl } from "./wire";

/**
 * Provider-wide rule directives omp applies to every factory-droid model,
 * as its former built-in rules did.
 */
export const FACTORY_DROID_RULES: Readonly<Record<string, unknown>> = {
	// Factory's hosted HTTP routes refuse request bodies over 4,500,000 bytes;
	// inline images keep headroom under that for the rest of the request.
	"inline-image-byte-budget": 3_500_000,
	"request-body-byte-limit": 4_500_000,
	// Native subscription limits are not direct-host heuristics.
	"context-window-authoritative": true,
};

/**
 * Registers factory-droid. With `replacesBuiltIn`, the host's own provider of
 * the id is taken over: chat models keep the built-in api, whose name the host
 * reserves, and the provider's `stream` hook carries every request to the id,
 * including models the host resolved before the extension loaded. Otherwise
 * the chat models use the extension's own api.
 */
export function registerFactoryDroidProvider(pi: ExtensionAPI, replacesBuiltIn: boolean): void {
	pi.logger.warn(ACCOUNT_RISK_NOTICE);
	pi.registerProvider(PROVIDER_ID, {
		...(replacesBuiltIn
			? { api: BUILT_IN_API, stream: streamFactoryDroid }
			: { api: PROVIDER_API, streamSimple: streamFactoryDroid }),
		baseUrl: factoryDroidApiBaseUrl(undefined),
		models: [...SEED_MODELS],
		fetchDynamicModels: fetchFactoryDroidModels,
		usage: factoryDroidUsageProvider,
		generateImage: generateFactoryDroidImage,
		rules: FACTORY_DROID_RULES,
		oauth: {
			name: PROVIDER_NAME,
			login: loginFactoryDroid,
			// The host passes `(credentials, signal, reason)` to an extension login's refresh.
			refreshToken: (credentials: OAuthCredentials, signal?: AbortSignal) =>
				refreshFactoryDroidToken(credentials, signal),
			getApiKey: factoryDroidApiKey,
		},
	});
}
