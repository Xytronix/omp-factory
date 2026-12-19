/**
 * Whether the host's own `factory-droid` provider still works. Factory's usage
 * policy refuses requests that declare tools named like `read` or `bash`; a
 * built-in that predates that check sends them verbatim and every request is
 * rejected. A built-in that renames them exports a per-request tool-name codec
 * beside its tool-name helpers, so the codec's presence is the test.
 *
 * The module is loaded only when the host has a built-in provider; a host
 * without one has no such module to import.
 */
import * as builtInToolNames from "@oh-my-pi/pi-ai/providers/factory-droid/tool-names";

/** The export only a built-in that sends Droid's tool names has. */
export const DROID_TOOL_NAME_CODEC_EXPORT = "factoryDroidToolNameCodec";

/** Whether a host module set is one whose built-in sends Droid's tool names. */
export function sendsDroidToolNames(toolNamesModule: object): boolean {
	return typeof (toolNamesModule as Record<string, unknown>)[DROID_TOOL_NAME_CODEC_EXPORT] === "function";
}

/** Whether this host's built-in `factory-droid` provider sends Droid's tool names. */
export function builtInSendsDroidToolNames(): boolean {
	return sendsDroidToolNames(builtInToolNames);
}
