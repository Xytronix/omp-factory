/**
 * Keeps Factory's view of an omp session current, as droid does: `running`
 * while a turn on a Factory model works, `idle` once it ends, and one generated
 * title for a new session. `OMP_FACTORY_SESSION_SYNC=0` turns all of it off.
 */
import type { Context } from "@oh-my-pi/pi-ai/types";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "./constants";
import { type FactorySessionRequest, sessionObservers } from "./session-requests";
import { sendSessionStatus } from "./session-status";
import { requestSessionTitle } from "./session-title";

const STATUS_TIMEOUT_MS = 5_000;
/** omp gives `session_shutdown` handlers two seconds. */
const SHUTDOWN_FLUSH_MS = 1_500;

/** Older hosts cannot arbitrate title requests. Leave naming to omp on those hosts. */
interface AutoTitleManager {
	claimAutoTitle(): boolean;
	setSessionName(name: string, source: "auto"): Promise<boolean>;
}

function coordinatesTitles(manager: object): manager is AutoTitleManager {
	return "claimAutoTitle" in manager && typeof manager.claimAutoTitle === "function" &&
		"setSessionName" in manager && typeof manager.setSessionName === "function";
}

/** The user's opening text; undefined once the session has a reply, or when it opened without text. */
function openingText(messages: Context["messages"]): string | undefined {
	if (messages.some(message => message.role === "assistant")) return undefined;
	const first = messages.find(message => message.role === "user" && message.attribution === "user");
	if (first?.role !== "user") return undefined;
	const text =
		typeof first.content === "string"
			? first.content
			: first.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	return text.trim() || undefined;
}

/** Status and title of the one foreground session an extension instance serves. */
class SessionSync {
	#ctx: ExtensionContext | undefined;
	#sessionId: string | undefined;
	/** Latest request of the Factory session last reported `running`. */
	#running: FactorySessionRequest | undefined;
	#title = new AbortController();
	readonly #writerId = crypto.randomUUID();
	#nextOpId = 0;
	/** Unsent status per Factory session; a newer one replaces it. */
	readonly #pending = new Map<string, { status: "running" | "idle"; request: FactorySessionRequest }>();
	#flushing: Promise<void> | undefined;
	readonly #closed = new AbortController();

	/** Follow the session `ctx` now shows. */
	attach(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId();
		if (sessionId !== this.#sessionId) this.detach();
		this.#ctx = ctx;
		this.#sessionId = sessionId;
		sessionObservers.set(sessionId, this.#observe);
	}

	/** Stop following the current session: its title is dropped and its turn is over. */
	detach(): void {
		this.#title.abort();
		this.#title = new AbortController();
		this.idle();
		if (this.#sessionId !== undefined && sessionObservers.get(this.#sessionId) === this.#observe) {
			sessionObservers.delete(this.#sessionId);
		}
		this.#sessionId = undefined;
		this.#ctx = undefined;
	}

	idle(): void {
		const request = this.#running;
		if (!request) return;
		this.#running = undefined;
		this.#report("idle", request);
	}

	async close(): Promise<void> {
		this.detach();
		const timer = setTimeout(() => this.#closed.abort(), SHUTDOWN_FLUSH_MS);
		await this.#flushing;
		clearTimeout(timer);
		this.#closed.abort();
	}

	readonly #observe = (request: FactorySessionRequest): void => {
		const ctx = this.#ctx;
		// A side request (a compaction, omp's own titles) can share the session id
		// while no turn runs, or while the turn runs on another provider.
		if (!ctx || ctx.isIdle() || ctx.model?.provider !== PROVIDER_ID || request.signal?.aborted) return;
		if (process.env.OMP_FACTORY_SESSION_STATUS !== "0") {
			const changed = this.#running?.sessionUuid !== request.sessionUuid;
			// Another account took over, and each account has a Factory session of its own.
			if (changed) this.idle();
			this.#running = request;
			if (changed) this.#report("running", request);
		}
		if (process.env.OMP_FACTORY_SESSION_TITLE !== "0" && !process.env.PI_NO_TITLE) {
			void this.#nameSession(ctx, request).catch(() => {
				// The session keeps the title it has.
			});
		}
	};

	async #nameSession(ctx: ExtensionContext, request: FactorySessionRequest): Promise<void> {
		const manager = ctx.sessionManager;
		if (manager.getSessionId() !== request.sessionId || manager.getSessionName() || !coordinatesTitles(manager)) return;
		const text = openingText(request.messages);
		// Claim synchronously, before any I/O. omp and other extension instances share the claim.
		if (!text || !request.key.orgId || !manager.claimAutoTitle()) return;
		const signal = request.signal ? AbortSignal.any([this.#title.signal, request.signal]) : this.#title.signal;
		const title = await requestSessionTitle(
			{ ...request.key, sessionUuid: request.sessionUuid, turnId: request.turnId, text, signal },
			request.fetch,
		);
		// The user, or omp, may have named or left the session meanwhile.
		if (!title || signal.aborted || process.env.PI_NO_TITLE) return;
		if (manager.getSessionId() !== request.sessionId || manager.getSessionName()) return;
		await manager.setSessionName(title, "auto");
	}

	#report(status: "running" | "idle", request: FactorySessionRequest): void {
		this.#pending.delete(request.sessionUuid);
		this.#pending.set(request.sessionUuid, { status, request });
		this.#flushing ??= this.#flush();
	}

	/** Send pending updates one at a time, so Factory sees them in order. */
	async #flush(): Promise<void> {
		for (const [sessionUuid, { status, request }] of this.#pending) {
			this.#pending.delete(sessionUuid);
			await sendSessionStatus({
				token: request.key.token,
				region: request.key.region,
				sessionUuid,
				status,
				writerId: this.#writerId,
				opId: String(this.#nextOpId++),
				signal: AbortSignal.any([this.#closed.signal, AbortSignal.timeout(STATUS_TIMEOUT_MS)]),
				fetch: request.fetch,
			});
		}
		this.#flushing = undefined;
	}
}

/** Follow the foreground session's turns, unless the user opted out. Subagent sessions are never reported. */
export function registerSessionSync(pi: ExtensionAPI): void {
	if (process.env.OMP_FACTORY_SESSION_SYNC === "0") return;
	const sync = new SessionSync();
	const follow = (_event: unknown, ctx: ExtensionContext): void => {
		if (ctx.agent.kind === "main") sync.attach(ctx);
	};
	const move = (_event: unknown, ctx: ExtensionContext): void => {
		if (ctx.agent.kind !== "main") return;
		sync.detach();
		sync.attach(ctx);
	};
	// omp awaits `before_agent_start` ahead of a prompt's first request; runs it
	// resumes by itself only have `agent_start`.
	pi.on("before_agent_start", follow);
	pi.on("agent_start", follow);
	pi.on("session_switch", move);
	pi.on("session_branch", move);
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		// A pause that only outside work resumes is idle; any other continues at once.
		// A turn already working again belongs to the next run, which ends by itself.
		if ((event.willContinue && !event.awaitingAsyncWork) || !ctx.isIdle()) return;
		sync.idle();
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind === "main") await sync.close();
	});
}
