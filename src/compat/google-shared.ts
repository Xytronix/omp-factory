// Adapted from https://github.com/can1357/oh-my-pi/blob/v19.8.2/packages/ai/src/providers/google-shared.ts
// MIT: Mario Zechner, Can Bölük and Stencil Labs, Inc. See LICENSE.
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	isThinkingPart,
	pushBlockEndEvent,
	retainThoughtSignature,
	startTextOrThinkingBlock,
} from "@oh-my-pi/pi-ai/providers/google-shared";
import type { GenerateContentResponse, Part } from "@oh-my-pi/pi-ai/providers/google-types";
import type { AssistantMessage, StopReason, TextContent, ThinkingContent } from "@oh-my-pi/pi-ai/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";

/** Sort the items whose key is known into key order within the slots they occupy; others stay put. */
function sortKnownInPlace<T>(items: T[], keyOf: (item: T) => number | undefined): void {
	const known: Array<{ position: number; key: number; item: T }> = [];
	items.forEach((item, position) => {
		const key = keyOf(item);
		if (key !== undefined) known.push({ position, key, item });
	});
	if (known.length < 2) return;
	const inOrder = [...known].sort((a, b) => a.key - b.key);
	known.forEach(({ position }, index) => {
		items[position] = inOrder[index].item;
	});
}

/**
 * Gemini pairs id-less function responses with calls by position. The agent loop stores
 * parallel results in call order, but histories can still arrive out of call order (sessions
 * saved by older versions, contexts built through the SDK), so the converters guard the wire:
 * record each call as it is emitted and each response with its call, then {@link apply} sorts
 * every turn's matched responses back into call order within the slots they already occupy.
 */
export class FunctionCallOrder {
	#ordinals = new Map<string, number>();
	#responses = new Map<Part, number>();
	#next = 0;

	call(id: string): void {
		this.#ordinals.set(id, this.#next++);
	}

	/** The call ordinal of `id`, if that call was recorded. */
	ordinal(id: string): number | undefined {
		return this.#ordinals.get(id);
	}

	response(part: Part, callId: string): void {
		const ordinal = this.#ordinals.get(callId);
		if (ordinal !== undefined) this.#responses.set(part, ordinal);
	}

	apply(contents: readonly { parts?: Part[] }[]): void {
		for (const content of contents) {
			if (content.parts) sortKnownInPlace(content.parts, part => this.#responses.get(part));
		}
	}
}

export function mapStopReasonString(reason: string): StopReason {
	switch (reason) {
		case "STOP":
			return "stop";
		case "MAX_TOKENS":
		case "CONTINUATION":
			return "length";
		default:
			return "error";
	}
}

/** Factory uses only the verbatim mode, without reasoning-fence repair. */
export class GoogleTextBlocks {
	readonly #output: AssistantMessage;
	readonly #stream: AssistantMessageEventStream;
	#block: TextContent | ThinkingContent | null = null;
	#contentIndex = -1;

	constructor(output: AssistantMessage, stream: AssistantMessageEventStream) {
		this.#output = output;
		this.#stream = stream;
	}

	/** Folds one response part; parts without text are ignored. */
	push(part: Part): void {
		const { text, thoughtSignature } = part;
		if (text === undefined) return;
		const isThinking = isThinkingPart(part);
		if (text === "") {
			if (thoughtSignature && !part.functionCall) this.#signPart(thoughtSignature, isThinking);
			return;
		}
		if (isThinking) this.#appendThinking(text, thoughtSignature);
		else this.#appendText(text, thoughtSignature);
	}

	/**
	 * Places a signature-only part's signature: an unmarked one signs the open block
	 * (Gemini's trailing part after a reply), a thought part signs thinking of its own.
	 */
	#signPart(signature: string, isThought: boolean): void {
		const signed = isThought && this.#block?.type !== "thinking" ? this.#open(true) : this.#block;
		if (signed) this.#sign(signed, signature);
	}

	/** Appends reply text to the open text block, opening one if needed. */
	#appendText(text: string, signature?: string): void {
		const block = this.#block?.type === "text" ? this.#block : this.#open(false);
		this.#sign(block, signature);
		block.text += text;
		this.#stream.push({ type: "text_delta", contentIndex: this.#contentIndex, delta: text, partial: this.#output });
	}

	/** Appends thought text to the open thinking block, opening one if needed. */
	#appendThinking(delta: string, signature?: string): void {
		const block = this.#block?.type === "thinking" ? this.#block : this.#open(true);
		this.#sign(block, signature);
		block.thinking += delta;
		this.#stream.push({ type: "thinking_delta", contentIndex: this.#contentIndex, delta, partial: this.#output });
	}

	/** Ends the open block. */
	close(): void {
		const block = this.#block;
		if (!block) return;
		this.#block = null;
		pushBlockEndEvent(block, this.#contentIndex, this.#output, this.#stream);
	}

	#open(isThinking: true): ThinkingContent;
	#open(isThinking: false): TextContent;
	#open(isThinking: boolean): TextContent | ThinkingContent;
	#open(isThinking: boolean): TextContent | ThinkingContent {
		this.close();
		const block = startTextOrThinkingBlock(isThinking, this.#output, this.#stream);
		this.#block = block;
		this.#contentIndex = this.#output.content.length - 1;
		return block;
	}

	/** Keeps the newest non-empty signature a block's parts carried; an unsigned block gets no signature key. */
	#sign(block: TextContent | ThinkingContent, signature: string | undefined): void {
		if (!signature) return;
		if (block.type === "thinking")
			block.thinkingSignature = retainThoughtSignature(block.thinkingSignature, signature);
		else block.textSignature = retainThoughtSignature(block.textSignature, signature);
	}
}

export function googleStreamChunkError(error: NonNullable<GenerateContentResponse["error"]>, provider: string): Error {
	const detail =
		error.message && error.status
			? `${error.message} (${error.status})`
			: error.message || error.status || "unknown error";
	const residue =
		Array.isArray(error.details) && error.details.length > 0
			? ` ${JSON.stringify({ error: { status: error.status, details: error.details } })}`
			: "";
	const message = `Google API stream error: ${detail}${residue}`;
	return typeof error.code === "number" && error.code >= 400
		? new AIError.GoogleApiError(message, error.code)
		: new AIError.ProviderResponseError(message, { provider, kind: "output" });
}

export function extractGoogleErrorMessage(errorText: string, status: number, contentType?: string | null): string {
	if (!errorText) return "Unknown error";
	try {
		const parsed = JSON.parse(errorText) as {
			error?: { message?: string; status?: string; details?: unknown[] };
		};
		const error = parsed.error;
		if (!error?.message) return errorText;
		if (!AIError.isUsageLimitStatus(status)) return error.message;
		const residue = { error: { status: error.status, details: error.details } };
		return error.status === undefined && error.details === undefined
			? error.message
			: `${error.message} ${JSON.stringify(residue)}`;
	} catch {
		return AIError.summarizeHtmlErrorBody(errorText, status, contentType) ?? errorText;
	}
}
