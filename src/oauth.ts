/**
 * Factory login: WorkOS device authorization (RFC 8628) with Factory's public
 * CLI client, then Factory's own identity check that resolves the account's
 * organization, residency region and inference region.
 */
import * as AIError from "@oh-my-pi/pi-ai/error";
import { pollOAuthDeviceCodeFlow } from "@oh-my-pi/pi-ai/oauth/device-code";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { PROVIDER_ID } from "./constants";
import { type FactoryDroidCredentials, rememberAccountScope, withAccountScope } from "./credentials";
import {
	FACTORY_DROID_RUNTIME_USER_AGENT,
	factoryDroidApiBaseUrl,
	factoryDroidClientHeaders,
	jwtClaims,
	resolveFactoryDroidInferenceRegion,
} from "./wire";

/** Factory's public WorkOS client; its access token authorizes the Factory LLM proxy. */
export const WORKOS_CLIENT_ID = "client_01HNM792M5G5G1A2THWPXKFMXB";
const WORKOS_DEVICE_URL = "https://api.workos.com/user_management/authorize/device";
const WORKOS_TOKEN_URL = "https://api.workos.com/user_management/authenticate";
const WORKOS_TIMEOUT_MS = 15_000;
/** Lifetime assumed for an access token whose JWT carries no expiry. */
const FALLBACK_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Each Factory identity call gets its own deadline, so earlier slow calls do not eat into later ones. */
const FACTORY_TIMEOUT_MS = 15_000;


function stringAt(source: unknown, key: string): string | undefined {
	if (!isRecord(source)) return undefined;
	const value = source[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function boundedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new AIError.LoginCancelledError("Login cancelled");
}

async function postWorkOS(
	fetchImpl: FetchImpl,
	url: string,
	params: Record<string, string | undefined>,
	signal: AbortSignal | undefined,
): Promise<{ response: Response; body: unknown }> {
	const form = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) if (value !== undefined) form.set(key, value);
	const response = await fetchImpl(url, {
		method: "POST",
		// droid sets only the form type over its runtime's defaults (user agent,
		// `Accept: */*`).
		headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": FACTORY_DROID_RUNTIME_USER_AGENT },
		body: form.toString(),
		signal: boundedSignal(signal, WORKOS_TIMEOUT_MS),
	});
	const text = await response.text();
	let body: unknown = text;
	try {
		body = JSON.parse(text);
	} catch {
		// Non-JSON bodies are reported verbatim.
	}
	return { response, body };
}

function describeBody(body: unknown): string {
	return (typeof body === "string" ? body : JSON.stringify(body) ?? "").slice(0, 500);
}

/**
 * Project a WorkOS token response onto credentials: expiry from the JWT,
 * email and user id from the response (or the token's claims), and Factory's
 * organization from the `external_org_id` claim. A refresh that does not
 * rotate keeps the previous refresh token.
 */
export function mapWorkOSTokenResponse(body: unknown, previous?: FactoryDroidCredentials): FactoryDroidCredentials {
	const access = stringAt(body, "access_token");
	if (!access) {
		throw new AIError.OAuthError(`${PROVIDER_ID} token response missing access token: ${describeBody(body)}`, {
			kind: "validation",
			provider: PROVIDER_ID,
		});
	}
	const claims = jwtClaims(access);
	const exp = claims?.exp;
	const user = isRecord(body) ? body.user : undefined;
	const email = stringAt(user, "email") ?? stringAt(claims, "email");
	const accountId = stringAt(user, "id") ?? stringAt(claims, "sub");
	const orgId = stringAt(claims, "external_org_id");
	return {
		...previous,
		access,
		refresh: stringAt(body, "refresh_token") ?? previous?.refresh ?? "",
		expires: typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : Date.now() + FALLBACK_LIFETIME_MS,
		...(email !== undefined && { email }),
		...(accountId !== undefined && { accountId }),
		orgId,
	};
}

