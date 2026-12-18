/**
 * Load-time check that the host still exports every internal this extension
 * calls. The extension reaches into omp internals (the shared Anthropic and
 * OpenAI transports, Gemini message conversion, the device-code poller); a
 * host where one moved or was renamed must get a clear log line and no
 * provider, not a half-working one. Namespace imports never fail on a missing
 * name, so each symbol is checked explicitly. Hosts older than
 * `MIN_OMP_VERSION` are refused by version.
 */
import * as aiError from "@oh-my-pi/pi-ai/error";
import * as deviceCode from "@oh-my-pi/pi-ai/oauth/device-code";
import * as anthropic from "@oh-my-pi/pi-ai/providers/anthropic";
import * as assistantStream from "@oh-my-pi/pi-ai/providers/assistant-stream";
import * as errorMessage from "@oh-my-pi/pi-ai/providers/error-message";
import * as googleShared from "@oh-my-pi/pi-ai/providers/google-shared";
import * as registerBuiltins from "@oh-my-pi/pi-ai/providers/register-builtins";
import * as transformMessages from "@oh-my-pi/pi-ai/providers/transform-messages";
import * as visionGuard from "@oh-my-pi/pi-ai/providers/vision-guard";
import * as providerRegistry from "@oh-my-pi/pi-ai/registry";
import * as usageShared from "@oh-my-pi/pi-ai/usage/shared";
import * as abort from "@oh-my-pi/pi-ai/utils/abort";
import * as deterministicId from "@oh-my-pi/pi-ai/utils/deterministic-id";
import * as eventStream from "@oh-my-pi/pi-ai/utils/event-stream";
import * as idleIterator from "@oh-my-pi/pi-ai/utils/idle-iterator";
import * as providerResponse from "@oh-my-pi/pi-ai/utils/provider-response";
import * as schemaDereference from "@oh-my-pi/pi-ai/utils/schema/dereference";
import * as schemaTypes from "@oh-my-pi/pi-ai/utils/schema/types";
import * as schemaWire from "@oh-my-pi/pi-ai/utils/schema/wire";
import * as sseDebug from "@oh-my-pi/pi-ai/utils/sse-debug";
import * as toolNames from "@oh-my-pi/pi-ai/utils/tool-names";
import * as catalogBuild from "@oh-my-pi/pi-catalog/build";
import * as modelThinking from "@oh-my-pi/pi-catalog/model-thinking";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import * as catalogUtils from "@oh-my-pi/pi-catalog/utils";
import * as piUtils from "@oh-my-pi/pi-utils";
import { MIN_OMP_VERSION } from "./constants";
import { hostRoot } from "./host-root";

export type HostRequirement = readonly [specifier: string, module: object, names: readonly string[]];

export const HOST_REQUIREMENTS: readonly HostRequirement[] = [
	["@oh-my-pi/pi-ai", hostRoot, ["mapAnthropicToolChoice", "standardEffort", "withAuth", "NO_AUTH_SENTINEL"]],
	[
		"@oh-my-pi/pi-ai/error",
		aiError,
		[
			"ConfigurationError",
			"GoogleApiError",
			"LoginCancelledError",
			"OAuthError",
			"ProviderHttpError",
			"ProviderResponseError",
			"StreamTimeoutError",
			"ValidationError",
			"finalize",
		],
	],
	["@oh-my-pi/pi-ai/oauth/device-code", deviceCode, ["pollOAuthDeviceCodeFlow"]],
	["@oh-my-pi/pi-ai/providers/anthropic", anthropic, ["shouldStripThinkingHistory"]],
	["@oh-my-pi/pi-ai/providers/assistant-stream", assistantStream, ["failStream"]],
	["@oh-my-pi/pi-ai/providers/error-message", errorMessage, ["createProviderErrorMessage"]],
	[
		"@oh-my-pi/pi-ai/providers/google-shared",
		googleShared,
		[
			"FunctionCallOrder",
			"GoogleTextBlocks",
			"SKIP_THOUGHT_SIGNATURE",
			"extractGoogleErrorMessage",
			"googleStreamChunkError",
			"mapGoogleUsage",
			"mapStopReasonString",
			"nextToolCallId",
		],
	],
	[
		"@oh-my-pi/pi-ai/providers/register-builtins",
		registerBuiltins,
		["streamAnthropic", "streamOpenAICompletions", "streamOpenAIResponses"],
	],
	["@oh-my-pi/pi-ai/providers/transform-messages", transformMessages, ["redactSensitiveInObject", "transformMessages"]],
	["@oh-my-pi/pi-ai/providers/vision-guard", visionGuard, ["flattenFallbackMediaBlocks"]],
	["@oh-my-pi/pi-ai/registry", providerRegistry, ["getProviderDefinition"]],
	[
		"@oh-my-pi/pi-ai/usage/shared",
		usageShared,
		["DAY_MS", "HOUR_MS", "WEEK_MS", "parseIsoTimestamp", "throwOnUsageAuthFailure", "usageStatus"],
	],
	["@oh-my-pi/pi-ai/utils/abort", abort, ["createAbortSourceTracker"]],
	["@oh-my-pi/pi-ai/utils/deterministic-id", deterministicId, ["deterministicUuid"]],
	["@oh-my-pi/pi-ai/utils/event-stream", eventStream, ["AssistantMessageEventStream"]],
	[
		"@oh-my-pi/pi-ai/utils/idle-iterator",
		idleIterator,
		["getStreamFirstEventTimeoutMs", "getStreamIdleTimeoutMs", "iterateWithIdleTimeout"],
	],
	["@oh-my-pi/pi-ai/utils/provider-response", providerResponse, ["notifyProviderResponse"]],
	["@oh-my-pi/pi-ai/utils/schema/dereference", schemaDereference, ["dereferenceJsonSchema"]],
	["@oh-my-pi/pi-ai/utils/schema/types", schemaTypes, ["isJsonObject"]],
	["@oh-my-pi/pi-ai/utils/schema/wire", schemaWire, ["toolWireSchema"]],
	["@oh-my-pi/pi-ai/utils/sse-debug", sseDebug, ["rawSseEvent"]],
	["@oh-my-pi/pi-ai/utils/tool-names", toolNames, ["toolNamesByWire"]],
	["@oh-my-pi/pi-catalog/build", catalogBuild, ["buildModel"]],
	["@oh-my-pi/pi-catalog/model-thinking", modelThinking, ["clampThinkingLevelForModel", "requireSupportedEffort"]],
	["@oh-my-pi/pi-catalog/models", catalogModels, ["calculateCost"]],
	["@oh-my-pi/pi-catalog/utils", catalogUtils, ["toNumber"]],
	["@oh-my-pi/pi-utils", piUtils, ["getAgentDir", "isRecord", "readSseJson"]],
];

/** `module#name` of every required export the host lacks. */
export function missingHostExports(requirements: readonly HostRequirement[] = HOST_REQUIREMENTS): string[] {
	const missing: string[] = [];
	for (const [specifier, module, names] of requirements) {
		for (const name of names) {
			if (Reflect.get(module, name) === undefined) missing.push(`${specifier}#${name}`);
		}
	}
	return missing;
}

/** The host's omp version when it predates {@link MIN_OMP_VERSION}; undefined on a supported host. */
export function hostBelowFloor(version: string = piUtils.VERSION): string | undefined {
	return Bun.semver.order(version, MIN_OMP_VERSION) < 0 ? version : undefined;
}
