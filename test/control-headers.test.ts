/**
 * Factory's control-plane calls against droid 1.38.0's captured requests
 * (`fixtures/droid-1.38.0.json`): the exact header names droid sets, in its
 * spelling, and their values. Bun sorts the headers a request sets by name and
 * appends its own, so the set and its spelling fix the wire order. droid sets
 * no user agent here and its runtime's default (`Bun/<version>`) goes out;
 * omp binaries replace that default, so the extension sets it explicitly.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { UsageFetchContext, UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import release from "../scripts/droid-release.json" with { type: "json" };
import { fetchAccountRoster } from "../src/discovery";
import { loginFactoryDroid, refreshFactoryDroidToken } from "../src/oauth";
import { factoryDroidUsageProvider } from "../src/usage";
import { FACTORY_DROID_RUNTIME_USER_AGENT } from "../src/wire";
import golden from "./fixtures/droid-1.38.0.json" with { type: "json" };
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

interface Sent {
	method: string;
	/** Header names and values exactly as the request set them. */
	headers: [string, string][];
	body: string | undefined;
}

/** Records every request by path as the caller built it, answering from `routes`. */
function recordingFetch(seen: Map<string, Sent>, routes: Record<string, () => Response>): FetchImpl {
	const impl = async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const headers = init?.headers;
		if (headers instanceof Headers || Array.isArray(headers)) throw new Error(`${url.pathname}: headers lose their spelling`);
		seen.set(url.pathname, {
			method: init?.method ?? "GET",
			headers: Object.entries(headers ?? {}).map(([name, value]): [string, string] => [name, String(value)]),
			body: typeof init?.body === "string" ? init.body : undefined,
		});
		const route = Object.keys(routes).find(suffix => url.pathname.endsWith(suffix));
		return route ? routes[route]() : new Response("not found", { status: 404 });
	};
	return impl as FetchImpl;
}

type ControlRoute = keyof typeof golden.control;

/** droid's headers for `route` plus the runtime user agent, in Bun's wire order. */
function droidHeaders(route: ControlRoute): [string, string][] {
	return [...golden.control[route].headers, ["User-Agent", FACTORY_DROID_RUNTIME_USER_AGENT]]
		.map(([name, value]) => [name, value] as [string, string])
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function expectDroidRequest(sent: Sent | undefined, route: ControlRoute): void {
	expect(sent?.method).toBe(golden.control[route].method);
	const ours = [...(sent?.headers ?? [])].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	expect(ours.map(([name]) => name)).toEqual(droidHeaders(route).map(([name]) => name));
	for (const [name, value] of droidHeaders(route)) {
		// Placeholders stand for per-account values.
		if (!value.includes("<")) expect(ours.find(([ourName]) => ourName === name)?.[1]).toBe(value);
	}
	const capture = golden.control[route];
	if ("form" in capture) expect([...new URLSearchParams(sent?.body).keys()]).toEqual(capture.form);
}

describe("Factory control requests match droid's", () => {
	it("sends droid's runtime user agent, the Bun release that built it", () => {
		expect(FACTORY_DROID_RUNTIME_USER_AGENT).toBe(`Bun/${release.linuxX64.runtime.replace(/^bun-v/, "")}`);
		for (const capture of Object.values(golden.control)) {
			if ("runtimeDefaults" in capture) expect(capture.runtimeDefaults["User-Agent"]).toBe(FACTORY_DROID_RUNTIME_USER_AGENT);
		}
	});

	it("on the WorkOS device login and whoami", async () => {
		const seen = new Map<string, Sent>();
		await loginFactoryDroid({
			onAuth: () => {},
			onPrompt: async () => "",
			fetch: recordingFetch(seen, {
				"/user_management/authorize/device": () =>
					Response.json({ device_code: "d", user_code: "U", verification_uri: "https://example.com", interval: 0 }),
				"/user_management/authenticate": () =>
					Response.json({ access_token: workosJwt({ external_org_id: "org-1", sub: "user_o", exp }), refresh_token: "r" }),
				"/api/cli/whoami": () => Response.json({ orgId: "org-1", region: "global" }),
			}),
		});
		expectDroidRequest(seen.get("/user_management/authorize/device"), "workos-device");
		expectDroidRequest(seen.get("/user_management/authenticate"), "workos-authenticate");
		expectDroidRequest(seen.get("/api/cli/whoami"), "whoami");
	}, 20_000);

	it("on the WorkOS refresh and whoami", async () => {
		const seen = new Map<string, Sent>();
		await refreshFactoryDroidToken(
			{ access: "old", refresh: "r", expires: 0, accountId: "user_h", orgId: "org-1" },
			undefined,
			recordingFetch(seen, {
				"/user_management/authenticate": () =>
					Response.json({ access_token: workosJwt({ external_org_id: "org-1", sub: "user_h", exp }), refresh_token: "r2" }),
				"/api/cli/whoami": () => Response.json({ orgId: "org-1", region: "global" }),
			}),
		);
		expectDroidRequest(seen.get("/user_management/authenticate"), "workos-refresh");
		expectDroidRequest(seen.get("/api/cli/whoami"), "whoami");
	});

	it("on feature flags and managed settings", async () => {
		const seen = new Map<string, Sent>();
		await fetchAccountRoster(
			{ token: "control-roster", orgId: "org-1" },
			recordingFetch(seen, {
				"/api/feature-flags": () => Response.json({ flags: {} }),
				"/api/organization/managed-settings": () => Response.json({ settings: {} }),
			}),
		);
		expectDroidRequest(seen.get("/api/feature-flags"), "feature-flags");
		expectDroidRequest(seen.get("/api/organization/managed-settings"), "managed-settings");
	});

	it("on billing limits", async () => {
		const seen = new Map<string, Sent>();
		await factoryDroidUsageProvider.fetchUsage(
			{
				provider: "factory-droid",
				credential: { type: "oauth", accessToken: "t", orgId: "org-1" },
			} as unknown as UsageFetchParams,
			{ fetch: recordingFetch(seen, { "/api/billing/limits": () => Response.json({ limits: {} }) }) } as unknown as UsageFetchContext,
		);
		expectDroidRequest(seen.get("/api/billing/limits"), "billing-limits");
	});
});
