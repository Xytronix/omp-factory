import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { OAuthError } from "@oh-my-pi/pi-ai/error";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { factoryDroidApiKey, parseFactoryDroidKey } from "../src/credentials";
import { loginFactoryDroid, refreshFactoryDroidToken, WORKOS_CLIENT_ID } from "../src/oauth";
import { workosJwt } from "./helpers";

let stateDir: string;
beforeAll(() => {
	stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-factory-oauth-"));
	process.env.OMP_FACTORY_STATE_DIR = stateDir;
});
afterAll(() => {
	delete process.env.OMP_FACTORY_STATE_DIR;
	fs.rmSync(stateDir, { recursive: true, force: true });
});

interface Call {
	url: string;
	form?: URLSearchParams;
	headers: Headers;
}

function fakeFactory(
	calls: Call[],
	routes: Record<string, (call: Call) => Response | Promise<Response>>,
): FetchImpl {
	const impl = async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const call: Call = {
			url,
			headers: new Headers(init?.headers),
			...(typeof init?.body === "string" ? { form: new URLSearchParams(init.body) } : {}),
		};
		calls.push(call);
		const route = Object.keys(routes).find(suffix => url.endsWith(suffix));
		if (!route) return new Response("not found", { status: 404 });
		return routes[route](call);
	};
	return impl as FetchImpl;
}

const exp = Math.floor(Date.now() / 1000) + 3600;

describe("refreshFactoryDroidToken", () => {
	it("refreshes for the selected WorkOS organization and records the resolved inference region", async () => {
		const calls: Call[] = [];
		const access = workosJwt({ external_org_id: "org-1", sub: "user_eu", exp });
		const refreshed = await refreshFactoryDroidToken(
			{
				access: "old",
				refresh: "refresh-1",
				expires: 0,
				accountId: "user_eu",
				orgId: "org-1",
				region: "eu",
				activeOrganizationId: "workos_org_1",
			} as Parameters<typeof refreshFactoryDroidToken>[0],
			undefined,
			fakeFactory(calls, {
				"/user_management/authenticate": () => Response.json({ access_token: access, refresh_token: "refresh-2" }),
				"/api/cli/whoami": () => Response.json({ orgId: "org-1", region: "eu", inferenceRegion: "global" }),
			}),
		);
		const grant = calls[0].form;
		expect(grant?.get("grant_type")).toBe("refresh_token");
		expect(grant?.get("refresh_token")).toBe("refresh-1");
		expect(grant?.get("client_id")).toBe(WORKOS_CLIENT_ID);
		expect(grant?.get("organization_id")).toBe("workos_org_1");
		expect(calls[1].url).toBe("https://api.eu.factory.ai/api/cli/whoami");
		// As droid's whoami after a grant: whoami names the org, the request does not.
		expect(calls[1].headers.get("x-factory-org-id")).toBeNull();
		expect(refreshed).toMatchObject({ access, refresh: "refresh-2", expires: exp * 1000, orgId: "org-1", region: "eu" });

		// A host that keeps only the stock OAuth fields still routes by the recorded scope.
		const stock = { access, refresh: "refresh-2", expires: exp * 1000, accountId: "user_eu", orgId: "org-1", region: "eu" };
		expect(parseFactoryDroidKey(factoryDroidApiKey(stock))).toEqual({
			token: access,
			region: "eu",
			inferenceRegion: "global",
			orgId: "org-1",
		});
	});

	it("scopes a bare access token, as omp hands it to model discovery, by the recorded account", () => {
		const access = workosJwt({ external_org_id: "org-eu", sub: "user_bare", exp });
		factoryDroidApiKey({
			access,
			refresh: "",
			expires: exp * 1000,
			accountId: "user_bare",
			orgId: "org-eu",
			region: "eu",
			inferenceRegion: "eu",
		} as Parameters<typeof factoryDroidApiKey>[0]);
		expect(parseFactoryDroidKey(access)).toEqual({ token: access, region: "eu", inferenceRegion: "eu", orgId: "org-eu" });
		// Another organization's token for the same user gets none of that scope.
		const moved = workosJwt({ external_org_id: "org-other", sub: "user_bare", exp });
		expect(parseFactoryDroidKey(moved)).toEqual({ token: moved, orgId: "org-other" });
	});

	it("does not carry the stored residency into another organization", async () => {
		const refreshed = await refreshFactoryDroidToken(
			{ access: "old", refresh: "r", expires: 0, accountId: "user_move", orgId: "org-old", region: "eu" },
			undefined,
			fakeFactory([], {
				"/user_management/authenticate": () =>
					Response.json({ access_token: workosJwt({ external_org_id: "org-new", sub: "user_move", exp }), refresh_token: "r2" }),
				"/api/cli/whoami": () => Response.json({ orgId: "org-new" }),
			}),
		);
		expect(refreshed).toMatchObject({ orgId: "org-new", region: undefined, inferenceRegion: "global" });
	});

	it("reports a revoked grant as definitive", async () => {
		const failure = await refreshFactoryDroidToken(
			{ access: "old", refresh: "dead", expires: 0 },
			undefined,
			fakeFactory([], {
				"/user_management/authenticate": () => Response.json({ error: "invalid_grant" }, { status: 400 }),
			}),
		).catch(error => error);
		expect(failure).toBeInstanceOf(OAuthError);
		expect((failure as OAuthError).definitive).toBe(true);
		expect((failure as OAuthError).kind).toBe("token-refresh");
	});
});

