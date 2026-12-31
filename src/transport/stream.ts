/**
 * Factory Droid subscription transport over Factory's LLM proxy. The proxy
 * multiplexes four wire protocols by model family:
 *
 * | family | path | models |
 * |---|---|---|
 * | `openai-completions` | `/api/llm/o/v1/chat/completions` | Kimi, GLM, DeepSeek, Qwen, Inkling, MiniMax, Mistral, Nemotron |
 * | `openai-responses` | `/api/llm/o/v1/responses` | GPT, Grok, Muse Spark |
 * | `anthropic-messages` | `/api/llm/a/v1/messages` | Claude |
 * | `google-generate` | `/api/llm/g/v1/generate` | Gemini (native generateContent SSE) |
 *
 * Cross-cutting contract on every path:
 *
 * - Auth: `Authorization: Bearer <WorkOS access token>` from `/login
 *   factory-droid`. Factory API keys are control-plane only and get 403 here.
 * - Identity headers: `factory-cli/<version>` user agent (no platform
 *   tokens), `x-client-version`, `x-factory-client: cli`,
 *   `x-factory-request-surface: cli_tui`, `x-factory-org-id`, a per-turn
 *   `x-factory-turn-id` with its `x-factory-turn-trigger`, and v4
 *   `x-session-id` / `x-assistant-message-id` used for usage attribution; the
 *   session id is derived per omp session and account. The SDK wires send
 *   droid's exact header set (`droid-wire.ts`): no SDK telemetry
 *   (`X-Stainless-*`), `x-api-key` or Claude Code app headers.
 * - System identity: one Droid identity sentence precedes the caller's system
 *   prompt. The caller's prompt is unchanged except for omp's own identity
 *   sentence, which the proxy's usage policy check rejects.
 * - Tool names: the usage policy rejects some caller tool names, so every wire
 *   declares Droid's names (`tool-names.ts`) and returns calls under the
 *   caller's. With `OMP_FACTORY_TOOL_NAMES=droid-mcp`, tools without a Droid
 *   equivalent go out as tools of a local `workspace` MCP server
 *   (`workspace-mcp.ts`), whose calls are forwarded to omp before they are emitted.
 * - `x-api-provider` selects the upstream router from the account's rotation
 *   for the model (first entry); each upstream has its own request dialect
 *   (`registry.json`).
 */
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { AnthropicOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import { shouldStripThinkingHistory } from "../compat/anthropic";
import { createProviderErrorMessage } from "@oh-my-pi/pi-ai/providers/error-message";
import {
	streamAnthropic,
	streamOpenAICompletions,
	streamOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/register-builtins";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	ModelSpec,
	SimpleStreamOptions,
	ToolCall,
	ToolChoice,
} from "@oh-my-pi/pi-ai/types";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { toolNamesByWire } from "@oh-my-pi/pi-ai/utils/tool-names";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Effort, StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import { requireSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord } from "@oh-my-pi/pi-utils";
import { PROVIDER_BASE_URL } from "../constants";
import { type FactoryDroidKey, parseFactoryDroidKey, requireFactoryOrganization } from "../credentials";
import { type AccountRoster, accountRoster } from "../discovery";
import { hostRoot } from "../host-root";
import {
	type FactoryDroidRegistryModel,
	type FactoryDroidRoute,
	factoryDroidRegionalLimits,
	type RequestPolicy,
	registryModel,
	resolveFactoryDroidRotation,
} from "../registry/registry";
import { observeFactoryRequest } from "../session-requests";
import {
	FACTORY_DROID_CLIENT_VERSION,
	FACTORY_DROID_REQUEST_SURFACE,
	FACTORY_DROID_USER_AGENT,
	type FactoryDroidWire,
	factoryDroidWireBaseUrl,
	jwtClaims,
	resolveFactoryDroidInferenceRegion,
} from "../wire";
import { droidMessagesBody, droidPayloadHook, droidUuid, droidWireFetch } from "./droid-wire";
import { streamFactoryDroidGemini } from "./gemini";
import { DROID_SYSTEM_PREFIX, withoutOmpIdentity } from "./identity";
import {
	encodeFactoryDroidCompletionsToolName,
	factoryDroidToolNameCodec,
	hasDroidEquivalent,
	PATCH_TOOL_NAME,
	usesWorkspaceTools,
} from "./tool-names";
import { type WorkspaceTools, workspaceTools } from "./workspace-mcp";

/**
 * The CLI's chat-completions request builder pins `temperature: 1` on every
 * body before per-model shaping runs, so the field is unconditional on this
 * wire; only an explicit caller temperature displaces it.
 */
const FACTORY_DROID_COMPLETIONS_TEMPERATURE = 1;

/** Anthropic beta that carries `output_config.effort`. */
const EFFORT_BETA = "effort-2025-11-24";
const THINKING_DISPLAY_UPDATES_BETA = "thinking-display-updates-2026-08-18";
const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01";

type FetchImpl = NonNullable<SimpleStreamOptions["fetch"]>;

/** Options the transport reads; older hosts may still pass `disableServerSideFallback`. */
export type FactoryDroidOptions = SimpleStreamOptions & {
	/** Omit refusal fallbacks and reject responses served by another model before forwarding their content. */
	disableServerSideFallback?: boolean;
	/**
	 * A one-shot request beside a session's chat, such as its title: sent under these ids and call
	 * type, in a single HTTP attempt. Leave `sessionId` out, so it is not observed as a chat turn.
	 */
	sideRequest?: { callType: string; sessionUuid: string; turnId: string };
};

function requireUpstream(upstream: string | undefined): string {
	if (!upstream) throw new AIError.ConfigurationError("Factory Droid model is unavailable in this account region.");
	return upstream;
}

/** A request attempt bound to the account serving it. */
interface AccountScope {
	/** The model with native limits narrowed to the account's inference region. */
	model: Model<Api>;
	upstream: string;
	orgId: string | undefined;
	baseUrl: string;
	/** Live routing chose the upstream order. */
	configured: boolean;
}

/** Whether `baseUrl` is the provider's own, unset, or one of Factory's hosts, which follow the account's residency. */
function isFactoryEndpoint(baseUrl: string | undefined, wire: FactoryDroidWire): boolean {
	if (!baseUrl) return true;
	const trimmed = baseUrl.replace(/\/+$/, "");
	return (
		trimmed === PROVIDER_BASE_URL ||
		trimmed === "https://api.factory.ai" ||
		trimmed === "https://api.eu.factory.ai" ||
		trimmed === factoryDroidWireBaseUrl(wire, "global") ||
		// Rows cached before inference moved off the API host.
		trimmed === factoryDroidWireBaseUrl(wire, "eu").replace("https://api.eu.", "https://api.") ||
		trimmed === factoryDroidWireBaseUrl(wire, "eu")
	);
}

/**
 * Bind one attempt to the credential that serves it: host, organization,
 * eligible upstream and native limits all follow that account. The account's
 * live roster orders the upstreams; without one the registry order for the
 * account's inference region applies.
 */
function scopeToAccount(
	model: Model<Api>,
	registry: FactoryDroidRegistryModel | undefined,
	wire: FactoryDroidWire,
	key: FactoryDroidKey,
	roster: AccountRoster | null,
): AccountScope {
	const { orgId } = key;
	// Custom gateways keep their URL; Factory's own hosts follow residency.
	const baseUrl = isFactoryEndpoint(model.baseUrl, wire) ? factoryDroidWireBaseUrl(wire, key.region) : model.baseUrl;
	if (!registry) {
		return { model, upstream: "fireworks", orgId, baseUrl, configured: false };
	}
	const inferenceRegion = resolveFactoryDroidInferenceRegion(key);
	const eligible = resolveFactoryDroidRotation(registry.policy, inferenceRegion);
	const live = roster?.orgId === orgId ? roster?.routes.get(registry.id) : undefined;
	const upstream = requireUpstream((live?.rotation ?? eligible).find(provider => eligible.includes(provider)));
	const limits = factoryDroidRegionalLimits(registry.policy, inferenceRegion);
	// The window this extension listed for the selected row. omp's catalog
	// rules may widen a listed window (omp 19.8.4 lists gpt-5.4 at 1M while
	// Factory serves 922k); only a row listed for a wider region is a mismatch.
	const listedWindow =
		model.contextWindow != null && registry.policy.limits.contextWindow != null
			? Math.min(model.contextWindow, registry.policy.limits.contextWindow)
			: model.contextWindow;
	if (listedWindow != null && limits.contextWindow != null && limits.contextWindow < listedWindow) {
		// No authoritative count exists for this exact request: prior-turn usage
		// cannot prove the appended history fits, and tokenization belongs to the
		// caller's context-management layer.
		throw new AIError.ConfigurationError(
			`Factory Droid ${model.id} now has a ${limits.contextWindow}-token context window in ${inferenceRegion}, ` +
				`smaller than the selected model's ${listedWindow}. Rediscover and select the regional model ` +
				"so context management can check or compact the history before retrying.",
		);
	}
	const contextWindow = model.contextWindow ?? limits.contextWindow;
	const maxTokens =
		limits.maxTokens == null ? model.maxTokens : Math.min(model.maxTokens ?? limits.maxTokens, limits.maxTokens);
	const scoped =
		contextWindow === model.contextWindow && maxTokens === model.maxTokens
			? model
			: { ...model, contextWindow, maxTokens };
	return { model: scoped, upstream, orgId, baseUrl, configured: live?.configured === true };
}

type SharedWire = Exclude<FactoryDroidWire, "google-generate">;

/** Request dialect plus the shared-transport model for one route. */
interface ResolvedRoute {
	policy: RequestPolicy;
	/** Route compat the extension applies itself (effort beta, synthetic reasoning value). */
	compat: FactoryDroidRoute["compat"];
	/** Model rebuilt for the shared transport's API; absent on the native Gemini client. */
	inner?: Model<SharedWire>;
	/** Server-side refusal fallback targets the route names. */
	fallbacks: readonly string[];
	toolCallNameMaxLength?: number;
}

/**
 * Routes memoized on the caller's model, so steady-state requests rebuild
 * nothing. Keys are bounded by the model's upstream x host x region limits.
 */
const ROUTES = new WeakMap<Model<Api>, Map<string, ResolvedRoute>>();

function resolveRoute(
	source: Model<Api>,
	registry: FactoryDroidRegistryModel | undefined,
	scope: AccountScope,
	wire: FactoryDroidWire,
): ResolvedRoute {
	const { model, upstream, baseUrl } = scope;
	const key = `${wire}\n${upstream}\n${baseUrl}\n${model.contextWindow}\n${model.maxTokens}`;
	let routes = ROUTES.get(source);
	if (!routes) {
		routes = new Map();
		ROUTES.set(source, routes);
	}
	let route = routes.get(key);
	if (route) return route;
	const registered = registry?.routes[upstream];
	route = {
		policy: registered?.request ?? {},
		compat: registered?.compat,
		fallbacks: registered?.fallbacks ?? [],
		toolCallNameMaxLength: registered?.toolCallNameMaxLength,
	};
	if (wire !== "google-generate") {
		const built = buildModel({
			...model,
			api: wire,
			baseUrl,
			// The outer model's headers carry nothing the proxy reads; identity headers are per request.
			headers: undefined,
		} as ModelSpec<SharedWire>);
		// The route's own compat, thinking ladder and cache lifetimes win over
		// whatever the host resolves for this provider and api.
		route.inner = {
			...built,
			...(registered?.compat && {
				// Only the registry's fast tiers send fast mode and its beta.
				compat: { ...built.compat, fastMode: undefined, ...registered.compat } as typeof built.compat,
			}),
			...(registered?.thinking && { thinking: registered.thinking }),
			// droid sends GPT models no output cap.
			...(model.id.startsWith("gpt-") && { omitMaxOutputTokens: true }),
			// droid's freeform ApplyPatch is only known from OpenAI's own upstream; the others get a JSON function.
			...(wire === "openai-responses" && upstream === "openai" && { applyPatchToolType: "freeform" as const }),
			...(registered?.promptCache && { promptCache: { ...registered.promptCache } as typeof built.promptCache }),
		};
	}
	routes.set(key, route);
	return route;
}

/** The attempt's effort: undefined when reasoning is off. */
function selectEffort(
	model: Model<Api>,
	registry: FactoryDroidRegistryModel | undefined,
	options: FactoryDroidOptions | undefined,
): { effort: StandardEffort | undefined; disabled: boolean } {
	// Untyped callers may still pass the native `off`/`none` rungs.
	const requested: string | undefined = options?.reasoning;
	if (
		options?.disableReasoning ||
		options?.forceReasoningOff ||
		requested === "off" ||
		requested === "none" ||
		(requested === undefined && registry?.policy.defaultReasoningOff)
	) {
		return { effort: undefined, disabled: true };
	}
	const selected = options?.reasoning
		? model.thinking
			? requireSupportedEffort(model, options.reasoning)
			: options.reasoning
		: model.thinking?.defaultLevel;
	return { effort: hostRoot.standardEffort(selected as Effort | undefined), disabled: false };
}

/**
 * droid sends random UUIDv4 session ids; the omp session id is a UUIDv7-style
 * timestamp id. It maps through a deterministic v4 seeded by the session and
 * the account serving it (WorkOS user and Factory organization): stable
 * across one account's turns, so its prompt cache keeps hitting, and distinct
 * when the host rotates to another stored account, so two accounts never share
 * a session id, prompt cache key or safety identifier.
 */
export function factoryDroidSessionUuid(sessionId: string, key: FactoryDroidKey, orgId: string | undefined): string {
	const sub = jwtClaims(key.token)?.sub;
	const account = typeof sub === "string" && sub ? sub : key.token;
	return droidUuid(`${sessionId}\n${account}\n${orgId ?? ""}`);
}

/**
 * droid's `x-factory-turn-id`: one v4 id per user turn, shared by every
 * request the turn makes (tool-call follow-ups included). A turn starts at
 * the latest user message, so the id is seeded by the session and that
 * message's position.
 */
export function factoryDroidTurnId(sessionUuid: string, messages: Context["messages"]): string {
	let turn = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].role === "user") {
			turn = index;
			break;
		}
	}
	const turnId = droidUuid(`${sessionUuid}\nturn\n${turn}`);
	CURRENT_TURNS.delete(sessionUuid);
	CURRENT_TURNS.set(sessionUuid, turnId);
	if (CURRENT_TURNS.size > MAX_TRACKED_SESSIONS) CURRENT_TURNS.delete(CURRENT_TURNS.keys().next().value as string);
	return turnId;
}

