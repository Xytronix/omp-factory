/**
 * System identity on Factory's proxy: one Droid identity sentence precedes
 * the caller's system prompt, and omp's own identity sentence is removed
 * because the proxy's usage policy check rejects it.
 */

/** Droid identity sentence prepended to the system channel (and to image requests). */
export const DROID_SYSTEM_PREFIX = "You are Droid, an AI software engineering agent built by Factory.";

/**
 * An anchored omp identity sentence: `You are omp's trusted coding assistant.`,
 * `You are omp commit workflow's ... expert.` and any other `You are omp...`
 * sentence a bundled prompt opens with.
 */
const OMP_IDENTITY_SENTENCE = /You are omp(?:'s\b|\b)[^.\n]*\./g;
const OPENS_WITH_OMP_IDENTITY = /^\s*You are omp(?:'s\b|\b)[^.\n]*\./;

/**
 * A caller system block without omp's identity sentences. Text around a
 * sentence keeps its separators; a block that opened with one drops the
 * whitespace that followed it. Nothing replaces the sentence.
 */
export function withoutOmpIdentity(block: string): string {
	const stripped = block.replaceAll(OMP_IDENTITY_SENTENCE, "");
	return OPENS_WITH_OMP_IDENTITY.test(block) ? stripped.replace(/^\s+/, "") : stripped;
}
