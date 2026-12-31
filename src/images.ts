/**
 * Factory Droid `generate_image`, mirroring the CLI: GPT Image models call the
 * proxy's OpenAI Images routes, a prompt alone on `/images/generations` and
 * reference images inline on `/images/edits` (Factory converts
 * `input_images` to upstream multipart); Gemini image models call the native
 * Gemini route asking for TEXT and IMAGE output. Both carry chat's client
 * identity. The Droid identity rides the proxy-only `instructions` field, or
 * opens the Gemini system instruction ahead of the CLI's generate or edit
 * directive.
 *
 * A 200 without an image (a Gemini prompt block, an empty data array) throws
 * a response error; HTTP rejections throw provider HTTP errors.
 */
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "@oh-my-pi/pi-ai/images";
import { googleStreamChunkError } from "./compat/google-shared";
import type { GenerateContentResponse } from "@oh-my-pi/pi-ai/providers/google-types";
import type { Api, Model, Usage } from "@oh-my-pi/pi-ai/types";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { isRecord, readSseJson } from "@oh-my-pi/pi-utils";
import { parseFactoryDroidKey, requireFactoryOrganization } from "./credentials";
import { hostRoot } from "./host-root";
import { droidSdkHeaders } from "./transport/droid-wire";
import { factoryDroidImageRoute } from "./transport/stream";
import { FACTORY_DROID_RUNTIME_USER_AGENT } from "./wire";

/** Reference images Factory's JSON edits contract accepts per request. */
export const FACTORY_DROID_MAX_EDIT_IMAGES = 16;
/** Decoded bytes the CLI accepts per reference image. */
export const FACTORY_DROID_MAX_REFERENCE_BYTES = 5 * 1024 * 1024;
const FACTORY_DROID_EDIT_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp"];
const IMAGE_MIME_TYPE = /^image\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/i;

function emptyUsage(input = 0, output = 0): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Error text a Factory or upstream error body carries. */
function errorMessage(rawText: string): string {
	try {
		const parsed: unknown = JSON.parse(rawText);
		if (isRecord(parsed)) {
			if (typeof parsed.detail === "string") return parsed.detail;
			if (isRecord(parsed.error) && typeof parsed.error.message === "string") return parsed.error.message;
		}
	} catch {
		// Not JSON: report the body as it came.
	}
	return rawText;
}

/** Code Factory's usage policy check answers with: a 403 about the request, not the credential. */
const CONTENT_POLICY_REJECTED = "content_policy_rejected";

async function rejectUnlessOk(model: Model<Api>, response: Response): Promise<void> {
	if (response.ok) return;
	const text = await response.text();
	throw new AIError.ProviderHttpError(
		`${model.provider}/${model.id} image request failed (${response.status}): ${errorMessage(text)}`,
		response.status,
		{
			headers: response.headers,
			...(response.status === 403 && text.includes(CONTENT_POLICY_REJECTED) && { code: CONTENT_POLICY_REJECTED }),
		},
	);
}

/**
 * The host's credential-retry classifier minus Factory's policy refusal. The
 * refusal judges the prompt, so a refreshed token or another stored account
 * gets the same 403; the request fails once instead of replaying per account.
 */
export function isFactoryDroidImageAuthError(error: unknown): boolean {
	if (error instanceof AIError.ProviderHttpError && error.code === CONTENT_POLICY_REJECTED) return false;
	return AIError.isAuthRetryableError(error);
}

/** Reject references the proxy would refuse, before any bytes leave. */
function validateReferences(model: Model<Api>, request: ImageGenerationRequest, openAIEdit: boolean): void {
	const inputImages = request.inputImages ?? [];
	if (openAIEdit && inputImages.length > FACTORY_DROID_MAX_EDIT_IMAGES) {
		throw new AIError.ValidationError(
			`${model.provider} image edits accept up to ${FACTORY_DROID_MAX_EDIT_IMAGES} reference images; got ${inputImages.length}`,
		);
	}
	for (const [index, image] of inputImages.entries()) {
		if (typeof image.data !== "string" || image.data.length === 0 || !IMAGE_MIME_TYPE.test(image.mimeType)) {
			throw new AIError.ValidationError(`${model.provider} reference image ${index + 1} is not a base64 image`);
		}
		const bytes = Buffer.byteLength(image.data, "base64");
		if (bytes > FACTORY_DROID_MAX_REFERENCE_BYTES) {
			throw new AIError.ValidationError(
				`${model.provider} reference image ${index + 1} is ${bytes} bytes; the limit is ${FACTORY_DROID_MAX_REFERENCE_BYTES} (5 MiB)`,
			);
		}
		if (openAIEdit && !FACTORY_DROID_EDIT_MEDIA_TYPES.includes(image.mimeType.toLowerCase())) {
			throw new AIError.ValidationError(
				`${model.provider} image edits accept ${FACTORY_DROID_EDIT_MEDIA_TYPES.join(", ")} references; got ${image.mimeType}`,
			);
		}
	}
}

