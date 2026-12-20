import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { factoryDroidApiKey, rememberAccountScope, withAccountScope } from "../src/credentials";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-factory-accounts-"));
let file: string;

beforeEach(() => {
	const dir = fs.mkdtempSync(path.join(root, "state-"));
	process.env.OMP_FACTORY_STATE_DIR = dir;
	file = path.join(dir, "accounts.json");
});
afterAll(() => {
	delete process.env.OMP_FACTORY_STATE_DIR;
	fs.rmSync(root, { recursive: true, force: true });
});

const read = (): Record<string, Record<string, string>> => JSON.parse(fs.readFileSync(file, "utf8"));

/** Fixed modification time, so this process's cached read cannot tell a later write apart. */
const STAMP = 1_000_000;

/** This process reads the file, then another process rewrites it unnoticed. */
function staleView(written: object): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "{}\n");
	fs.utimesSync(file, STAMP, STAMP);
	withAccountScope({ access: "a", refresh: "r", expires: 0, accountId: "nobody" });
	fs.writeFileSync(file, `${JSON.stringify(written)}\n`);
	fs.utimesSync(file, STAMP, STAMP);
}

describe("accounts.json shared by several omp processes", () => {
	it("keeps every account when processes with stale views record different accounts", async () => {
		const startAt = Date.now() + 1500;
		const script = path.join(import.meta.dir, "fixtures", "record-account.ts");
		const accounts = ["user_a", "user_b", "user_c", "user_d"];
		const runs = accounts.map(account =>
			Bun.spawn([process.execPath, script, account, `org-${account}`, String(startAt)], {
				env: { ...process.env },
				stdout: "inherit",
				stderr: "inherit",
			}),
		);
		expect(await Promise.all(runs.map(run => run.exited))).toEqual([0, 0, 0, 0]);
		const records = read();
		for (const account of accounts) {
			expect(records[account]).toEqual({
				orgId: `org-${account}`,
				region: "eu",
				inferenceRegion: "global",
				activeOrganizationId: `workos_${account}`,
			});
		}
		expect(fs.existsSync(`${file}.lock`)).toBe(false);
	}, 20_000);

	it("does not drop another process's account from a stale view", () => {
		const other = { orgId: "org-b", region: "eu", inferenceRegion: "global", activeOrganizationId: "workos_b" };
		staleView({ user_b: other });
		rememberAccountScope({ access: "a", refresh: "r", expires: 0, accountId: "user_a", orgId: "org-a", region: "global" });
		expect(read()).toEqual({ user_b: other, user_a: { orgId: "org-a", region: "global" } });
	});

	it("keeps the recorded inference region and WorkOS organization when the host stored only stock fields", () => {
		staleView({ user_1: { orgId: "org-1", region: "eu", inferenceRegion: "global", activeOrganizationId: "workos_1" } });
		factoryDroidApiKey({ access: "t", refresh: "r", expires: 0, accountId: "user_1", orgId: "org-1", region: "eu" });
		expect(read().user_1).toEqual({ orgId: "org-1", region: "eu", inferenceRegion: "global", activeOrganizationId: "workos_1" });
	});

	it("starts a fresh record when the account moved to another organization", () => {
		staleView({ user_1: { orgId: "org-1", region: "eu", inferenceRegion: "global", activeOrganizationId: "workos_1" } });
		rememberAccountScope({ access: "t", refresh: "r", expires: 0, accountId: "user_1", orgId: "org-2", region: "global" });
		expect(read().user_1).toEqual({ orgId: "org-2", region: "global" });
	});

	it("breaks a lock its holder left behind", () => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(`${file}.lock`, "");
		const old = (Date.now() - 60_000) / 1000;
		fs.utimesSync(`${file}.lock`, old, old);
		rememberAccountScope({ access: "t", refresh: "r", expires: 0, accountId: "user_1", orgId: "org-1" });
		expect(read().user_1).toEqual({ orgId: "org-1" });
		expect(fs.existsSync(`${file}.lock`)).toBe(false);
	});
});