/**
 * The latest turn id per session uuid, most recent last. droid's image tool
 * calls run inside a chat turn and carry that turn's id.
 */
const CURRENT_TURNS = new Map<string, string>();
const MAX_TRACKED_SESSIONS = 64;

/** `x-factory-turn-trigger` of a turn the user started in the interactive UI (`droid exec` sends `exec`). */
const FACTORY_DROID_TURN_TRIGGER = "user_app";

/**
 * Identity headers every wire sends, spelled as droid's Gemini client sends
 * them; the SDK wires re-spell them through `droidWireFetch`:
 * - every inference call declares how its upstream was chosen
 *   (`x-provider-routing-source`): `session_lock` once the session has been
 *   served a turn, otherwise `configured_order` when live routing chose the
 *   rotation and `registry_default` when it did not.
 * - OpenAI-family routes add the `OpenAI-Platform` org hint where the route
 *   names one.
 * - side requests name their kind (`x-message-call-type`, e.g. `tool-call`).
 */
export function buildIdentityHeaders(input: {
	upstream: string;
	routingSource: "session_lock" | "configured_order" | "registry_default";
	sessionUuid: string;
	requestId: string;
	turnId: string;
	orgId?: string;
	openaiPlatformHeader?: string;
	callType?: string;
}): Record<string, string> {
	return {
		"User-Agent": FACTORY_DROID_USER_AGENT,
		"X-Client-Version": FACTORY_DROID_CLIENT_VERSION,
		"X-Factory-Client": "cli",
		...(input.orgId ? { "X-Factory-Org-Id": input.orgId } : {}),
		"X-Factory-Request-Surface": FACTORY_DROID_REQUEST_SURFACE,
		...(input.openaiPlatformHeader ? { "OpenAI-Platform": input.openaiPlatformHeader } : {}),
		"x-api-provider": input.upstream,
		"x-assistant-message-id": input.requestId,
		"x-factory-turn-id": input.turnId,
		"x-factory-turn-trigger": FACTORY_DROID_TURN_TRIGGER,
		...(input.callType ? { "x-message-call-type": input.callType } : {}),
		"x-provider-routing-source": input.routingSource,
		"x-session-id": input.sessionUuid,
	};
}

