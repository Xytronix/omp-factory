/**
 * Keeps omp from building Factory requests itself. A `models.yml` entry can
 * give a Factory row a built-in `api`, a Factory `baseUrl`, a `transport` or a
 * `remoteCompaction` endpoint; omp would then send there with its own headers.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { PROVIDER_BASE_URL, PROVIDER_ID } from "./constants";

const FACTORY_HOSTS = new Set([new URL(PROVIDER_BASE_URL).hostname, "prem.factory.ai", "api.factory.ai", "api.eu.factory.ai"]);

/** Whether `url` is one of Factory's hosts, or the provider's own base URL. */
function isFactoryUrl(url: string | undefined): boolean {
	return url !== undefined && URL.canParse(url) && FACTORY_HOSTS.has(new URL(url).hostname);
}

/**
 * The provider's `oauth.modifyModels` hook: every chat row that reaches Factory
 * goes through the extension's `chatApi`, and no row of the provider compacts at
 * a Factory address. Rows on a custom gateway keep their route.
 */
export function routeFactoryRows(models: Model<Api>[], chatApi: Api): Model<Api>[] {
	return models.map(model => {
		if (model.provider !== PROVIDER_ID) return model;
		const compaction = model.remoteCompaction;
		if (isFactoryUrl(model.baseUrl)) {
			return {
				...model,
				...(modelKind(model) === "chat" && { api: chatApi }),
				baseUrl: PROVIDER_BASE_URL,
				transport: undefined,
				remoteCompaction: undefined,
			};
		}
		return [compaction?.endpoint, compaction?.v2Endpoint, compaction?.streamingEndpoint].some(isFactoryUrl)
			? { ...model, remoteCompaction: undefined }
			: model;
	});
}

/** Whether `bound`, a row a session already holds, takes another route to Factory than the registry's `row`. */
export function needsReselect(bound: Model<Api>, row: Model<Api>): boolean {
	return (
		bound.api !== row.api ||
		bound.baseUrl !== row.baseUrl ||
		bound.transport !== row.transport ||
		(bound.remoteCompaction !== undefined && row.remoteCompaction === undefined)
	);
}