interface IdentityContext {
	phase: "login" | "refresh";
	/** The raw token response. */
	raw: unknown;
	/** The stored credential a refresh started from. */
	stored?: FactoryDroidCredentials;
	signal?: AbortSignal;
	fetch: FetchImpl;
}

/**
 * WorkOS organization a bearer without an org claim belongs to, from `/api/cli/org`.
 * These ids scope the WorkOS refresh grant; they are never Factory org ids.
 */
async function lookupWorkOSOrganization(
	credentials: FactoryDroidCredentials,
	region: string | undefined,
	context: IdentityContext,
): Promise<string | undefined> {
	try {
		const response = await context.fetch(`${factoryDroidApiBaseUrl(region)}/api/cli/org`, {
			// Never observed from droid (its whoami already names the org); sent
			// with its control-plane client headers and no Accept.
			headers: {
				Authorization: `Bearer ${credentials.access}`,
				...factoryDroidClientHeaders(credentials.orgId),
			},
			signal: boundedSignal(context.signal, FACTORY_TIMEOUT_MS),
		});
		if (!response.ok) return undefined;
		const body: unknown = await response.json();
		if (!isRecord(body) || !Array.isArray(body.workosOrgIds)) return undefined;
		const [orgId] = body.workosOrgIds;
		return typeof orgId === "string" && orgId ? orgId : undefined;
	} catch {
		throwIfCancelled(context.signal);
		return undefined;
	}
}

/**
 * Read `/api/cli/whoami` for `identity`'s bearer. `accepted` is true only when
 * Factory answered for this bearer with an organization. A login that whoami
 * leaves without an organization comes back with the error to report.
 */
async function readWhoami(
	identity: FactoryDroidCredentials,
	context: IdentityContext,
): Promise<{ identity: FactoryDroidCredentials; accepted: boolean; failure?: AIError.OAuthError }> {
	const unresolved = () =>
		context.phase === "login" && !identity.orgId
			? new AIError.OAuthError("Factory login did not resolve an organization", {
					kind: "validation",
					provider: PROVIDER_ID,
				})
			: undefined;
	try {
		const response = await context.fetch(`${factoryDroidApiBaseUrl(identity.region)}/api/cli/whoami`, {
			// droid's identity check after a token grant (login and refresh): the
			// extended-identity flag over its runtime's user agent, without the
			// org (whoami names it), client headers or Accept.
			headers: {
				Authorization: `Bearer ${identity.access}`,
				"User-Agent": FACTORY_DROID_RUNTIME_USER_AGENT,
				"X-Factory-Whoami-Extended": "true",
			},
			signal: boundedSignal(context.signal, FACTORY_TIMEOUT_MS),
		});
		if (!response.ok && context.phase === "login") {
			const failure = new AIError.OAuthError(
				`Factory identity check failed (${response.status}): ${await response.text()}`,
				{ kind: "validation", provider: PROVIDER_ID, status: response.status },
			);
			return { identity, accepted: false, failure };
		}
		if (response.ok) {
			const body: unknown = await response.json();
			if (isRecord(body)) {
				const orgId = typeof body.orgId === "string" && body.orgId ? body.orgId : identity.orgId;
				// A different organization must not inherit the stored scope.
				const carried = !orgId || !identity.orgId || orgId === identity.orgId ? identity : undefined;
				const region = body.region === "eu" || body.region === "global" ? body.region : carried?.region;
				const inferenceRegion =
					body.inferenceRegion === "global" || body.inferenceRegion === "eu" || body.inferenceRegion === "us"
						? body.inferenceRegion
						: resolveFactoryDroidInferenceRegion({ region, inferenceRegion: carried?.inferenceRegion });
				const resolved = { ...identity, orgId, region, inferenceRegion };
				return { identity: resolved, accepted: Boolean(orgId), failure: orgId ? undefined : unresolved() };
			}
		}
	} catch (error) {
		throwIfCancelled(context.signal);
		if (context.phase === "login") throw error;
		// A refresh keeps the identity it already had.
	}
	throwIfCancelled(context.signal);
	return { identity, accepted: false, failure: unresolved() };
}

