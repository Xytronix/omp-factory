/**
 * The droid CLI's chat request shape, as captured from the release in
 * `scripts/droid-release.json` against a local stub. The shared transports
 * build each request; this module brings what they hand to `fetch` back to
 * that shape:
 *
 * - Header set and spelling. droid's Anthropic and OpenAI SDK clients send
 *   lower-case identity headers and nothing else; Bun sorts request headers
 *   by name and appends `Connection`, `Host`, `Accept-Encoding` and
 *   `Content-Length` itself, so the set and its spelling fix the wire order.
 *   Headers a host adds for other providers (`x-app`,
 *   `anthropic-dangerous-direct-browser-access`, `X-Claude-Code-Session-Id`,
 *   `X-Stainless-*`, explicit `Connection` / `Accept-Encoding`) never reach
 *   the wire.
 * - `anthropic-beta` order and top-level body key order.
 * - Responses: `instructions` carries the Droid identity sentence alone and
 *   the full system prompt leads `input` as a developer message.
 */
import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import type { FactoryDroidWire } from "../wire";
import { DROID_SYSTEM_PREFIX } from "./identity";

/** Wires whose requests a shared SDK transport builds. */
export type FactoryDroidSdkWire = Exclude<FactoryDroidWire, "google-generate">;

/** Identity and routing headers droid's SDK clients send, in their spelling. */
const SDK_HEADER_NAMES = [
	"Accept",
	"Authorization",
	"Content-Type",
	"User-Agent",
	"x-api-provider",
	"x-assistant-message-id",
	"x-client-version",
	"x-factory-client",
	"x-factory-org-id",
	"x-factory-request-surface",
	"x-factory-turn-id",
	"x-factory-turn-trigger",
	"x-message-call-type",
	"x-provider-routing-source",
	"x-session-id",
	// Never sent by droid, but a compressed body is undecodable without it.
	"Content-Encoding",
];

const WIRE_HEADER_NAMES: Record<FactoryDroidSdkWire, ReadonlyMap<string, string>> = {
	"anthropic-messages": nameMap([...SDK_HEADER_NAMES, "anthropic-beta", "anthropic-version"]),
	"openai-responses": nameMap([...SDK_HEADER_NAMES, "openai-platform"]),
	"openai-completions": nameMap([...SDK_HEADER_NAMES, "openai-platform"]),
};

function nameMap(names: readonly string[]): ReadonlyMap<string, string> {
	return new Map(names.map(name => [name.toLowerCase(), name]));
}

/**
 * droid's `anthropic-beta` order: thinking controls, then model-tier betas,
 * then the refusal-fallback pair, with tool streaming last. Betas droid never
 * sends keep their relative order just before tool streaming.
 */
const ANTHROPIC_BETA_ORDER = [
	"thinking-display-updates-2026-08-18",
	"thinking-binding-controls-2026-08-01",
	"effort-2025-11-24",
	"interleaved-thinking-2025-05-14",
	"fast-mode-2026-02-01",
	"server-side-fallback-2026-06-01",
	"fallback-credit-2026-06-01",
	"fine-grained-tool-streaming-2025-05-14",
];
const UNKNOWN_BETA_RANK = ANTHROPIC_BETA_ORDER.length - 1.5;

function betaRank(beta: string): number {
	const rank = ANTHROPIC_BETA_ORDER.indexOf(beta);
	return rank < 0 ? UNKNOWN_BETA_RANK : rank;
}

/** A beta header value in droid's order. */
export function droidBetaOrder(value: string): string {
	const betas = value
		.split(",")
		.map(beta => beta.trim())
		.filter(Boolean);
	return betas.sort((a, b) => betaRank(a) - betaRank(b)).join(",");
}

/**
 * The request headers droid sends on an SDK wire: the allowed names in
 * droid's spelling, `Accept: application/json`, and every header the caller
 * set explicitly (`callerNames`, lower-case) under its own spelling.
 */