/** The CLI's Gemini image system instruction: identity, then the generate or edit directive. */
function geminiImageInstruction(identity: string, edit: boolean): string {
	const directive = edit
		? "Produce a single image that applies the description in the user message to the images that follow it, and respond with the edited image itself, not a text description of it. Treat those images as the subject to change and keep everything the description does not mention, including identity, pose, composition, camera angle, lighting, style, and any existing text. Unless the description asks for a different size or layout, keep the exact aspect ratio and framing of Image 1 and keep every unchanged element, including text, at the same position and size. The images are numbered in the order they follow the message, starting at Image 1; when the description gives an image a role (for example the pose, the style, or the background), use that image only for that role. Render any quoted text exactly as written and only once."
		: 'Produce a single image that faithfully matches the description in the user message, and respond with the generated image itself, not a text description of it. Follow the description literally: render any quoted text exactly as written and only once, in the typography it describes; use any aspect ratio, orientation, or format it names (for example a 9:16 vertical poster or a 21:9 wide shot); and keep diagrams, labels, and real-world details factually accurate. Treat exclusions such as "no text" or "no watermark" as hard constraints and leave those areas clean.';
	return `${identity} ${directive} Do not ask clarifying questions.`;
}

type GeminiImageChunk = GenerateContentResponse & { promptFeedback?: { blockReason?: string } };

/** Images, text and usage across a Gemini image stream. */
function geminiImageResult(model: Model<Api>, chunks: readonly GeminiImageChunk[]): ImageGenerationResult {
	const images: GeneratedImage[] = [];
	const text: string[] = [];
	let usage = emptyUsage();
	for (const chunk of chunks) {
		for (const part of chunk.candidates?.flatMap(candidate => candidate.content?.parts ?? []) ?? []) {
			if (part.text && !part.thought) text.push(part.text);
			if (part.inlineData?.data && part.inlineData.mimeType) {
				images.push({ data: part.inlineData.data, mimeType: part.inlineData.mimeType });
			}
		}
		if (chunk.usageMetadata) {
			usage = emptyUsage(chunk.usageMetadata.promptTokenCount ?? 0, chunk.usageMetadata.candidatesTokenCount ?? 0);
		}
	}
	calculateCost(model, usage);
	const joined = text.join("").trim();
	return { images, ...(joined ? { text: joined } : {}), usage };
}

/** Images of an OpenAI Images response; URL results are downloaded. */
async function openAIImageResult(
	body: unknown,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<ImageGenerationResult> {
	if (!isRecord(body) || !Array.isArray(body.data)) {
		throw new AIError.ProviderResponseError("Factory image response is missing data", { kind: "envelope" });
	}
	const images: GeneratedImage[] = [];
	for (const item of body.data) {
		if (!isRecord(item)) continue;
		if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
			images.push({
				data: item.b64_json,
				mimeType: typeof item.media_type === "string" ? item.media_type : "image/png",
			});
		} else if (typeof item.url === "string" && item.url.length > 0) {
			// droid sets no user agent on plain fetches, so its runtime's default goes out.
			const response = await fetchImpl(item.url, { headers: { "User-Agent": FACTORY_DROID_RUNTIME_USER_AGENT }, signal });
			if (!response.ok) {
				throw new AIError.ProviderHttpError(`Image download failed (${response.status})`, response.status, {
					headers: response.headers,
				});
			}
			const mimeType = response.headers.get("content-type")?.split(";")[0] ?? "image/png";
			images.push({ data: Buffer.from(await response.arrayBuffer()).toString("base64"), mimeType });
		}
	}
	const usage = isRecord(body.usage) ? body.usage : {};
	const count = (name: string) => (typeof usage[name] === "number" ? usage[name] : 0);
	return { images, usage: emptyUsage(count("input_tokens"), count("output_tokens")) };
}

