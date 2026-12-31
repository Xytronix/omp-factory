/** Hands each chat request that goes to Factory to the omp session it belongs to. */
import type { Context } from "@oh-my-pi/pi-ai/types";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import type { FactoryDroidKey } from "./credentials";

/** One chat request about to go to Factory, with the credential omp selected for it. */
export interface FactorySessionRequest {
	/** Session id omp sent the request under. */
	sessionId: string;
	key: FactoryDroidKey;
	sessionUuid: string;
	turnId: string;
	/** Messages as omp hands them to a provider: its secret redaction has been applied. */
	messages: Context["messages"];
	signal?: AbortSignal;
	fetch: FetchImpl;
}

export type FactorySessionObserver = (request: FactorySessionRequest) => void;

const OBSERVERS: unique symbol = Symbol.for("omp-factory.session-observers");
const shared = globalThis as typeof globalThis & { [OBSERVERS]?: Map<string, FactorySessionObserver> };

/**
 * Observers by omp session id. Process-wide: omp can evaluate the extension once
 * per session while the last registered provider serves the requests of them all.
 */
export const sessionObservers: Map<string, FactorySessionObserver> = (shared[OBSERVERS] ??= new Map());

/** Tell the request's session about it; a failing observer never reaches the request. */
export function observeFactoryRequest(request: FactorySessionRequest): void {
	try {
		sessionObservers.get(request.sessionId)?.(request);
	} catch {
		// Session sync is best effort.
	}
}