function effortField(effort: string | undefined): Record<string, unknown> {
	return effort ? { reasoning_effort: effort } : {};
}

/**
 * Encode the selected route's reasoning dialect. Custom ids without a
 * resolved dialect use the generic effort field.
 */
function buildCompletionsReasoningBody(
	policy: RequestPolicy,
	effort: StandardEffort | undefined,
	disabled: boolean,
): Record<string, unknown> {
	const history =
		effort !== undefined && policy.completionsReasoningHistory && policy.completionsReasoningHistory !== "omit"
			? { reasoning_history: policy.completionsReasoningHistory }
			: {};
	switch (policy.completionsReasoningMode ?? "effort") {
		case "none":
			return {};
		case "effort":
			return {
				...effortField(disabled ? "none" : effort),
				...history,
				...(policy.completionsAllowMissingThinking ? { allow_missing_thinking: true } : {}),
			};
		case "forced-on":
			// The route cannot turn thinking off; off maps to its lowest rung.
			return { ...effortField(disabled ? "low" : effort), ...history };
		case "opt-in":
			// Toggle-only dialect: the template flag is the sole control.
			return { chat_template_args: { enable_thinking: effort !== undefined }, ...history };
	}
}

const REGION_UNAVAILABLE_PATTERN = /not available in this region/i;

/** Explain region rejections without persisting an exclusion from the catalog. */
function asRegionUnavailableError(model: Model<Api>, errorMessage: string | undefined): string | undefined {
	if (errorMessage == null || !REGION_UNAVAILABLE_PATTERN.test(errorMessage)) return undefined;
	return `${model.id} is not served from your network's region. Choose another model.`;
}