export async function generateFactoryDroidImage(
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	const fetchImpl = options.fetch ?? fetch;
	const inputImages = request.inputImages ?? [];
	const result = await hostRoot.withAuth(
		options.apiKey,
		async (rawKey): Promise<ImageGenerationResult & { blockReason?: string }> => {
			const key = parseFactoryDroidKey(rawKey);
			requireFactoryOrganization(key);
			const route = await factoryDroidImageRoute(model, key, options.sessionId, options.fetch, options.signal);
			validateReferences(model, request, route.wire === "openai-responses" && inputImages.length > 0);
			// Model headers stay off the wire, as on chat: droid sends only its own.
			const headers = {
				...route.headers,
				Authorization: `Bearer ${key.token}`,
				"Content-Type": "application/json",
			};
			const wireModel = model.requestModelId ?? model.id;
			if (route.wire === "google-generate") {
				// No Accept: droid leaves Bun's `*/*` default.
				const response = await fetchImpl(`${route.baseUrl}/generate`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						model: wireModel,
						// The prompt leads and the references follow it, as the system instruction says.
						contents: [
							{
								role: "user",
								parts: [{ text: request.prompt }, ...inputImages.map(image => ({ inlineData: image }))],
							},
						],
						systemInstruction: { parts: [{ text: geminiImageInstruction(route.identity, inputImages.length > 0) }] },
						generationConfig: {
							...(route.omitSampling ? {} : { temperature: 1, topP: 0.95, topK: 64 }),
							responseModalities: ["TEXT", "IMAGE"],
							...(request.aspectRatio || request.imageSize
								? { imageConfig: { aspectRatio: request.aspectRatio, imageSize: request.imageSize } }
								: {}),
						},
					}),
					signal: options.signal,
				});
				await rejectUnlessOk(model, response);
				if (!response.body) {
					throw new AIError.ProviderResponseError("Factory Gemini image response has no body", {
						provider: model.provider,
						kind: "empty-body",
					});
				}
				const chunks: GeminiImageChunk[] = [];
				let blockReason: string | undefined;
				let finishReason: string | undefined;
				for await (const chunk of readSseJson<GeminiImageChunk>(response.body, options.signal)) {
					if (chunk.error) throw googleStreamChunkError(chunk.error, model.provider);
					blockReason = chunk.promptFeedback?.blockReason ?? blockReason;
					finishReason = chunk.candidates?.[0]?.finishReason ?? finishReason;
					chunks.push(chunk);
				}
				// A prompt block ends without candidates; anything else must reach a terminal STOP.
				if (!blockReason && finishReason !== "STOP") {
					throw new AIError.ProviderResponseError(
						finishReason
							? `Factory Gemini image generation stopped with ${finishReason}`
							: "Factory Gemini image stream ended before a finish reason",
						{ provider: model.provider, kind: finishReason ? "output" : "incomplete-stream" },
					);
				}
				return { ...geminiImageResult(model, chunks), blockReason };
			}

			const body = {
				model: wireModel,
				prompt: request.prompt,
				n: request.count ?? 1,
				instructions: route.identity,
				...(inputImages.length > 0 && {
					input_images: inputImages.map(image => ({ media_type: image.mimeType.toLowerCase(), data: image.data })),
				}),
			};
			const response = await fetchImpl(
				`${route.baseUrl}${inputImages.length > 0 ? "/images/edits" : "/images/generations"}`,
				{
					method: "POST",
					headers: droidSdkHeaders("openai-responses", headers),
					body: JSON.stringify(body),
					signal: options.signal,
				},
			);
			await rejectUnlessOk(model, response);
			let parsed: unknown;
			try {
				parsed = await response.json();
			} catch (cause) {
				throw new AIError.ProviderResponseError("Factory image API returned malformed JSON", {
					provider: model.provider,
					kind: "envelope",
					cause,
				});
			}
			return openAIImageResult(parsed, fetchImpl, options.signal);
		},
		{ signal: options.signal, isAuthError: isFactoryDroidImageAuthError },
	);
	if (result.images.length > 0) {
		const { blockReason: _blockReason, ...images } = result;
		return images;
	}
	const detail = result.blockReason
		? `the prompt was blocked (${result.blockReason})`
		: result.text
			? `the model answered with text only: ${result.text}`
			: "the response carried no image";
	throw new AIError.ProviderResponseError(`${model.provider}/${model.id} returned no image: ${detail}`, {
		provider: model.provider,
		kind: result.blockReason ? "content-blocked" : "empty-output",
	});
}
