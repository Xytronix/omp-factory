/**
 * Factory account usage: per-pool (Standard credits / Droid Core) and
 * per-window (5 hour / weekly / monthly) limits from `GET /api/billing/limits`.
 */
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type {
	UsageAmount,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageWindow,
} from "@oh-my-pi/pi-ai/usage";
import { DAY_MS, HOUR_MS, parseIsoTimestamp, throwOnUsageAuthFailure, usageStatus, WEEK_MS } from "@oh-my-pi/pi-ai/usage/shared";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	FACTORY_DROID_REQUEST_SURFACE,
	factoryDroidApiBaseUrl,
	factoryDroidClientHeaders,
	factoryDroidOrgIdFromToken,
} from "./wire";

/** Id of the extra usage balance row, the one limit that is not a quota window. */
export const EXTRA_BALANCE_LIMIT_ID = "factory-droid:extra-balance";

const WINDOW_DEFS = [
	{ key: "fiveHour", id: "5h", label: "5 Hour", durationMs: 5 * HOUR_MS },
	{ key: "weekly", id: "weekly", label: "Weekly", durationMs: WEEK_MS },
	{ key: "monthly", id: "monthly", label: "Monthly", durationMs: 30 * DAY_MS },
] as const;

const POOL_DEFS = [
	{ key: "standard", label: "Standard credits" },
	{ key: "core", label: "Droid Core" },
] as const;

/**
 * Parses `GET /api/billing/limits` into a usage report: per-pool
 * (Standard credits / Droid Core)
 * × per-window (5h / weekly / monthly) percent-used limits, plus the extra
 * usage balance when present.
 */
export function parseFactoryDroidUsage(payload: unknown, fetchedAt = Date.now()): UsageReport | null {
	if (!isRecord(payload)) return null;
	if (payload.usesTokenRateLimitsBilling === false) {
		return {
			provider: "factory-droid",
			fetchedAt,
			limits: [],
			notes: ["This Factory account does not use token-rate-limit billing; no quota windows are exposed."],
			raw: payload,
		};
	}
	if (!isRecord(payload.limits)) return null;
	const limits: UsageLimit[] = [];

	for (const pool of POOL_DEFS) {
		const poolValue = payload.limits[pool.key];
		if (!isRecord(poolValue)) continue;
		for (const windowDef of WINDOW_DEFS) {
			const windowValue = poolValue[windowDef.key];
			if (!isRecord(windowValue)) continue;
			const usedPercent = toNumber(windowValue.usedPercent);
			if (usedPercent === undefined) continue;

			// Factory freezes a window at its last-used state when it lapses
			// instead of rolling it forward: an idle pool keeps reporting its
			// final usedPercent (e.g. 100) with a past windowEnd indefinitely,
			// and the next window starts lazily on the next request. The droid
			// CLI treats windowEnd >= now as "active" and filters everything
			// else out of the display ("Use Droid to start"); mirror that:
			// an inactive window reads as 0% used with no reset countdown.
			const windowEnd = parseIsoTimestamp(windowValue.windowEnd);
			const active = windowEnd !== undefined && windowEnd >= fetchedAt;
			const window: UsageWindow = {
				id: `${pool.key}-${windowDef.id}`,
				label: `${pool.label} ${windowDef.label}`,
				durationMs: windowDef.durationMs,
				...(active ? { resetsAt: windowEnd } : {}),
			};

			const effectiveUsedPercent = active ? usedPercent : 0;
			const usedFraction = Math.min(1, Math.max(0, effectiveUsedPercent / 100));
			const amount: UsageAmount = {
				used: effectiveUsedPercent,
				limit: 100,
				remaining: Math.max(0, 100 - effectiveUsedPercent),
				usedFraction,
				remainingFraction: Math.max(0, 1 - usedFraction),
				unit: "percent",
			};
			limits.push({
				id: `factory-droid:${pool.key}:${windowDef.id}`,
				label: `${pool.label} ${windowDef.label} window`,
				// `meter` keeps the two pools apart in omp's usage totals; an omp without it ignores the field.
				scope: { provider: "factory-droid", windowId: window.id, meter: pool.key } as UsageLimit["scope"],
				window,
				amount,
				status: usageStatus(usedFraction),
			});
		}
	}

	const balanceCents = toNumber(payload.extraUsageBalanceCents);
	if (balanceCents !== undefined && balanceCents > 0) {
		const balanceUsd = balanceCents / 100;
		limits.push({
			id: EXTRA_BALANCE_LIMIT_ID,
			label: "Extra usage balance",
			scope: { provider: "factory-droid" },
			amount: {
				used: 0,
				limit: balanceUsd,
				remaining: balanceUsd,
				usedFraction: 0,
				remainingFraction: 1,
				unit: "usd",
			},
			status: "ok",
		});
	}

	if (limits.length === 0) return null;
	return { provider: "factory-droid", fetchedAt, limits, raw: payload };
}

/**
 * Fetches scoped billing usage for account display and ranking. A 401/403
 * means the credential lost access and throws so cached quota is dropped;
 * any other failure means quota unknown. Inference failures never trigger a
 * billing probe.
 */
async function fetchFactoryDroidUsageReport(
	accessToken: string,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
	scope: { region?: string; orgId?: string } = {},
): Promise<UsageReport | null> {
	try {
		const response = await fetchImpl(`${factoryDroidApiBaseUrl(scope.region)}/api/billing/limits`, {
			headers: {
				Authorization: `Bearer ${accessToken}`,
				...factoryDroidClientHeaders(scope.orgId),
				"X-Factory-Request-Surface": FACTORY_DROID_REQUEST_SURFACE,
			},
			signal,
		});
		if (!response.ok) {
			throwOnUsageAuthFailure(response, "Factory Droid");
			return null;
		}
		const payload: unknown = await response.json();
		return parseFactoryDroidUsage(payload);
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		return null;
	}
}

export const factoryDroidUsageProvider: UsageProvider = {
	// Differs from the version of the provider omp once had built in, whose cached reports lack `meter`.
	cacheVersion: 5,
	id: "factory-droid",
	supports(params: UsageFetchParams): boolean {
		if (params.provider !== "factory-droid") return false;
		const { credential } = params;
		return credential.type === "oauth" ? Boolean(credential.accessToken) : false;
	},
	async fetchUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
		if (params.provider !== "factory-droid") return null;
		const { credential } = params;
		if (credential.type !== "oauth" || !credential.accessToken) return null;

		const orgId = credential.orgId ?? factoryDroidOrgIdFromToken(credential.accessToken);
		// droid names its organization on this call.
		if (!orgId) return null;

		const report = await fetchFactoryDroidUsageReport(credential.accessToken, ctx.fetch, params.signal, {
			region: credential.region,
			orgId,
		});
		if (!report) {
			ctx.logger?.warn("Factory Droid usage request failed", { provider: params.provider });
			return null;
		}
		const metadata = {
			...(credential.email ? { email: credential.email } : {}),
			...(credential.orgId ? { orgId: credential.orgId } : {}),
		};
		if (Object.keys(metadata).length > 0) report.metadata = metadata;
		return report;
	},
};