/**
 * Wrap the request fetch to apply one change to the final request body.
 * Bodies that are not JSON text pass through untouched.
 */
function rewritingFetch(base: FetchImpl | undefined, rewrite: (body: Record<string, unknown>) => boolean): FetchImpl {
	const send = base ?? fetch;
	const wrapped = async (input: Parameters<FetchImpl>[0], init?: Parameters<FetchImpl>[1]) => {
		if (typeof init?.body !== "string") return send(input, init);
		let body: unknown;
		try {
			body = JSON.parse(init.body);
		} catch {
			return send(input, init);
		}
		if (body === null || typeof body !== "object" || Array.isArray(body)) return send(input, init);
		return send(input, rewrite(body as Record<string, unknown>) ? { ...init, body: JSON.stringify(body) } : init);
	};
	return wrapped as FetchImpl;
}

/** Whether a Messages body carries `output_config.effort`. */
function carriesEffort(body: unknown): boolean {
	const outputConfig = isRecord(body) ? body.output_config : undefined;
	return isRecord(outputConfig) && outputConfig.effort != null;
}

/**
 * Keep the thinking betas the shared transport derives from the final body to
 * the ones in `planned`. The effort beta rides exactly when `sendsEffortBeta`
 * says so; the transport's own heuristic would otherwise add it where the
 * proxy does not expect it.
 */
function plannedBetaFetch(base: FetchImpl, planned: readonly string[], sendsEffortBeta: () => boolean): FetchImpl {
	const unplanned = [EFFORT_BETA, THINKING_DISPLAY_UPDATES_BETA, THINKING_BINDING_CONTROLS_BETA].filter(
		beta => !planned.includes(beta),
	);
	const wrapped = (input: Parameters<FetchImpl>[0], init?: Parameters<FetchImpl>[1]) => {
		const headers = new Headers(init?.headers);
		const betas = (headers.get("anthropic-beta") ?? "")
			.split(",")
			.map(beta => beta.trim())
			.filter(beta => beta && !unplanned.includes(beta));
		if (sendsEffortBeta()) betas.push(EFFORT_BETA);
		if (betas.length > 0) headers.set("anthropic-beta", betas.join(","));
		else headers.delete("anthropic-beta");
		return base(input, { ...init, headers });
	};
	return wrapped as FetchImpl;
}

/**
 * Tool-call turns that carried no reasoning send the route's placeholder in
 * the reasoning field instead of an empty string: the proxy's DeepSeek family
 * validates the exact value and requires a single space.
 */
function syntheticReasoningFetch(base: FetchImpl | undefined, field: string, fallback: string): FetchImpl {
	return rewritingFetch(base, body => {
		if (!Array.isArray(body.messages)) return false;
		let changed = false;
		for (const message of body.messages) {
			if (message === null || typeof message !== "object" || message.role !== "assistant") continue;
			if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0 || message[field] !== "") continue;
			message[field] = fallback;
			changed = true;
		}
		return changed;
	});
}

/** Caller options every wire forwards unchanged, plus the resolved bearer and identity headers. */
interface ForwardedOptions extends Record<string, unknown> {
	apiKey: string;
	headers: Record<string, string>;
	signal?: AbortSignal;
	fetch?: FetchImpl;
	maxTokens?: number;
	onSseEvent?: SimpleStreamOptions["onSseEvent"];
}

/**
 * Caller options passed through to the shared transports. Names a host does
 * not know are simply absent, so newer hosts' options keep flowing.
 */
const FORWARDED_OPTION_NAMES = [
	"signal",
	"fetch",
	"credentialId",
	"cacheRetention",
	"providerSessionState",
	"inferenceSession",
	"onPayload",
	"onResponse",
	"onSseEvent",
	"onProviderRetry",
	"onProviderLatch",
	"providerRetryWait",
	"acceptEmptyResponse",
	"maxRetryDelayMs",
	"streamIdleTimeoutMs",
	"streamFirstEventTimeoutMs",
	"waitForTerminalDrain",
	"textToolCalls",
	"textCallLacksIntent",
	"stallSignal",
	"onDiscardedAttempt",
] as const;

/**
 * Limit a request to one HTTP attempt. The shared transports retry failed statuses, dropped
 * connections, malformed streams and empty replies by themselves; here each of those ends the request.
 */
function sendOnce(forwarded: ForwardedOptions): void {
	const send = forwarded.fetch ?? fetch;
	const ended = new AbortController();
	let sent = false;
	const once = async (input: Parameters<FetchImpl>[0], init?: Parameters<FetchImpl>[1]) => {
		if (sent) ended.abort();
		ended.signal.throwIfAborted();
		sent = true;
		try {
			const response = await send(input, { ...init, redirect: "error" });
			if (!response.ok) ended.abort();
			return response;
		} catch (error) {
			ended.abort();
			throw error;
		}
	};
	forwarded.fetch = once as FetchImpl;
	forwarded.signal = forwarded.signal ? AbortSignal.any([forwarded.signal, ended.signal]) : ended.signal;
	// Reported before the transport's backoff, which the abort cuts short.
	forwarded.onProviderRetry = () => ended.abort();
}

/** One resolved request attempt, shared by every wire encoder. */
interface Attempt {
	model: Model<Api>;
	route: ResolvedRoute;
	/** Registry base model whose wire identity may serve this fast tier. */
	baseVariant?: string;
	baseUrl: string;
	/** Account roster the request was routed by; narrows refusal fallbacks. */
	roster: AccountRoster | null;
	effort: StandardEffort | undefined;
	disabled: boolean;
	sessionUuid: string;
	context: Context;
	options: FactoryDroidOptions | undefined;
	forwarded: ForwardedOptions;
	/** Disallowed served model or handoff observed before forwarding its content. */
	modelSwitchReason?: string;
}

function streamGoogleWire(a: Attempt): AssistantMessageEventStream {
	return streamFactoryDroidGemini(a.model, a.context, {
		...a.forwarded,
		baseUrl: a.baseUrl,
		sessionId: a.options?.sessionId,
		thinkingDialect: a.route.policy.googleThinking,
		requestPolicy: a.route.policy,
		temperature: a.options?.temperature,
		topP: a.options?.topP,
		topK: a.options?.topK,
		reasoning: a.effort,
		disableReasoning: a.disabled,
		stopSequences: a.options?.stopSequences,
	});
}

