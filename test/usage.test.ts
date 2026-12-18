import { describe, expect, it } from "bun:test";
import { parseFactoryDroidUsage } from "../src/usage";

describe("parseFactoryDroidUsage", () => {
	it("reports active pool windows and zeroes lapsed ones", () => {
		const now = Date.parse("2026-12-18T12:00:00Z");
		const report = parseFactoryDroidUsage(
			{
				limits: {
					standard: { fiveHour: { usedPercent: 40, windowEnd: "2026-12-18T14:00:00Z" } },
					core: { weekly: { usedPercent: 100, windowEnd: "2026-12-01T00:00:00Z" } },
				},
				extraUsageBalanceCents: 250,
			},
			now,
		);
		const byId = new Map(report?.limits.map(limit => [limit.id, limit]));
		expect(byId.get("factory-droid:standard:5h")?.amount.used).toBe(40);
		expect(byId.get("factory-droid:standard:5h")?.window?.resetsAt).toBe(Date.parse("2026-12-18T14:00:00Z"));
		expect(byId.get("factory-droid:core:weekly")?.amount.used).toBe(0);
		expect(byId.get("factory-droid:extra-balance")?.amount.limit).toBe(2.5);
	});
});
