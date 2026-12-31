/** Client for the session status droid reports to `/api/sessions/batch`. */
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { FACTORY_DROID_REQUEST_SURFACE, factoryDroidApiBaseUrl, factoryDroidClientHeaders } from "./wire";

export interface SessionStatusUpdate {
	token: string;
	region?: string;
	sessionUuid: string;
	status: "running" | "idle";
	/** Identifies the process instance that writes the status. */
	writerId: string;
	opId: string;
	signal: AbortSignal;
	fetch: FetchImpl;
}

/** Send one status update, once. Failures are dropped: the status never affects a turn. */
export async function sendSessionStatus(update: SessionStatusUpdate): Promise<void> {
	const running = update.status === "running";
	try {
		const response = await update.fetch(`${factoryDroidApiBaseUrl(update.region)}/api/sessions/batch`, {
			method: "POST",
			redirect: "error",
			headers: {
				Authorization: `Bearer ${update.token}`,
				"Content-Type": "application/json",
				// droid names no organization on this route.
				...factoryDroidClientHeaders(undefined),
				"X-Factory-Request-Surface": FACTORY_DROID_REQUEST_SURFACE,
			},
			signal: update.signal,
			body: JSON.stringify({
				operations: [
					{
						sessionId: update.sessionUuid,
						type: "updateDroidStatus",
						droidStatus: update.status,
						droidProcessId: running ? process.pid : null,
						...(running ? {} : { attention: null }),
						droidWriterId: update.writerId,
						opId: update.opId,
					},
				],
			}),
		});
		await response.body?.cancel();
	} catch {
		// Network failure, timeout or shutdown.
	}
}