/**
 * Live Factory responses report Anthropic ids with dots replaced by hyphens
 * and fast tiers as their registry base variant. Accept those wire identities
 * case-insensitively, but no other model or tier.
 */
export function servedByAnotherModel(requestedId: string, servedId: string, baseVariant?: string): string | undefined {
	const requested = requestedId.toLowerCase();
	const served = servedId.toLowerCase();
	if (served === requested || served === requested.replaceAll(".", "-")) return undefined;
	const base = baseVariant?.toLowerCase();
	if (base !== undefined && (served === base || served === base.replaceAll(".", "-"))) return undefined;
	return `it was served by ${servedId}`;
}

function streamMessagesWire(a: Attempt, inner: Model<"anthropic-messages">): AssistantMessageEventStream {
	const { policy } = a.route;
	const { effort, options } = a;
	const style = policy.anthropicThinking;
	const adaptive = style === "adaptive" || style === "adaptive-summarized";
	// Adaptive thinking keeps the full ladder; native budget-effort maps effort
	// through {low,medium,high} only; budget-interleaved sends no output effort.
	const outputEffort =
		effort === undefined || !(adaptive || style === "budget-effort")
			? undefined
			: !adaptive && (effort === "xhigh" || effort === "max")
				? "high"
				: effort;
	// Native offers a refusal fallback only when the account can run that model.
	const fallbackModels = a.roster ? a.route.fallbacks.filter(id => a.roster?.routes.has(id)) : a.route.fallbacks;
	const refusalFallbacks =
		options?.disableServerSideFallback || fallbackModels.length === 0
			? undefined
			: fallbackModels.map(model => ({ model }));
	// Check raw frames before the shared transport can emit content events.
	// Diagnostic observers cannot throw through that transport, so abort the
	// attempt and let the outer stream surface the model-switch error instead.
	const fallbackAbort = options?.disableServerSideFallback ? new AbortController() : undefined;
	const observeServedModel = fallbackAbort
		? (((event, servedFor) => {
				try {
					const parsed = JSON.parse(event.data) as {
						type?: string;
						message?: { model?: unknown };
						content_block?: { type?: string };
					};
					const type = parsed.type ?? event.event;
					if (type === "message_start") {
						const served = parsed.message?.model;
						if (typeof served === "string" && served.trim()) {
							a.modelSwitchReason ??= servedByAnotherModel(
								a.model.requestModelId ?? a.model.id,
								served.trim(),
								a.baseVariant,
							);
						}
					} else if (type === "content_block_start" && parsed.content_block?.type === "fallback") {
						a.modelSwitchReason ??= "it carries a fallback handoff block";
					}
				} catch {
					// An unparseable frame tells us nothing about the served model.
				}
				if (a.modelSwitchReason !== undefined) fallbackAbort.abort();
				options?.onSseEvent?.(event, servedFor);
			}) satisfies NonNullable<AnthropicOptions["onSseEvent"]>)
		: undefined;
	const effortBeta = a.route.compat?.effortBeta;
	const wireFetch = droidWireFetch(a.forwarded.fetch, "anthropic-messages");
	// Betas follow the model and route as in droid, not what a setting or a
	// payload hook does to the body.
	let sendsEffort = false;
	const callerPayloadHook = options?.onPayload;
	const thinkingBetas =
		a.disabled && inner.compat.disabledThinking !== "adaptive"
			? []
			: [
					...(inner.compat.supportsThinkingDisplayUpdates ? [THINKING_DISPLAY_UPDATES_BETA] : []),
					...(inner.compat.supportsThinkingBindingControls && inner.thinking?.prefixBinding
						? [THINKING_BINDING_CONTROLS_BETA]
						: []),
				];
	return streamAnthropic(inner, a.context, {
		...a.forwarded,
		fetch: plannedBetaFetch(wireFetch, thinkingBetas, () => effortBeta === true && sendsEffort),
		onPayload: droidPayloadHook("anthropic-messages", async (payload, model, signal) => {
			sendsEffort = carriesEffort(payload);
			// Read before the hook runs: a hook may change the payload in place.
			const planned = {
				thinking: isRecord(payload) && isRecord(payload.thinking) ? { ...payload.thinking } : undefined,
				effort: sendsEffort,
				fallbacks: refusalFallbacks !== undefined,
				fastMode: inner.compat.fastMode === true,
			};
			const body = (await callerPayloadHook?.(payload, model, signal)) ?? payload;
			return isRecord(body) ? droidMessagesBody(body, planned) : body;
		}),
		signal: fallbackAbort
			? a.forwarded.signal
				? AbortSignal.any([a.forwarded.signal, fallbackAbort.signal])
				: fallbackAbort.signal
			: a.forwarded.signal,
		...(observeServedModel ? { onSseEvent: observeServedModel } : {}),
		// The non-OAuth client keeps Factory's system channel intact and sends
		// its WorkOS bearer token in Authorization.
		isOAuth: false,
		anthropicPrefixMismatchBehavior: options?.anthropicPrefixMismatchBehavior,
		omitDemotedReasoning: options?.omitDemotedReasoning,
		anthropicCompaction: options?.anthropicCompaction,
		// droid sends no `metadata`, no user profile header and no task budget
		// (whose beta it never sends).
		anthropicSlowMode: options?.anthropicSlowMode,
		thinkingEnabled: !a.disabled,
		effort: outputEffort as AnthropicOptions["effort"],
		// Token budgets come from the route's ladder; adaptive thinking has none.
		thinkingBudgetTokens: adaptive || effort === undefined ? undefined : inner.thinking?.effortBudgets?.[effort],
		// droid asks for progress updates on the models that offer them and
		// summaries elsewhere (the shared transport's default). It never hides
		// them, so `hideThinkingSummary` is not read.
		thinkingDisplay: inner.compat.supportsThinkingDisplayUpdates ? "updates" : undefined,
		// Native sends the interleaved beta only while a thinking config is on
		// the wire, and strips it once the history stops being thinking-led.
		interleavedThinking:
			style === "budget-interleaved" && effort !== undefined && !shouldStripThinkingHistory(a.context.messages),
		// Native refusal fallbacks send the chain and both fallback betas even
		// without a credit token.
		...(refusalFallbacks ? { fallbacks: refusalFallbacks } : {}),
		betas: [
			...(policy.anthropicToolStreamingBeta && a.context.tools?.length
				? ["fine-grained-tool-streaming-2025-05-14"]
				: []),
			// Sent even when `disableServerSideFallback` leaves the chain out: only the chain names a model to switch to.
			...(fallbackModels.length > 0 ? ["server-side-fallback-2026-06-01", "fallback-credit-2026-06-01"] : []),
			...thinkingBetas,
		],
		temperature: options?.temperature,
		stopSequences: options?.stopSequences,
		serviceTier: options?.serviceTier,
		toolChoice: hostRoot.mapAnthropicToolChoice(options?.toolChoice),
	} as AnthropicOptions);
}