describe("loginFactoryDroid", () => {
	it("runs the WorkOS device flow and resolves the Factory identity", async () => {
		const calls: Call[] = [];
		const access = workosJwt({ external_org_id: "org-9", sub: "user_9", email: "dev@example.com", exp });
		let polls = 0;
		const shown: Array<{ url: string; instructions?: string }> = [];
		const credentials = await loginFactoryDroid({
			onAuth: info => shown.push(info),
			onPrompt: async () => "",
			fetch: fakeFactory(calls, {
				"/user_management/authorize/device": () =>
					Response.json({
						device_code: "dev-code",
						user_code: "ABCD-EFGH",
						verification_uri: "https://example.com/device",
						verification_uri_complete: "https://example.com/device?code=ABCD-EFGH",
						interval: 0,
						expires_in: 60,
					}),
				"/user_management/authenticate": () =>
					++polls === 1
						? Response.json({ error: "authorization_pending" }, { status: 400 })
						: Response.json({ access_token: access, refresh_token: "refresh-9", user: { id: "user_9", email: "dev@example.com" } }),
				"/api/cli/whoami": () => Response.json({ orgId: "org-9", region: "global" }),
			}),
		});
		expect(shown).toEqual([{ url: "https://example.com/device?code=ABCD-EFGH", instructions: "Enter code: ABCD-EFGH" }]);
		expect(calls[0].form?.get("client_id")).toBe(WORKOS_CLIENT_ID);
		const poll = calls.find(call => call.form?.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code");
		expect(poll?.form?.get("device_code")).toBe("dev-code");
		expect(credentials).toMatchObject({
			access,
			refresh: "refresh-9",
			email: "dev@example.com",
			accountId: "user_9",
			orgId: "org-9",
			region: "global",
			inferenceRegion: "global",
		});
	}, 20_000);

	it("fails a login Factory resolves to no organization", async () => {
		const failure = await loginFactoryDroid({
			onAuth: () => {},
			onPrompt: async () => "",
			fetch: fakeFactory([], {
				"/user_management/authorize/device": () =>
					Response.json({ device_code: "d", user_code: "U", verification_uri: "https://example.com", interval: 0 }),
				"/user_management/authenticate": () =>
					Response.json({ access_token: workosJwt({ sub: "user_x", exp }), refresh_token: "r" }),
				"/api/cli/whoami": () => Response.json({}),
				"/api/cli/org": () => Response.json({ workosOrgIds: [] }),
			}),
		}).catch(error => error);
		expect(failure).toBeInstanceOf(OAuthError);
		expect(String((failure as Error).message)).toContain("did not resolve an organization");
	}, 20_000);
});
