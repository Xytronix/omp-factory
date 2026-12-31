/** The `registerProvider` call for factory-droid. */
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ACCOUNT_RISK_NOTICE, BUILT_IN_API, PROVIDER_API, PROVIDER_BASE_URL, PROVIDER_ID, PROVIDER_NAME } from "./constants";
import { missingHostFeatures } from "./host-features";
import { factoryDroidApiKey } from "./credentials";
import { fetchFactoryDroidModels, SEED_MODELS } from "./discovery";
import { generateFactoryDroidImage } from "./images";
import { loginFactoryDroid, refreshFactoryDroidToken } from "./oauth";
import { factoryDroidRanking } from "./ranking";
import { needsReselect, routeFactoryRows } from "./rows";
import { registerSessionSync } from "./session-sync";
import { streamFactoryDroid } from "./transport/stream";
import { factoryDroidUsageProvider } from "./usage";

/**
 * Provider-wide rule directives omp applies to every factory-droid model,
 * as its former built-in rules did.
 */
export const FACTORY_DROID_RULES: Readonly<Record<string, unknown>> = {
	// Factory's hosted HTTP routes refuse request bodies over 4,500,000 bytes;
	// inline images keep headroom under that for the rest of the request.
	"inline-image-byte-budget": 3_500_000,
	"request-body-byte-limit": 4_500_000,
	// Both limits hold for the extension's rows and a replaced built-in's; a custom
	// gateway keeps its own. The hosts requests really go to are left out: omp
	// would warm idle connections to them with a `HEAD` under its own user agent.
	"endpoint-hosts": [new URL(PROVIDER_BASE_URL).hostname, "api.factory.ai"],
	"catalog-endpoint-budgets": true,
	// Native subscription limits are not direct-host heuristics.
	"context-window-authoritative": true,
};

let missingFeaturesLogged = false;

/** Forget that the missing features were logged; tests only. */
export function resetMissingFeaturesForTest(): void {
	missingFeaturesLogged = false;
}

/**
 * Registers factory-droid. With `replacesBuiltIn`, the host's own provider of
 * the id is taken over: chat models keep the built-in api, whose name the host
 * reserves, and the provider's `stream` hook carries every request to the id,
 * including models the host resolved before the extension loaded. Otherwise
 * the chat models use the extension's own api.
 */
export function registerFactoryDroidProvider(pi: ExtensionAPI, replacesBuiltIn: boolean): void {
	pi.logger.warn(ACCOUNT_RISK_NOTICE);
	registerSessionSync(pi);
	const useDroidPatchTool = async (ctx: ExtensionContext) => {
		try {
			// Imported on use: an omp without these modules only keeps its own edit mode.
			const { syncPatchMode } = await import("./edit-mode");
			syncPatchMode(ctx);
		} catch (error) {
			pi.logger.warn("omp-factory: GPT models keep omp's edit mode", { error: String(error) });
		}
	};
	pi.on("session_start", async (_event, ctx) => {
		// omp picks the session's first model before extensions load, so it can still hold a row as models.yml has it.
		const row = ctx.model?.provider === PROVIDER_ID ? ctx.modelRegistry.find(PROVIDER_ID, ctx.model.id) : undefined;
		if (row && ctx.model && needsReselect(ctx.model, row)) await pi.setModel(row);
		if (!missingFeaturesLogged) {
			missingFeaturesLogged = true;
			const missing = missingHostFeatures(ctx, replacesBuiltIn);
			if (missing.length > 0) pi.logger.info(`omp-factory: a newer omp is needed for: ${missing.join("; ")}`);
		}
		await useDroidPatchTool(ctx);
	});
	// Settings and the model list can change later. omp reports no change for a setting that is
	// set to its default, so the choice is checked again before every prompt and turn.
	pi.on("before_agent_start", (_event, ctx) => useDroidPatchTool(ctx));
	pi.on("turn_start", (_event, ctx) => useDroidPatchTool(ctx));
	const config = {
		...(replacesBuiltIn
			? { api: BUILT_IN_API, stream: streamFactoryDroid }
			: { api: PROVIDER_API, streamSimple: streamFactoryDroid }),
		baseUrl: PROVIDER_BASE_URL,
		models: [...SEED_MODELS],
		fetchDynamicModels: fetchFactoryDroidModels,
		usage: factoryDroidUsageProvider,
		// An omp without these two fields ignores them.
		rosterReplacesModels: true,
		ranking: factoryDroidRanking,
		generateImage: generateFactoryDroidImage,
		rules: FACTORY_DROID_RULES,
		oauth: {
			name: PROVIDER_NAME,
			login: loginFactoryDroid,
			// The host passes `(credentials, signal, reason)` to an extension login's refresh.
			refreshToken: (credentials: OAuthCredentials, signal?: AbortSignal) =>
				refreshFactoryDroidToken(credentials, signal),
			getApiKey: factoryDroidApiKey,
			// omp runs it only while a Factory login is stored.
			modifyModels: (models: Model<Api>[]) => routeFactoryRows(models, replacesBuiltIn ? BUILT_IN_API : PROVIDER_API),
			// Each organization of a user has its own token and credits; an omp without the field keeps one login per user.
			orgScopedIdentity: true,
		},
	};
	pi.registerProvider(PROVIDER_ID, config);
}