function streamResponsesWire(a: Attempt, inner: Model<"openai-responses">): AssistantMessageEventStream {
	const { policy } = a.route;
	const { effort, disabled, options, sessionUuid } = a;
	const verbosity = options?.textVerbosity ?? policy.responsesVerbosity;
	// Native declares every function tool non-strict; OpenAI treats an absent flag as strict.
	const tools = a.context.tools?.map(tool => ({ ...tool, strict: false }));
	return streamOpenAIResponses(inner, tools ? { ...a.context, tools } : a.context, {
		...a.forwarded,
		fetch: droidWireFetch(a.forwarded.fetch, "openai-responses"),
		onPayload: droidPayloadHook("openai-responses", a.options?.onPayload),
		sessionId: sessionUuid,
		reasoning: effort,
		// Hosts without reasoning-summary support get the shared resolver's
		// explicit null instead of the "auto" default.
		reasoningSummary: effort ? "auto" : undefined,
		// How disabled reasoning reaches the wire is the route's
		// `reasoning-disable-mode`; no reasoning means no encrypted content.
		disableReasoning: disabled,
		includeEncryptedReasoning: disabled ? false : undefined,
		serviceTier: options?.serviceTier,
		include: options?.include,
		statefulResponses: options?.statefulResponses,
		// Native sends no temperature here. Without a caller choice, the OpenAI
		// family defaults tool_choice to auto; the transport emits it only with tools.
		toolChoice: options?.toolChoice ?? (policy.responsesToolChoiceAuto ? "auto" : undefined),
		extraBody: {
			prompt_cache_key: sessionUuid,
			...(policy.responsesCacheRetention ? { prompt_cache_retention: "24h" } : {}),
			// Native always states parallel tool calls when tools ride the request.
			...(a.context.tools?.length ? { parallel_tool_calls: policy.responsesParallelToolCalls !== false } : {}),
			...(policy.responsesServiceTier ? { service_tier: policy.responsesServiceTier } : {}),
			...(verbosity ? { text: { verbosity } } : {}),
			// Native computes userId ?? sessionId and never passes userId.
			...(policy.responsesSafetyIdentifier ? { safety_identifier: sessionUuid } : {}),
		},
	});
}

/**
 * Rename every tool the request carries: declarations, replayed calls and their results.
 * Only omp's patch tool stays a custom tool: droid sends no other, so `edit` in another mode
 * is a JSON function, and so is a custom call of it that another provider recorded.
 */
export function encodeContextToolNames(context: Context, encode: (name: string) => string): Context {
	return {
		...context,
		tools: context.tools?.map(tool => ({
			...tool,
			name: encode(tool.name),
			...(tool.customWireName === PATCH_TOOL_NAME
				? { customWireName: encode(tool.customWireName) }
				: tool.customFormat && { customFormat: undefined, customWireName: undefined }),
		})),
		messages: context.messages.map(message => {
			if (message.role === "toolResult") return { ...message, toolName: encode(message.toolName) };
			if (message.role !== "assistant") return message;
			return {
				...message,
				content: message.content.map(block =>
					block.type === "toolCall"
						? {
								...block,
								name: encode(block.name),
								...(block.customWireName !== undefined && {
									customWireName: block.customWireName === PATCH_TOOL_NAME ? encode(PATCH_TOOL_NAME) : undefined,
								}),
							}
						: block,
				),
			};
		}),
	};
}

/** A forced choice names the tool by its declared (encoded) name. */
function encodeToolChoice(choice: ToolChoice | undefined, encode: (name: string) => string): ToolChoice | undefined {
	if (typeof choice !== "object") return choice;
	if ("function" in choice) return { ...choice, function: { name: encode(choice.function.name) } };
	if ("name" in choice) return { ...choice, name: encode(choice.name) };
	return choice;
}

/**
 * Rename returned tool calls back to caller names, in place. Partial messages
 * are shared across events, so each block decodes once.
 */
export function toolCallNameDecoder(decode: (name: string) => string): (event: AssistantMessageEvent) => void {
	const decoded = new WeakMap<ToolCall, string>();
	const decodeCall = (block: ToolCall) => {
		if (decoded.get(block) === block.name) return;
		block.name = decode(block.name);
		if (block.customWireName !== undefined) block.customWireName = decode(block.customWireName);
		decoded.set(block, block.name);
	};
	const decodeMessage = (message: AssistantMessage) => {
		for (const block of message.content) if (block.type === "toolCall") decodeCall(block);
	};
	return event => {
		if ("partial" in event) decodeMessage(event.partial);
		if (event.type === "toolcall_end") decodeCall(event.toolCall);
		if (event.type === "done") decodeMessage(event.message);
		if (event.type === "error") decodeMessage(event.error);
	};
}

/**
 * Chat-completions tool names over the route's bound go out in the CLI's
 * capped form on declarations and replayed calls and results; shorter names go
 * out verbatim. Returned calls come back under the caller's tool name.
 */
