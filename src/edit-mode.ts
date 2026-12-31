/**
 * Factory's GPT models edit through omp's `apply_patch` mode, as droid gives
 * them ApplyPatch in place of its Edit and Create. omp picks the mode of a
 * model from `edit.modelVariants`, so the default goes in there, in the
 * session's runtime layer (nothing is saved), and only where the user chose
 * nothing: a configured `edit.mode`, a pattern of theirs or `PI_STRICT_EDIT_MODE` always decides.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings, type Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditMode, cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { editVariantForModel } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";
import { $flag } from "@oh-my-pi/pi-utils";
import { PROVIDER_ID } from "./constants";

const FACTORY_GPT = `${PROVIDER_ID}/gpt-`;

/**
 * Entries this extension wrote, as `selector=mode`. Not kept per session: omp copies a session's
 * runtime layer when the session moves to another folder, and the copy must still be recognized.
 */
const written = new Set<string>();

/**
 * Bring the running session's default in line with its settings and models.
 * Call from an event handler: omp resolves the session's settings there.
 */
export function syncPatchMode(ctx: Pick<ExtensionContext, "modelRegistry">): void {
	const settings = findScopedSettings();
	if (!settings) return;
	const runtime: Record<string, string> = {};
	const layer = settings.ownOverrideValue(cfgEditModelVariants) as Record<string, string> | undefined;
	for (const key in layer) if (!written.has(`${key}=${layer[key]}`)) runtime[key] = layer[key];
	setRuntimeVariants(settings, runtime);

	if (cfgEditMode.isConfigured(settings) || $flag("PI_STRICT_EDIT_MODE")) return;
	const chosen = cfgEditModelVariants.get(settings);
	for (const model of ctx.modelRegistry.getAll()) {
		// Keys match as substrings and the longest wins. A full selector per model keeps the default off
		// gateways that serve `<gateway>/factory-droid/gpt-*` and below any pattern of the user's.
		const selector = `${model.provider}/${model.id}`;
		if (!selector.includes(FACTORY_GPT) || chosen[selector] !== undefined) continue;
		runtime[selector] =
			editVariantForModel(settings, selector) ??
			(model.provider === PROVIDER_ID ? "apply_patch" : cfgEditMode.get(settings));
		written.add(`${selector}=${runtime[selector]}`);
	}
	setRuntimeVariants(settings, runtime);
}

function setRuntimeVariants(settings: Settings, variants: Record<string, string>): void {
	if (Object.keys(variants).length > 0) cfgEditModelVariants.override(settings, variants);
	else cfgEditModelVariants.clearOverride(settings);
}
