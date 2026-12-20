import { describe, expect, it } from "bun:test";
import type { ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { ImageGenerationOptions } from "@oh-my-pi/pi-ai/images";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { generateFactoryDroidImage } from "../src/images";
import { factoryModel, workosJwt } from "./helpers";

/** A host key resolver over two stored accounts, counting how often it is asked. */
function twoAccounts(): { resolver: ApiKeyResolver; resolves: () => number } {
	let resolves = 0;
	const keys = ["user_1", "user_2"].map(sub => JSON.stringify({ token: workosJwt({ external_org_id: "org-1", sub }), orgId: "org-1" }));
	const resolver: ApiKeyResolver = () => keys[Math.min(resolves++, keys.length - 1)];
	return { resolver, resolves: () => resolves };
}

/** Factory answering every image request with `status` and `body`. */
function imageRoute(status: number, body: object): { fetch: FetchImpl; attempts: () => number } {
	let attempts = 0;
	const impl = async (input: string | URL | Request): Promise<Response> => {
		const url = String(input);
		if (url.endsWith("/api/feature-flags")) return Response.json({ flags: {} });
		if (url.endsWith("/api/organization/managed-settings")) return Response.json({ settings: {} });
		attempts++;
		return Response.json(body, { status });
	};
	return { fetch: impl as FetchImpl, attempts: () => attempts };
}

async function generate(fetchImpl: FetchImpl, resolver: ApiKeyResolver): Promise<unknown> {
	return generateFactoryDroidImage(factoryModel("gpt-image-2.6-flare"), { prompt: "a cat" }, {
		apiKey: resolver,
		fetch: fetchImpl,
	} as unknown as ImageGenerationOptions).catch(error => error);
}

describe("image requests and the host's account rotation", () => {
	it("fail once on Factory's usage policy refusal instead of replaying on every account", async () => {
		const accounts = twoAccounts();
		const route = imageRoute(403, {
			error: { type: "content_policy_rejected", message: "Request blocked by Factory's usage policy check" },
		});
		const failure = await generate(route.fetch, accounts.resolver);
		expect(failure).toBeInstanceOf(ProviderHttpError);
		expect((failure as ProviderHttpError).status).toBe(403);
		expect(route.attempts()).toBe(1);
		expect(accounts.resolves()).toBe(1);
	});

	it("still move to another account when a credential is rejected", async () => {
		const accounts = twoAccounts();
		const route = imageRoute(401, { error: { message: "invalid token" } });
		await generate(route.fetch, accounts.resolver);
		expect(route.attempts()).toBeGreaterThan(1);
	});
});