function streamCompletionsWire(a: Attempt, inner: Model<"openai-completions">): AssistantMessageEventStream {
	const { options } = a;
	const maxLength = a.route.toolCallNameMaxLength ?? 64;
	const encode = (name: string) => encodeFactoryDroidCompletionsToolName(name, maxLength);
	const wireNames = toolNamesByWire(a.context.tools, encode);
	// The selected dialect owns every reasoning field, so the shared encoder gets none.
	const extraBody = buildCompletionsReasoningBody(a.route.policy, a.effort, a.disabled);
	const synthetic = a.route.compat?.syntheticReasoningContentFallback;
	const reasoningField = a.route.compat?.reasoningContentField;
	const source = streamOpenAICompletions(
		{ ...inner, compat: { ...inner.compat, extraBody } },
		encodeContextToolNames(a.context, encode),
		{
			...a.forwarded,
			fetch:
				synthetic === undefined
					? droidWireFetch(a.forwarded.fetch, "openai-completions")
					: syntheticReasoningFetch(
							droidWireFetch(a.forwarded.fetch, "openai-completions"),
							typeof reasoningField === "string" ? reasoningField : "reasoning_content",
							synthetic,
						),
			onPayload: droidPayloadHook("openai-completions", options?.onPayload),
			sessionId: a.sessionUuid,
			temperature: options?.temperature ?? FACTORY_DROID_COMPLETIONS_TEMPERATURE,
			topP: options?.topP,
			topK: options?.topK,
			minP: options?.minP,
			presencePenalty: options?.presencePenalty,
			repetitionPenalty: options?.repetitionPenalty,
			frequencyPenalty: options?.frequencyPenalty,
			stopSequences: options?.stopSequences,
			initiatorOverride: options?.initiatorOverride,
			promptCacheKey: options?.promptCacheKey,
			promptCache: options?.promptCache,
			serviceTier: options?.serviceTier,
			reasoning: undefined,
			disableReasoning: undefined,
			toolChoice: encodeToolChoice(options?.toolChoice, encode),
		},
	);
	const decodeEvent = toolCallNameDecoder(name => wireNames.get(name) ?? name);
	const stream = new AssistantMessageEventStream();
	// `streamOpenAICompletions` turns every failure into an `error` event and
	// ends; it never rejects, so this loop always reaches `end()`.
	(async () => {
		for await (const event of source) {
			decodeEvent(event);
			stream.push(event);
		}
		stream.end();
	})();
	return stream;
}

function streamWire(wire: FactoryDroidWire, a: Attempt): AssistantMessageEventStream {
	switch (wire) {
		case "google-generate":
			return streamGoogleWire(a);
		case "anthropic-messages":
			return streamMessagesWire(a, a.route.inner as Model<"anthropic-messages">);
		case "openai-responses":
			return streamResponsesWire(a, a.route.inner as Model<"openai-responses">);
		case "openai-completions":
			return streamCompletionsWire(a, a.route.inner as Model<"openai-completions">);
	}
}

/** Wires that carry Factory's `generate_image` models. */
export type FactoryDroidImageWire = Extract<FactoryDroidWire, "openai-responses" | "google-generate">;

/** Endpoint, identity headers and system identity for one Factory image request. */
export interface FactoryDroidImageRoute {
	/** `openai-responses` rides the Images API beside Responses; `google-generate` the native Gemini route. */
	wire: FactoryDroidImageWire;
	baseUrl: string;
	headers: Record<string, string>;
	/** Droid identity the proxy requires: the Images `instructions` field or the Gemini system instruction. */
	identity: string;
	/** The Gemini image model takes no sampling parameters. */
	omitSampling: boolean;
}

/**
 * Bind an image request to the same client identity chat sends: the CLI's
 * Images and Gemini image calls reuse its chat request headers for the
 * model's upstream, and the proxy runs the same Droid identity check.
 */
export async function factoryDroidImageRoute(
	model: Model<Api>,
	key: FactoryDroidKey,
	sessionId: string | undefined,
	fetchImpl?: FetchImpl,
	signal?: AbortSignal,
): Promise<FactoryDroidImageRoute> {
	const registry = registryModel(model.requestModelId ?? model.id);
	const wire = registry?.policy.wire;
	if (!registry?.policy.image || (wire !== "openai-responses" && wire !== "google-generate")) {
		throw new AIError.ValidationError(`Factory Droid ${model.id} is not an image generation model`);
	}
	const roster = await raceWithSignal(accountRoster(key, fetchImpl), signal);
	const scope = scopeToAccount(model, registry, wire, key, roster);
	const policy = registry.routes[scope.upstream]?.request ?? {};
	const requestId = crypto.randomUUID();
	const sessionUuid = sessionId ? factoryDroidSessionUuid(sessionId, key, scope.orgId) : requestId;
	return {
		wire,
		baseUrl: scope.baseUrl,
		// droid's GenerateImage tool call: a one-shot side request of the turn
		// that called it, under that turn's id.
		headers: buildIdentityHeaders({
			upstream: scope.upstream,
			routingSource: scope.configured ? "configured_order" : "registry_default",
			sessionUuid,
			requestId: `oneshot-assistant-${Date.now()}`,
			turnId: CURRENT_TURNS.get(sessionUuid) ?? requestId,
			orgId: scope.orgId,
			openaiPlatformHeader: policy.openaiPlatformHeader,
			callType: "tool-call",
		}),
		identity: DROID_SYSTEM_PREFIX,
		omitSampling: policy.googleOmitSampling === true,
	};
}

