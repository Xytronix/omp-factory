/**
 * Factory account scope carried with each request.
 *
 * A Factory credential resolves to a residency region (API host), an
 * inference region (eligible upstreams) and a Factory organization. The host
 * hands the provider only the string `getApiKey` returns, so that string is a
 * small JSON object holding the bearer and the scope. Hosts without a
 * built-in factory-droid provider keep only the stock OAuth fields across a
 * token refresh, so the inference region and the WorkOS organization a
 * refresh selected are also recorded in `<agentDir>/omp-factory/accounts.json`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { type AccountScope, type FactoryDroidRegion, factoryDroidOrgIdFromToken, jwtClaims } from "./wire";

/** OAuth credentials with the Factory-specific scope fields. */
export type FactoryDroidCredentials = OAuthCredentials & {
	/** Factory organization inference scope, independent of account residency. */
	inferenceRegion?: FactoryDroidRegion;
	/** WorkOS selected organization; never used as a Factory API organization header. */
	activeOrganizationId?: string;
};

/** What a request needs from the credential: the bearer and its account scope. */
export interface FactoryDroidKey extends AccountScope {
	token: string;
}

interface AccountRecord {
	orgId?: string;
	region?: string;
	inferenceRegion?: FactoryDroidRegion;
	activeOrganizationId?: string;
}

function isRegion(value: unknown): value is FactoryDroidRegion {
	return value === "global" || value === "us" || value === "eu";
}

function accountsFile(): string {
	return path.join(process.env.OMP_FACTORY_STATE_DIR || path.join(getAgentDir(), "omp-factory"), "accounts.json");
}

let accounts: Map<string, AccountRecord> | undefined;

function loadAccounts(): Map<string, AccountRecord> {
	if (accounts) return accounts;
	accounts = new Map();
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(accountsFile(), "utf8"));
		if (parsed && typeof parsed === "object") {
			for (const [key, value] of Object.entries(parsed)) {
				if (value && typeof value === "object") accounts.set(key, value as AccountRecord);
			}
		}
	} catch {
		// No record yet, or an unreadable one: the stored credential fields apply.
	}
	return accounts;
}

/** The WorkOS user a credential belongs to; refreshes rotate tokens but keep it. */
function accountKey(credentials: Pick<OAuthCredentials, "accountId" | "email">): string | undefined {
	return credentials.accountId || credentials.email || undefined;
}

/**
 * Record the scope a login or refresh resolved, so the next request and
 * refresh see it even when the host stored only the stock fields.
 */
export function rememberAccountScope(credentials: FactoryDroidCredentials): void {
	const key = accountKey(credentials);
	if (!key) return;
	const records = loadAccounts();
	const record: AccountRecord = {
		...(credentials.orgId && { orgId: credentials.orgId }),
		...(credentials.region && { region: credentials.region }),
		...(credentials.inferenceRegion && { inferenceRegion: credentials.inferenceRegion }),
		...(credentials.activeOrganizationId && { activeOrganizationId: credentials.activeOrganizationId }),
	};
	const previous = records.get(key);
	if (
		previous?.orgId === record.orgId &&
		previous?.region === record.region &&
		previous?.inferenceRegion === record.inferenceRegion &&
		previous?.activeOrganizationId === record.activeOrganizationId
	) {
		return;
	}
	records.set(key, record);
	try {
		const file = accountsFile();
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.writeFileSync(file, `${JSON.stringify(Object.fromEntries(records), null, "\t")}\n`, { mode: 0o600 });
	} catch {
		// Best effort: the scope is resolved again on the next refresh.
	}
}

/**
 * The stored credential completed with the recorded scope. A record only
 * applies while it names the credential's organization: another organization
 * must not inherit its inference region.
 */
export function withAccountScope(credentials: FactoryDroidCredentials): FactoryDroidCredentials {
	const key = accountKey(credentials);
	const record = key ? loadAccounts().get(key) : undefined;
	if (!record) return credentials;
	const sameOrg = !record.orgId || !credentials.orgId || record.orgId === credentials.orgId;
	return {
		...credentials,
		inferenceRegion: (sameOrg ? record.inferenceRegion : undefined) ?? credentials.inferenceRegion,
		activeOrganizationId: credentials.activeOrganizationId ?? record.activeOrganizationId,
	};
}

/** The string the host threads into every request for this credential. */
export function factoryDroidApiKey(credentials: OAuthCredentials): string {
	const scoped = withAccountScope(credentials);
	// omp hands model discovery the bare access token, so the scope it needs is
	// read back from the record (written only when it changed).
	rememberAccountScope(scoped);
	const key: FactoryDroidKey = {
		token: scoped.access,
		...(scoped.region && { region: scoped.region }),
		...(scoped.inferenceRegion && { inferenceRegion: scoped.inferenceRegion }),
		...(scoped.orgId && { orgId: scoped.orgId }),
	};
	return JSON.stringify(key);
}

/**
 * Parse what `factoryDroidApiKey` produced. A bare bearer (an environment
 * variable or a models.yml key) is accepted too and scoped by its own claims.
 */
export function parseFactoryDroidKey(raw: string): FactoryDroidKey {
	const trimmed = raw.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && "token" in parsed && typeof parsed.token === "string") {
				const region = "region" in parsed && typeof parsed.region === "string" ? parsed.region : undefined;
				const inferenceRegion = "inferenceRegion" in parsed ? parsed.inferenceRegion : undefined;
				const orgId = "orgId" in parsed && typeof parsed.orgId === "string" ? parsed.orgId : undefined;
				return {
					token: parsed.token.trim(),
					...(region && { region }),
					...(isRegion(inferenceRegion) && { inferenceRegion }),
					...(orgId && { orgId }),
				};
			}
		} catch {
			// Not the structured form; treated as a bare bearer below.
		}
	}
	// A bare WorkOS bearer takes the scope recorded for its user and organization.
	const claims = jwtClaims(trimmed);
	const orgId = factoryDroidOrgIdFromToken(trimmed);
	const sub = typeof claims?.sub === "string" ? claims.sub : undefined;
	const record = sub ? loadAccounts().get(sub) : undefined;
	const recorded = record && (!record.orgId || !orgId || record.orgId === orgId) ? record : undefined;
	return {
		token: trimmed,
		...(recorded?.region && { region: recorded.region }),
		...(recorded?.inferenceRegion && { inferenceRegion: recorded.inferenceRegion }),
		...((orgId ?? recorded?.orgId) && { orgId: orgId ?? recorded?.orgId }),
	};
}
