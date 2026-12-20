import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { UsageFetchContext, UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { fetchAccountRoster } from "../src/discovery";
import { loginFactoryDroid, refreshFactoryDroidToken } from "../src/oauth";
import { factoryDroidUsageProvider } from "../src/usage";
import { FACTORY_DROID_CLIENT_VERSION } from "../src/wire";
import { workosJwt } from "./helpers";

let stateDir: string;
beforeAll(() => {
	stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-factory-control-"));
	process.env.OMP_FACTORY_STATE_DIR = stateDir;
});
afterAll(() => {
	delete process.env.OMP_FACTORY_STATE_DIR;
	fs.rmSync(stateDir, { recursive: true, force: true });
});

const exp = Math.floor(Date.now() / 1000) + 3600;
const CLIENT = ["user-agent", "x-client-version", "x-factory-client", "x-factory-request-surface"];

/** Records the headers of every request by path, answering from `routes`. */
function recordingFetch(seen: Map<string, Headers>, routes: Record<string, () => Response>): FetchImpl {
	const impl = async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		seen.set(url.pathname, new Headers(init?.headers));
		const route = Object.keys(routes).find(suffix => url.pathname.endsWith(suffix));
		return route ? routes[route]() : new Response("not found", { status: 404 });
	};
	return impl as FetchImpl;
}

function expectClientIdentity(headers: Headers | undefined, names: readonly string[]): void {
	expect([...(headers?.keys() ?? [])].sort()).toEqual([...names].sort());
	expect(headers?.get("user-agent")).toBe(`factory-cli/${FACTORY_DROID_CLIENT_VERSION}`);
	expect(headers?.get("x-client-version")).toBe(FACTORY_DROID_CLIENT_VERSION);
	expect(headers?.get("x-factory-client")).toBe("cli");
	expect(headers?.get("x-factory-request-surface")).toBe("cli_tui");
}

describe("Factory control requests carry the droid client identity", () => {
	it("on whoami", async () => {
		const seen = new Map<string, Headers>();
		await refreshFactoryDroidToken(
			{ access: "old", refresh: "r", expires: 0, accountId: "user_h", orgId: "org-1" },
			undefined,
			recordingFetch(seen, {
				"/user_management/authenticate": () =>
					Response.json({ access_token: workosJwt({ external_org_id: "org-1", sub: "user_h", exp }), refresh_token: "r2" }),
				"/api/cli/whoami": () => Response.json({ orgId: "org-1", region: "global" }),
			}),
		);
		expectClientIdentity(seen.get("/api/cli/whoami"), [
			"accept",
			"authorization",
			...CLIENT,
			"x-factory-org-id",
			"x-factory-whoami-extended",
		]);
	});

	it("on the WorkOS organization lookup", async () => {
		const seen = new Map<string, Headers>();
		await loginFactoryDroid({
			onAuth: () => {},
			onPrompt: async () => "",
			fetch: recordingFetch(seen, {
				"/user_management/authorize/device": () =>
					Response.json({ device_code: "d", user_code: "U", verification_uri: "https://example.com", interval: 0 }),
				"/user_management/authenticate": () =>
					Response.json({ access_token: workosJwt({ sub: "user_o", exp }), refresh_token: "r" }),
				"/api/cli/whoami": () => Response.json({}),
				"/api/cli/org": () => Response.json({ workosOrgIds: [] }),
			}),
		}).catch(() => undefined);
		expectClientIdentity(seen.get("/api/cli/org"), ["accept", "authorization", ...CLIENT]);
		expectClientIdentity(seen.get("/api/cli/whoami"), [
			"accept",
			"authorization",
			...CLIENT,
			"x-factory-whoami-extended",
		]);
	}, 20_000);

	it("on feature flags and managed settings", async () => {
		const seen = new Map<string, Headers>();
		await fetchAccountRoster(
			{ token: "control-roster", orgId: "org-1" },
			recordingFetch(seen, {
				"/api/feature-flags": () => Response.json({ flags: {} }),
				"/api/organization/managed-settings": () => Response.json({ settings: {} }),
			}),
		);
		for (const route of ["/api/feature-flags", "/api/organization/managed-settings"]) {
			expectClientIdentity(seen.get(route), ["authorization", ...CLIENT, "x-factory-org-id"]);
		}
	});

	it("on billing limits", async () => {
		const seen = new Map<string, Headers>();
		await factoryDroidUsageProvider.fetchUsage(
			{
				provider: "factory-droid",
				credential: { type: "oauth", accessToken: "t", orgId: "org-1" },
			} as unknown as UsageFetchParams,
			{ fetch: recordingFetch(seen, { "/api/billing/limits": () => Response.json({ limits: {} }) }) } as unknown as UsageFetchContext,
		);
		expectClientIdentity(seen.get("/api/billing/limits"), ["accept", "authorization", ...CLIENT, "x-factory-org-id"]);
	});
});
