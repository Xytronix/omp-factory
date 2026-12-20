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

/** Per-wire base URL for an account region; the stream layer appends the path suffix. */
export function factoryDroidWireBaseUrl(wire: FactoryDroidWire, region: string | undefined): string {
	const host = factoryDroidApiBaseUrl(region);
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

/**
 * Client identity headers every Factory request carries: inference, images,
 * discovery, usage and the login identity checks. Callers add their own auth,
 * `Accept`, routing and SDK headers.
 *
 * `X-Factory-Request-Surface: cli_tui` is the usage-attribution surface the
 * droid CLI's interactive terminal UI sends; `droid exec` sends `cli_exec`.
 */
export function factoryDroidClientHeaders(orgId: string | undefined): Record<string, string> {
	return {
		"User-Agent": `factory-cli/${FACTORY_DROID_CLIENT_VERSION}`,
		"X-Client-Version": FACTORY_DROID_CLIENT_VERSION,
		"X-Factory-Client": "cli",
		"X-Factory-Request-Surface": "cli_tui",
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