/** Resolve the canonical Factory identity: residency chooses the host, inference scope the eligible routes. */
async function resolveFactoryIdentity(
	credentials: FactoryDroidCredentials,
	context: IdentityContext,
): Promise<FactoryDroidCredentials> {
	throwIfCancelled(context.signal);
	if (!isRecord(context.raw) || typeof context.raw.refresh_token !== "string" || !credentials.refresh) {
		throw new AIError.OAuthError("Factory token response missing refresh token", {
			kind: "validation",
			provider: PROVIDER_ID,
		});
	}
	const stored = context.stored;
	const selectedOrg =
		typeof context.raw.organization_id === "string" ? context.raw.organization_id : stored?.activeOrganizationId;
	// The token's Factory org claim belongs to the new bearer: a different
	// claim is an org change even when the WorkOS selection is unchanged.
	const factoryOrgChanged = Boolean(credentials.orgId && stored?.orgId && credentials.orgId !== stored.orgId);
	const sameOrg =
		!factoryOrgChanged &&
		(!selectedOrg || !stored?.activeOrganizationId || selectedOrg === stored.activeOrganizationId);
	const identity: FactoryDroidCredentials = {
		...credentials,
		activeOrganizationId: selectedOrg,
		orgId: credentials.orgId ?? (sameOrg ? stored?.orgId : undefined),
		region: sameOrg ? stored?.region : undefined,
		inferenceRegion: sameOrg ? stored?.inferenceRegion : undefined,
	};
	const whoami = await readWhoami(identity, context);
	// Factory rejects a bearer without an org claim. When neither the new
	// bearer's claim nor whoami names an organization and no WorkOS
	// organization is selected yet, scope the grant to the account's one. The
	// scoped refresh resolves its identity with that organization selected, so
	// it never repeats.
	if (!credentials.orgId && !whoami.accepted && !selectedOrg) {
		const workosOrg = await lookupWorkOSOrganization(credentials, identity.region, context);
		if (workosOrg) {
			let scoped: FactoryDroidCredentials | undefined;
			try {
				scoped = await refreshGrant({ ...identity, activeOrganizationId: workosOrg }, context.signal, context.fetch);
			} catch {
				// Fall through: the identity check reports why the bearer is unusable.
				throwIfCancelled(context.signal);
			}
			if (scoped) {
				// The scoped grant rotated the refresh token, so a refresh keeps it either way.
				if (context.phase === "refresh") return scoped;
				// The nested refresh checked whoami leniently; a login must see Factory accept the bearer.
				const confirmed = await readWhoami(scoped, { ...context, phase: "login" });
				if (confirmed.failure) throw confirmed.failure;
				// The scoped grant may omit the user; keep the identity the login captured.
				return {
					...confirmed.identity,
					email: confirmed.identity.email ?? credentials.email,
					accountId: confirmed.identity.accountId ?? credentials.accountId,
				};
			}
		}
	}
	if (whoami.failure) throw whoami.failure;
	return whoami.identity;
}

/** One refresh-token grant plus the identity check, without recording the result. */
async function refreshGrant(
	credentials: FactoryDroidCredentials,
	signal: AbortSignal | undefined,
	fetchImpl: FetchImpl,
): Promise<FactoryDroidCredentials> {
	if (!credentials.refresh) {
		throw new AIError.OAuthError(`${PROVIDER_ID} credentials are missing a refresh token; sign in again`, {
			kind: "configuration",
			provider: PROVIDER_ID,
		});
	}
	const { response, body } = await postWorkOS(
		fetchImpl,
		WORKOS_TOKEN_URL,
		{
			grant_type: "refresh_token",
			refresh_token: credentials.refresh,
			client_id: WORKOS_CLIENT_ID,
			organization_id: credentials.activeOrganizationId,
		},
		signal,
	);
	if (!response.ok) {
		const code = stringAt(body, "error");
		throw new AIError.OAuthError(`${PROVIDER_ID} token refresh failed (${response.status}): ${describeBody(body)}`, {
			kind: "token-refresh",
			provider: PROVIDER_ID,
			status: response.status,
			code,
			// A revoked or expired grant never recovers; the account must sign in again.
			definitive: code === "invalid_grant",
		});
	}
	const refreshed = mapWorkOSTokenResponse(body, credentials);
	return resolveFactoryIdentity(refreshed, { phase: "refresh", raw: body, stored: credentials, signal, fetch: fetchImpl });
}

