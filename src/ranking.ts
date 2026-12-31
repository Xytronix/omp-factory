/**
 * Account choice among several signed-in accounts, by the credit pools `usage.ts` reports: a model draws on Droid
 * Core or on Standard credits, so the account with the most left in that pool serves it, and a spent pool blocks
 * only its own models on that account. The extra usage balance never ranks an account: a funded balance does not
 * say that the user wants it spent. An omp without the `ranking` field ignores this.
 */
import type { CredentialRankingContext, CredentialRankingStrategy, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { HOUR_MS, WEEK_MS } from "@oh-my-pi/pi-ai/usage/shared";
import { registryModel } from "./registry/registry";
import { EXTRA_BALANCE_LIMIT_ID } from "./usage";

function poolOf(context: CredentialRankingContext | undefined): string | undefined {
	return context?.modelId ? registryModel(context.modelId)?.quotaTier : undefined;
}

function windowsOf(report: UsageReport, pool: string | undefined): UsageLimit[] {
	return report.limits.filter(limit =>
		pool ? limit.id.startsWith(`factory-droid:${pool}:`) : limit.id !== EXTRA_BALANCE_LIMIT_ID,
	);
}

export const factoryDroidRanking = {
	findWindowLimits(report, context) {
		const limits = windowsOf(report, poolOf(context));
		return {
			primary: limits.find(limit => limit.window?.id.endsWith("-5h")),
			secondary: limits.find(limit => limit.window?.id.endsWith("-weekly")),
		};
	},
	/** The windows of the model's pool; a model of unknown pool sees both pools. */
	scopeLimits: (report, context) => windowsOf(report, poolOf(context)),
	blockScope: context => `pool:${poolOf(context) ?? "unknown"}`,
	blockScopes: context =>
		context ? [`pool:${poolOf(context) ?? "unknown"}`] : ["pool:core", "pool:standard", "pool:unknown"],
	healableBlockScopes(report) {
		// Factory refuses Core models with "Droid Core usage limit" while a Standard window is spent, yet reports
		// every Core window at 0%, so a Core report alone never proves that Core serves again.
		const windows = windowsOf(report, undefined);
		return [
			{ blockScope: "pool:core", limits: windows },
			{ blockScope: "pool:standard", limits: windowsOf(report, "standard") },
			{ blockScope: "pool:unknown", limits: windows },
		];
	},
	windowDefaults: { primaryMs: 5 * HOUR_MS, secondaryMs: WEEK_MS },
} satisfies CredentialRankingStrategy;
