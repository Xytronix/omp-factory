/**
 * Factory Droid wire constants shared by discovery, the transport, login and
 * usage: client identity, region vocabulary and API hosts.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import registry from "./registry/registry.json" with { type: "json" };

/** Client version reported to Factory's API: the droid CLI release whose traffic the transport mirrors. */
export const FACTORY_DROID_CLIENT_VERSION: string = registry.clientVersion;

/** Wire protocols the Factory proxy multiplexes; each model is served on one. */
export const FACTORY_DROID_WIRES = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generate",
] as const;

/** Wire protocol used by the Factory proxy for one model. */
export type FactoryDroidWire = (typeof FACTORY_DROID_WIRES)[number];

/** Inference serving region; independent from account/API-host residency. */
export type FactoryDroidRegion = "global" | "us" | "eu";

/**
 * Account scope a Factory credential resolves to. Residency (`region`) selects
 * the API host; `inferenceRegion` selects eligible upstreams and capacities.
 * An EU-host account can legitimately have global inference.
 */
export interface AccountScope {
	region?: string;
	inferenceRegion?: FactoryDroidRegion;
	orgId?: string;
}

/** Inference region for an account: explicit scope wins, else EU residency infers EU, else global. */
export function resolveFactoryDroidInferenceRegion(scope: {
	region?: string;
	inferenceRegion?: FactoryDroidRegion;
}): FactoryDroidRegion {
	return scope.inferenceRegion ?? (scope.region === "eu" ? "eu" : "global");
}

/** Factory API host per residency region; EU accounts are served from the EU region. */
export function factoryDroidApiBaseUrl(region: string | undefined): string {
	return region === "eu" ? "https://api.eu.factory.ai" : "https://api.factory.ai";
}

/**
 * Host droid sends inference to. droid 1.42.0 takes it from whoami's
 * `premBaseHostV2`, which names this host for global accounts; login, usage and
 * flags stay on the API host. No EU account has been captured, so EU inference
 * stays on the EU API host.
 */
function factoryDroidInferenceBaseUrl(region: string | undefined): string {
	return region === "eu" ? factoryDroidApiBaseUrl(region) : "https://prem.factory.ai";
}

/** Per-wire base URL for an account region; the stream layer appends the path suffix. */
export function factoryDroidWireBaseUrl(wire: FactoryDroidWire, region: string | undefined): string {
	const host = factoryDroidInferenceBaseUrl(region);
	switch (wire) {
		case "openai-completions":
		case "openai-responses":
			return `${host}/api/llm/o/v1`;
		case "anthropic-messages":
			return `${host}/api/llm/a`;
		case "google-generate":
			return `${host}/api/llm/g/v1`;
	}
}

/** The droid CLI's user agent on inference: product token and version, no platform tokens. */
export const FACTORY_DROID_USER_AGENT = `factory-cli/${FACTORY_DROID_CLIENT_VERSION}`;

/**
 * Usage-attribution surface of the droid CLI's interactive terminal UI;
 * `droid exec` sends `cli_exec`.
 */
export const FACTORY_DROID_REQUEST_SURFACE = "cli_tui";

/**
 * The user agent of droid's control-plane calls (whoami, feature flags,
 * managed settings, billing, WorkOS). droid sets none there, so its runtime's
 * default goes out: `Bun/<version>` of the Bun release that built the droid
 * binary (`runtime` in `scripts/droid-release.json`). Compiled omp binaries
 * replace Bun's default with `omp/<version>`, so it is set explicitly.
 */
export const FACTORY_DROID_RUNTIME_USER_AGENT = "Bun/1.4.5";

/**
 * Client headers droid sends on its control-plane calls (feature flags,
 * managed settings, billing): its runtime's user agent and the client
 * identity. Callers add auth and the route's own extras. droid sets no
 * `Accept` there; Bun's `*\/*` default goes out.
 */
export function factoryDroidClientHeaders(orgId: string | undefined): Record<string, string> {
	return {
		"User-Agent": FACTORY_DROID_RUNTIME_USER_AGENT,
		"X-Client-Version": FACTORY_DROID_CLIENT_VERSION,
		"X-Factory-Client": "cli",
		...(orgId ? { "X-Factory-Org-Id": orgId } : {}),
	};
}

/** Decoded claims of a WorkOS access token; undefined for anything that is not a JWT. */
export function jwtClaims(token: string): Record<string, unknown> | undefined {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts.every(Boolean)) return undefined;
	try {
		const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		return isRecord(claims) ? claims : undefined;
	} catch {
		return undefined;
	}
}

/** Factory's external org id (`X-Factory-Org-Id`) from the WorkOS JWT payload, unverified (the server verifies). */
export function factoryDroidOrgIdFromToken(token: string): string | undefined {
	const external = jwtClaims(token)?.external_org_id;
	return typeof external === "string" && external.length > 0 ? external : undefined;
}
