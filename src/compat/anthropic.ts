// Adapted from https://github.com/can1357/oh-my-pi/blob/v19.8.2/packages/ai/src/providers/anthropic.ts
// MIT: Mario Zechner, Can Bölük and Stencil Labs, Inc. See LICENSE.
import type { Message } from "@oh-my-pi/pi-ai/types";

/** Whether a turn opens with reasoning (`fallback` is transparent); `undefined` for no or malformed lead. */
function isThinkingLed(content: readonly unknown[]): boolean | undefined {
	for (const block of content) {
		if (block == null || typeof block !== "object") return undefined;
		const type = (block as { type?: unknown }).type;
		if (type !== "fallback") return type === "thinking" || type === "redactedThinking";
	}
	return undefined;
}

/**
 * Whether the conversation has stopped being thinking-led (Factory Droid's rule
 * for `compat.stripThinkingHistory`): no assistant turn opens with reasoning, or
 * the turn after the last user message does not.
 */
export function shouldStripThinkingHistory(messages: readonly Message[]): boolean {
	let hasAssistant = false;
	let anyThinkingLed = false;
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content) || message.content.length === 0) continue;
		hasAssistant = true;
		if (isThinkingLed(message.content)) anyThinkingLed = true;
	}
	if (hasAssistant && !anyThinkingLed) return true;
	const lastUser = messages.findLastIndex(message => message.role === "user");
	const next = lastUser === -1 ? undefined : messages[lastUser + 1];
	if (next?.role !== "assistant" || !Array.isArray(next.content) || next.content.length === 0) return false;
	return isThinkingLed(next.content) === false;
}