export function droidSdkHeaders(
	wire: FactoryDroidSdkWire,
	source: ConstructorParameters<typeof Headers>[0],
	callerNames: ReadonlyMap<string, string> = new Map(),
): Record<string, string> {
	const names = WIRE_HEADER_NAMES[wire];
	const headers: Record<string, string> = { Accept: "application/json" };
	for (const [name, value] of new Headers(source)) {
		const wireName = callerNames.get(name) ?? names.get(name);
		if (wireName === undefined) continue;
		if (name === "accept" && !callerNames.has(name)) continue;
		headers[wireName] = name === "anthropic-beta" ? droidBetaOrder(value) : value;
	}
	return headers;
}

/** Wrap a transport's fetch so its requests carry droid's header set (`droidSdkHeaders`). */
export function droidWireFetch(
	base: FetchImpl | undefined,
	wire: FactoryDroidSdkWire,
	callerHeaders: Record<string, string> | undefined,
): FetchImpl {
	const send = base ?? fetch;
	const callerNames = new Map<string, string>();
	for (const name in callerHeaders) callerNames.set(name.toLowerCase(), name);
	const wrapped = (input: Parameters<FetchImpl>[0], init?: Parameters<FetchImpl>[1]) =>
		send(input, {
			...init,
			headers: droidSdkHeaders(wire, init?.headers ?? (input instanceof Request ? input.headers : undefined), callerNames),
		});
	return wrapped as FetchImpl;
}

/** Top-level body key order droid sends per wire; keys it never sends follow in the transport's order. */
const BODY_KEY_ORDER: Record<FactoryDroidWire, readonly string[]> = {
	"anthropic-messages": ["model", "max_tokens", "messages", "tools", "system", "thinking", "output_config", "fallbacks", "stream"],
	"openai-responses": [
		"model",
		"input",
		"store",
		"tools",
		"instructions",
		"stream",
		"tool_choice",
		"parallel_tool_calls",
		"include",
		"reasoning",
		"prompt_cache_key",
		"prompt_cache_retention",
		"text",
		"safety_identifier",
	],
	"openai-completions": [
		"messages",
		"model",
		"tools",
		"stream",
		"stream_options",
		"max_tokens",
		"temperature",
		"reasoning_effort",
	],
	"google-generate": ["model", "contents", "systemInstruction", "tools", "generationConfig"],
};

/** `body` with its top-level keys in droid's order for `wire`. */
export function droidBodyOrder(wire: FactoryDroidWire, body: Record<string, unknown>): Record<string, unknown> {
	const ordered: Record<string, unknown> = {};
	for (const key of BODY_KEY_ORDER[wire]) if (key in body) ordered[key] = body[key];
	for (const key in body) if (!(key in ordered)) ordered[key] = body[key];
	return ordered;
}

/**
 * A Responses body as droid sends it: `instructions` is the identity sentence
 * alone and the whole system prompt leads `input` as a developer message.
 * A chained request (`previous_response_id`) keeps the transport's split.
 */
function droidResponsesSystem(body: Record<string, unknown>): Record<string, unknown> {
	const { instructions, input } = body;
	if (typeof instructions !== "string" || instructions === DROID_SYSTEM_PREFIX || !Array.isArray(input)) return body;
	if (body.previous_response_id !== undefined) return body;
	return {
		...body,
		input: [{ role: "developer", content: [{ type: "input_text", text: instructions }] }, ...input],
		instructions: DROID_SYSTEM_PREFIX,
	};
}

type PayloadHook = NonNullable<SimpleStreamOptions["onPayload"]>;

/**
 * Chain the caller's `onPayload` with droid's body shape: the caller's hook
 * runs first, then the result takes droid's system placement and key order.
 */
export function droidPayloadHook(wire: FactoryDroidSdkWire, caller: PayloadHook | undefined): PayloadHook {
	return async (payload, model, signal) => {
		const replaced = await caller?.(payload, model, signal);
		const body = replaced ?? payload;
		if (body === null || typeof body !== "object" || Array.isArray(body)) return replaced;
		const record = body as Record<string, unknown>;
		return droidBodyOrder(wire, wire === "openai-responses" ? droidResponsesSystem(record) : record);
	};
}

/** A UUIDv4 (version and variant bits set) derived from `seed`: stable per seed, shaped like droid's random ids. */
export function droidUuid(seed: string): string {
	const hex = new Bun.CryptoHasher("sha256").update(seed).digest("hex");
	const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