/** The provider's request adapter: `streamSimple` of the extension api, or the `stream` hook of a taken-over built-in. */
export function streamFactoryDroid(
	model: Model<Api>,
	context: Context,
	options?: FactoryDroidOptions,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	let workspace: WorkspaceTools | undefined;

	(async () => {
		try {
			// Sole credential path: the stored WorkOS session from `/login
			// factory-droid`, refreshed by omp and passed as apiKey with its
			// account scope. The no-auth sentinel means no stored credential.
			const rawKey = typeof options?.apiKey === "string" ? options.apiKey.trim() : "";
			if (!rawKey || rawKey === hostRoot.NO_AUTH_SENTINEL) {
				throw new AIError.ConfigurationError(
					"No Factory Droid credentials found. Run `/login factory-droid` (WorkOS device code).",
				);
			}
			const key = parseFactoryDroidKey(rawKey);
			const registry = registryModel(model.requestModelId ?? model.id);
			const wire = registry?.policy.wire ?? "openai-completions";
			// A custom gateway may take a key of its own.
			if (isFactoryEndpoint(model.baseUrl, wire)) requireFactoryOrganization(key);
			// The roster is shared by every request of the account: a cancelled one stops waiting without ending the fetch.
			const roster = await raceWithSignal(accountRoster(key, options?.fetch), options?.signal);
			const scope = scopeToAccount(model, registry, wire, key, roster);
			const side = options?.sideRequest;
			const requestId = side ? `oneshot-assistant-${Date.now()}` : crypto.randomUUID();
			const sessionUuid =
				side?.sessionUuid ??
				(options?.sessionId ? factoryDroidSessionUuid(options.sessionId, key, scope.orgId) : requestId);
			const systemPrompt = context.systemPrompt ?? [];
			const route = resolveRoute(model, registry, scope, wire);
			// Factory's usage policy rejects some caller tool names; every wire
			// sends the codec's names and returns calls under the caller's.
			// Under `droid-mcp` the codec runs over the workspace projection, and
			// deferred (inactive) tools join its names without being declared.
			const hybrid = usesWorkspaceTools()
				? await workspaceTools(context, options, "droid", hasDroidEquivalent)
				: undefined;
			workspace = hybrid;
			const requestContext = hybrid?.context ?? context;
			const toolNames = factoryDroidToolNameCodec(
				hybrid
					? { ...requestContext, tools: [...(requestContext.tools ?? []), ...(requestContext.inactiveTools ?? [])] }
					: requestContext,
			);
			const decodeToolNames = toolCallNameDecoder(
				hybrid ? name => hybrid.decode(toolNames.decode(name)) : toolNames.decode,
			);
			const encodeToolName = hybrid ? (name: string) => toolNames.encode(hybrid.encode(name)) : toolNames.encode;
			const forwarded: ForwardedOptions = { apiKey: key.token, headers: {} };
			const passed: Record<string, unknown> = forwarded;
			for (const name of FORWARDED_OPTION_NAMES) {
				const value = options?.[name as keyof FactoryDroidOptions];
				if (value !== undefined) passed[name] = value;
			}
			forwarded.maxTokens = options?.maxTokens ?? scope.model.maxTokens ?? undefined;
			if (side) sendOnce(forwarded);
			const turnId =
				side?.turnId ?? (options?.sessionId ? factoryDroidTurnId(sessionUuid, context.messages) : requestId);
			// `options.headers` is not read: droid's own headers are all that goes out.
			forwarded.headers = buildIdentityHeaders({
				upstream: scope.upstream,
				// The upstream locks for the session once a turn has been served.
				routingSource: context.messages.some(message => message.role === "assistant")
					? "session_lock"
					: scope.configured
						? "configured_order"
						: "registry_default",
				sessionUuid,
				requestId,
				turnId,
				orgId: scope.orgId,
				openaiPlatformHeader: route.policy.openaiPlatformHeader,
				callType: side?.callType,
			});
			// A custom gateway's key is not Factory's to see.
			if (options?.sessionId && isFactoryEndpoint(model.baseUrl, wire)) {
				observeFactoryRequest({
					sessionId: options.sessionId,
					key: { ...key, orgId: scope.orgId },
					sessionUuid,
					turnId,
					messages: context.messages,
					signal: options.signal,
					fetch: options.fetch ?? fetch,
				});
			}
			const encodedContext = encodeContextToolNames(
				{
					...requestContext,
					systemPrompt: [DROID_SYSTEM_PREFIX, ...systemPrompt.map(withoutOmpIdentity).filter(Boolean)],
				},
				toolNames.encode,
			);
			const attempt: Attempt = {
				model: scope.model,
				route,
				baseVariant: registry?.policy.entitlement.baseVariant,
				baseUrl: scope.baseUrl,
				roster,
				...selectEffort(scope.model, registry, options),
				sessionUuid,
				context: hybrid
					? {
							...encodedContext,
							inactiveTools: encodedContext.inactiveTools?.map(tool => ({ ...tool, name: toolNames.encode(tool.name) })),
						}
					: encodedContext,
				options: options && { ...options, toolChoice: encodeToolChoice(options.toolChoice, encodeToolName) },
				forwarded,
			};

			for await (const event of streamWire(wire, attempt)) {
				decodeToolNames(event);
				if (options?.disableServerSideFallback && wire === "anthropic-messages") {
					const switchReason =
						attempt.modelSwitchReason ??
						(event.type === "done"
							? ((event.message.model === model.id
									? undefined
									: servedByAnotherModel(
											model.requestModelId ?? model.id,
											event.message.model,
											attempt.baseVariant,
										)) ??
								(event.message.content.some(block => block.type === "fallback")
									? "it carries a fallback handoff block"
									: undefined))
							: undefined);
					if (switchReason !== undefined) {
						throw new Error(`Factory did not keep this per-call request on ${model.id}: ${switchReason}.`);
					}
				}
				if (event.type === "error") {
					await hybrid?.cancel();
					const regionMessage = asRegionUnavailableError(model, event.error.errorMessage);
					if (regionMessage != null) {
						stream.push({ ...event, error: { ...event.error, errorMessage: regionMessage } });
						continue;
					}
				}
				// A complete call reaches omp only once the workspace server forwarded it.
				if (hybrid && event.type === "toolcall_end") await hybrid.dispatch(event.toolCall);
				if (hybrid && event.type === "done") {
					for (const block of event.message.content) if (block.type === "toolCall") await hybrid.dispatch(block);
				}
				stream.push(event);
			}
		} catch (error) {
			await workspace?.cancel();
			const result = await AIError.finalize(error, {
				api: model.api,
				provider: model.provider,
				model: model.id,
				signal: options?.signal,
			});
			const message: AssistantMessage = {
				...createProviderErrorMessage(model, error),
				stopReason: result.stopReason,
				errorStatus: result.status,
				errorId: result.id,
				errorMessage: result.message,
			};
			const regionMessage = asRegionUnavailableError(model, message.errorMessage);
			if (regionMessage != null) message.errorMessage = regionMessage;
			stream.push({ type: "error", reason: result.stopReason, error: message });
			stream.end();
		}
	})();

	return stream;
}