/** Refresh a stored Factory credential and record the scope it resolved. */
export async function refreshFactoryDroidToken(
	credentials: OAuthCredentials,
	signal?: AbortSignal,
	fetchImpl: FetchImpl = fetch,
): Promise<OAuthCredentials> {
	const refreshed = await refreshGrant(withAccountScope(credentials), signal, fetchImpl);
	rememberAccountScope(refreshed);
	return refreshed;
}

/** `/login factory-droid`: WorkOS device code, then Factory's identity check. */
export async function loginFactoryDroid(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const signal = callbacks.signal;
	const fetchImpl = callbacks.fetch ?? fetch;
	throwIfCancelled(signal);
	callbacks.onProgress?.("Requesting device authorization...");
	const device = await postWorkOS(fetchImpl, WORKOS_DEVICE_URL, { client_id: WORKOS_CLIENT_ID }, signal);
	if (!device.response.ok) {
		throw new AIError.OAuthError(
			`${PROVIDER_ID} device authorization failed: ${device.response.status} ${describeBody(device.body)}`,
			{ kind: "device-auth", provider: PROVIDER_ID, status: device.response.status },
		);
	}
	const userCode = stringAt(device.body, "user_code");
	const deviceCode = stringAt(device.body, "device_code");
	const verificationUri = stringAt(device.body, "verification_uri");
	if (!userCode || !deviceCode || !verificationUri) {
		throw new AIError.OAuthError(`${PROVIDER_ID} device authorization response missing required fields`, {
			kind: "validation",
			provider: PROVIDER_ID,
		});
	}
	callbacks.onAuth({
		url: stringAt(device.body, "verification_uri_complete") ?? verificationUri,
		instructions: `Enter code: ${userCode}`,
	});
	callbacks.onProgress?.("Waiting for device authorization...");
	const numberAt = (key: string) => {
		const value = isRecord(device.body) ? device.body[key] : undefined;
		return typeof value === "number" ? value : undefined;
	};
	const tokenBody = await pollOAuthDeviceCodeFlow<unknown>({
		intervalSeconds: numberAt("interval"),
		expiresInSeconds: numberAt("expires_in"),
		signal,
		poll: async pollSignal => {
			const { response, body } = await postWorkOS(
				fetchImpl,
				WORKOS_TOKEN_URL,
				{
					grant_type: "urn:ietf:params:oauth:grant-type:device_code",
					device_code: deviceCode,
					client_id: WORKOS_CLIENT_ID,
				},
				pollSignal,
			);
			const error = stringAt(body, "error");
			if (response.ok && error === undefined) return { status: "complete", value: body };
			switch (error) {
				case "authorization_pending":
					return { status: "pending" };
				case "slow_down":
					return { status: "slow_down" };
				default:
					return {
						status: "failed",
						message: `${PROVIDER_ID} device authorization failed: ${stringAt(body, "error_description") ?? error ?? response.status}`,
					};
			}
		},
	});
	const credentials = mapWorkOSTokenResponse(tokenBody);
	const resolved = await resolveFactoryIdentity(credentials, {
		phase: "login",
		raw: tokenBody,
		signal,
		fetch: fetchImpl,
	});
	rememberAccountScope(resolved);
	return resolved;
}
