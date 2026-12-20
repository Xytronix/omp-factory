/**
 * One omp process recording its account: it reads accounts.json first (a
 * stale view once another process writes), waits until `startAt`, then
 * records `accountId`. Usage: bun record-account.ts <accountId> <orgId> <startAt>
 */
import { rememberAccountScope, withAccountScope } from "../../src/credentials";

const [accountId, orgId, startAt] = process.argv.slice(2);
withAccountScope({ access: "a", refresh: "r", expires: 0, accountId: "someone-else" });
await Bun.sleep(Math.max(0, Number(startAt) - Date.now()));
rememberAccountScope({
	access: "a",
	refresh: "r",
	expires: 0,
	accountId,
	orgId,
	region: "eu",
	inferenceRegion: "global",
	activeOrganizationId: `workos_${accountId}`,
});
