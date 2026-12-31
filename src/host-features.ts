/** What the running omp cannot do for this extension. Every feature degrades by itself; this only names them. */
import * as hostOAuth from "@oh-my-pi/pi-ai/oauth";
import * as catalogTypes from "@oh-my-pi/pi-catalog/types";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/** Features this omp lacks. A host that ships its own `factory-droid` provider brings the account rules with it. */
export function missingHostFeatures(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	hostHasBuiltIn: boolean,
): string[] {
	const { usage } = ctx.modelRegistry.authStorage;
	const missing: string[] = [];
	// A session on a worker thread sees neither method, which says nothing about the omp.
	if (!hostHasBuiltIn && "providerFor" in usage && !("rankingFor" in usage)) {
		missing.push("choosing the account with the most credits left");
	}
	// `rosterReplacesModels` came with it.
	if (!hostHasBuiltIn && !("usesOrgScopedIdentity" in hostOAuth)) {
		missing.push("one login per organization of the same user", "hiding models your organization blocks");
	}
	if (!hostHasBuiltIn && !("modelWireApi" in catalogTypes)) {
		missing.push("exact token counts for images and earlier reasoning");
	}
	return missing;
}
