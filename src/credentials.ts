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
import * as AIError from "@oh-my-pi/pi-ai/error";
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

/** Lock retries before a write is skipped; a held lock is released within milliseconds. */
const LOCK_ATTEMPTS = 200;
const LOCK_RETRY_MS = 10;
/** A lock older than this was left by a process that died while holding it. */
const STALE_LOCK_MS = 10_000;

/** The records last read, with the file and modification time they came from. */
let cache: { file: string; mtimeMs: number | undefined; records: Map<string, AccountRecord> } | undefined;

function modifiedAt(file: string): number | undefined {
	try {
		return fs.statSync(file).mtimeMs;
	} catch {
		return undefined;
	}
}

function readAccountsFile(file: string): Map<string, AccountRecord> {
	const records = new Map<string, AccountRecord>();
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object") {
			for (const [key, value] of Object.entries(parsed)) {
				if (value && typeof value === "object") records.set(key, value as AccountRecord);
			}
		}
	} catch {
		// No record yet, or an unreadable one: the stored credential fields apply.
	}
	return records;
}

/** Recorded scopes; read again once another process rewrote the file. */
function loadAccounts(): Map<string, AccountRecord> {
	const file = accountsFile();
	const mtimeMs = modifiedAt(file);
	if (cache?.file === file && cache.mtimeMs === mtimeMs) return cache.records;
	cache = { file, mtimeMs, records: readAccountsFile(file) };
	return cache.records;
}

/** Run `update` holding `<file>.lock`; undefined when another holder kept it past every retry. */
function withAccountsLock<T>(file: string, update: () => T): T | undefined {
	const lock = `${file}.lock`;
	for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
		let fd: number;
		try {
			fd = fs.openSync(lock, "wx", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const lockedAt = modifiedAt(lock);
			if (lockedAt !== undefined && Date.now() - lockedAt > STALE_LOCK_MS) {
				fs.rmSync(lock, { force: true });
				continue;
			}
			Bun.sleepSync(LOCK_RETRY_MS);
			continue;
		}
		try {
			return update();
		} finally {
			fs.closeSync(fd);
			fs.rmSync(lock, { force: true });
		}
	}
	return undefined;
}

/** Replace `file` in one step, so a concurrent reader sees the old or the new records, never a partial write. */
function writeAccountsFile(file: string, records: Map<string, AccountRecord>): void {
	const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(Object.fromEntries(records), null, "\t")}\n`, { mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (error) {
		fs.rmSync(temp, { force: true });
		throw error;
	}
}

/** The WorkOS user a credential belongs to; refreshes rotate tokens but keep it. */
function accountKey(credentials: Pick<OAuthCredentials, "accountId" | "email">): string | undefined {
	return credentials.accountId || credentials.email || undefined;
}

/**
 * `update` over the recorded fields it leaves unset. A credential carrying
 * only the stock fields keeps the recorded inference region and WorkOS
 * organization; another Factory organization starts a fresh record.
 */
function mergeRecord(previous: AccountRecord | undefined, update: AccountRecord): AccountRecord {
	if (!previous || (previous.orgId && update.orgId && previous.orgId !== update.orgId)) return update;
	return { ...previous, ...update };
}

function sameRecord(a: AccountRecord | undefined, b: AccountRecord): boolean {
	return (
		a?.orgId === b.orgId &&
		a?.region === b.region &&
		a?.inferenceRegion === b.inferenceRegion &&
		a?.activeOrganizationId === b.activeOrganizationId
	);
}

/**
 * Record the scope a login or refresh resolved, so the next request and
 * refresh see it even when the host stored only the stock fields. Several omp
 * processes share the file: the write re-reads it under a lock and changes
 * only this account's record.
 */
export function rememberAccountScope(credentials: FactoryDroidCredentials): void {
	const key = accountKey(credentials);
	if (!key) return;
	const update: AccountRecord = {
		...(credentials.orgId && { orgId: credentials.orgId }),
		...(credentials.region && { region: credentials.region }),
		...(credentials.inferenceRegion && { inferenceRegion: credentials.inferenceRegion }),
		...(credentials.activeOrganizationId && { activeOrganizationId: credentials.activeOrganizationId }),
	};
	const known = loadAccounts().get(key);
	if (sameRecord(known, mergeRecord(known, update))) return;
	try {
		const file = accountsFile();
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		withAccountsLock(file, () => {
			const records = readAccountsFile(file);
			const previous = records.get(key);
			const merged = mergeRecord(previous, update);
			if (!sameRecord(previous, merged)) {
				records.set(key, merged);
				writeAccountsFile(file, records);
			}
			cache = { file, mtimeMs: modifiedAt(file), records };
		});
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
				const orgId =
					"orgId" in parsed && typeof parsed.orgId === "string" ? parsed.orgId : factoryDroidOrgIdFromToken(parsed.token);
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

/**
 * Refuse a key that names no organization: droid signs in to one and names it
 * on every request, so a request without it is not one droid could send.
 */
export function requireFactoryOrganization(key: FactoryDroidKey): void {
	if (key.orgId) return;
	throw new AIError.ConfigurationError(
		"This key names no Factory organization. Remove the Factory key from models.yml and run `omp login factory-droid`.",
	);
}
