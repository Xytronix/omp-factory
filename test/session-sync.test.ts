import { afterEach, beforeEach, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { registerSessionSync } from "../src/session-sync";
import { anthropicText, type CapturedRequest, factoryFetch, factoryModel, geminiChunks, responsesChunks, responsesText, run, WORKOS_TOKEN, workosJwt } from "./helpers";

const ENV_NAMES = ["OMP_FACTORY_SESSION_SYNC", "OMP_FACTORY_SESSION_STATUS", "OMP_FACTORY_SESSION_TITLE", "OMP_FACTORY_TITLE_MODEL", "PI_NO_TITLE"] as const;
const savedEnv = ENV_NAMES.map(name => [name, process.env[name]] as const);
const model = factoryModel("gpt-6-luna-fast");
const opening: Context = { messages: [{ role: "user", content: "fix the parser", attribution: "user", timestamp: 1 }] };
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
	for (const name of ENV_NAMES) delete process.env[name];
});
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
	for (const [name, value] of savedEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

type Handler = (event: object, ctx: object) => unknown;

interface SessionOptions {
	kind?: "main" | "sub";
	name?: string;
	titleGate?: Promise<void>;
	failStatus?: boolean;
	claim?: (() => boolean) | null;
}

interface TestSession {
	state: { id: string; name: string | undefined; idle: boolean; provider: string };
	names: { name: string; source: string }[];
	handlers: Map<string, Handler>;
	emit(type: string, event?: object): Promise<unknown>;
	statuses(): { request: CapturedRequest; operation: Record<string, unknown> }[];
	titles(): CapturedRequest[];
	start(): Promise<void>;
	end(event?: object): Promise<void>;
	ask(context?: Context, request?: Record<string, unknown>, on?: Model): Promise<AssistantMessage>;
}

/** An omp session with the sync registered, whose requests go to a recording fetch. */
function session(options: SessionOptions = {}): TestSession {
	const handlers = new Map<string, Handler>();
	registerSessionSync({ on: (event: string, handler: Handler) => handlers.set(event, handler) } as unknown as ExtensionAPI);
	const captured: CapturedRequest[] = [];
	const names: { name: string; source: string }[] = [];
	const state = { id: crypto.randomUUID() as string, name: options.name, idle: true, provider: model.provider as string };
	const claimed = new Set<string>();
	const ctx = {
		agent: { kind: options.kind ?? "main" },
		isIdle: () => state.idle,
		get model() {
			return { provider: state.provider };
		},
		sessionManager: {
			getSessionId: () => state.id,
			getSessionName: () => state.name,
			claimAutoTitle: options.claim === null ? undefined : options.claim ?? (() => {
				if (claimed.has(state.id)) return false;
				claimed.add(state.id);
				return true;
			}),
			setSessionName: async (name: string, source: string) => {
				names.push({ name, source });
				state.name = name;
				return true;
			},
		},
	};
	const chat = factoryFetch(captured, responsesChunks("ok"));
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		if (new Headers(init?.headers).get("x-message-call-type") === "session-title-generation") {
			// A complete reply in the format of the route the title request took.
			const url = String(input);
			const chunks = url.endsWith("/messages")
				? anthropicText("Parser fix", process.env.OMP_FACTORY_TITLE_MODEL)
				: url.endsWith("/generate")
					? geminiChunks("Parser fix")
					: responsesText("Parser fix");
			const response = await factoryFetch(captured, chunks)(input, init);
			await options.titleGate;
			return response;
		}
		const response = await chat(input, init);
		if (options.failStatus && String(input).endsWith("/api/sessions/batch")) throw new Error("offline");
		return response;
	}) as FetchImpl;
	const emit = async (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx);
	closers.push(async () => void (await emit("session_shutdown")));
	return {
		state,
		names,
		handlers,
		emit,
		statuses: () =>
			captured
				.filter(request => request.url.endsWith("/api/sessions/batch"))
				.map(request => ({ request, operation: (request.body.operations as Record<string, unknown>[])[0] })),
		titles: () => captured.filter(request => request.headers["x-message-call-type"] === "session-title-generation"),
		start: async () => {
			state.idle = false;
			await emit("before_agent_start");
		},
		end: async (event: object = {}) => {
			state.idle = true;
			await emit("agent_end", { messages: [], ...event });
		},
		ask: (context = opening, request: Record<string, unknown> = {}, on: Model = model) =>
			run(on, context, fetchImpl, { sessionId: state.id, ...request }),
	};
}

/** Turn the event loop until `done`; the first request on a route also loads its transport, so turns are not counted. */
async function until(done: () => boolean): Promise<void> {
	const deadline = Date.now() + 4_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error("the expected requests never came");
		await setImmediate();
	}
}

/** Turn the event loop often enough for an unwanted request or rename to show. */
async function settle(): Promise<void> {
	for (let turns = 0; turns < 200; turns++) await setImmediate();
}

const states = (s: TestSession) => s.statuses().map(({ operation }) => operation.droidStatus);

it("reports running and idle by default, as droid does, and names a new session once", async () => {
	const s = session();
	await s.start();
	await s.ask();
	await s.ask();
	await s.end();
	await until(() => s.statuses().length === 2 && s.names.length === 1);
	await settle();

	const [running, idle] = s.statuses();
	const sessionId = running.operation.sessionId;
	const droidWriterId = running.operation.droidWriterId;
	expect(running.request.url).toBe("https://api.factory.ai/api/sessions/batch");
	expect(running.request.headers).toMatchObject({
		authorization: `Bearer ${WORKOS_TOKEN}`,
		"x-factory-client": "cli",
		"x-factory-request-surface": "cli_tui",
	});
	expect(running.operation).toEqual({
		sessionId,
		type: "updateDroidStatus",
		droidStatus: "running",
		droidProcessId: process.pid,
		droidWriterId,
		opId: "0",
	});
	expect(idle.operation).toEqual({
		sessionId,
		type: "updateDroidStatus",
		droidStatus: "idle",
		droidProcessId: null,
		attention: null,
		droidWriterId,
		opId: "1",
	});
	expect(s.statuses()).toHaveLength(2);
	expect(s.titles()).toHaveLength(1);
	expect(s.titles()[0].headers["x-session-id"]).toBe(String(sessionId));
	expect(s.titles()[0].body.model).toBe("gpt-6-luna");
	expect(s.names).toEqual([{ name: "Parser fix", source: "auto" }]);
});

it("sends neither status nor title with OMP_FACTORY_SESSION_SYNC=0", async () => {
	process.env.OMP_FACTORY_SESSION_SYNC = "0";
	process.env.OMP_FACTORY_SESSION_STATUS = "1";
	process.env.OMP_FACTORY_SESSION_TITLE = "1";
	const s = session();
	await s.start();
	await s.ask();
	await s.end();
	await settle();
	expect(s.handlers.size).toBe(0);
	expect([s.statuses().length, s.titles().length, s.names.length]).toEqual([0, 0, 0]);
});

it("keeps status independent from titles and leaves disabled titles unclaimed", async () => {
	process.env.OMP_FACTORY_SESSION_TITLE = "0";
	let claims = 0;
	const s = session({ claim: () => { claims++; return true; } });
	await s.start();
	await s.ask();
	await s.end();
	await until(() => s.statuses().length === 2);
	expect(states(s)).toEqual(["running", "idle"]);
	expect(claims).toBe(0);
	expect(s.titles()).toEqual([]);
});

it.each(["claude-sonnet-5-5", "gemini-3.8-flash"])("uses the configured %s without sending status or racing concurrent prompts", async configured => {
	process.env.OMP_FACTORY_SESSION_STATUS = "0";
	process.env.OMP_FACTORY_TITLE_MODEL = configured;
	const gate = Promise.withResolvers<void>();
	const s = session({ titleGate: gate.promise });
	await s.start();
	await Promise.all([s.ask(), s.ask()]);
	await s.end();
	gate.resolve();
	await until(() => s.names.length === 1);
	expect(s.titles().map(call => call.body.model)).toEqual([configured]);
	expect(s.statuses()).toEqual([]);
});

it("leaves titles to omp when it owns the request or lacks coordination", async () => {
	for (const claim of [() => false, null]) {
		const s = session({ claim });
		await s.start();
		await s.ask();
		await s.end();
		await until(() => s.statuses().length === 2);
		expect(s.titles()).toEqual([]);
		expect(s.names).toEqual([]);
	}
});

it("never requests a title from an unknown or image model, even on a second prompt", async () => {
	for (const model of ["unknown", "gpt-image-2.6-flare"]) {
		process.env.OMP_FACTORY_TITLE_MODEL = model;
		const s = session();
		await s.start();
		await s.ask();
		await s.ask();
		await settle();
		expect(s.titles()).toEqual([]);
	}
});

it("ignores subagents, side requests, other providers' turns, custom gateways and cancelled requests", async () => {
	const sub = session({ kind: "sub" });
	await sub.start();
	await sub.ask();

	const s = session();
	await s.start();
	s.state.idle = true;
	await s.ask();
	s.state.idle = false;
	s.state.provider = "anthropic";
	await s.ask();
	s.state.provider = model.provider;
	await s.ask(opening, {}, { ...model, baseUrl: "https://gateway.example/v1" });
	await s.ask(opening, { signal: AbortSignal.abort() });
	await s.ask(opening, { sessionId: "another-session" });
	await settle();
	expect([...states(sub), ...states(s)]).toEqual([]);
	expect([...sub.titles(), ...s.titles()]).toEqual([]);
});

it("stays running across a continuation and turns idle while background work is awaited", async () => {
	const s = session({ name: "Mine" });
	await s.start();
	await s.ask();
	await s.end({ willContinue: true });
	await until(() => s.statuses().length === 1);
	await settle();
	expect(states(s)).toEqual(["running"]);
	await s.end({ willContinue: true, awaitingAsyncWork: true });
	await until(() => s.statuses().length === 2);
	expect(states(s)).toEqual(["running", "idle"]);
});

it("does not end a run that started before the previous run's end was delivered", async () => {
	const s = session({ name: "Mine" });
	await s.start();
	await s.ask();
	await s.emit("agent_end", { messages: [] });
	await until(() => s.statuses().length === 1);
	await settle();
	expect(states(s)).toEqual(["running"]);
});

it("moves the status along when another account takes over", async () => {
	const s = session({ name: "Mine" });
	await s.start();
	await s.ask();
	await until(() => s.statuses().length === 1);
	const token = workosJwt({ external_org_id: "org-2", sub: "user_2" });
	await s.ask(opening, { apiKey: JSON.stringify({ token, orgId: "org-2" }) });
	await until(() => s.statuses().length === 3);
	const [first, left, second] = s.statuses();
	expect(states(s)).toEqual(["running", "idle", "running"]);
	expect(left.operation.sessionId).toBe(first.operation.sessionId);
	expect(left.request.headers.authorization).toBe(`Bearer ${WORKOS_TOKEN}`);
	expect(second.operation.sessionId).not.toBe(first.operation.sessionId);
	expect(second.request.headers.authorization).toBe(`Bearer ${token}`);
});

it("asks for no title when one exists, with --no-title, or after the first reply", async () => {
	const named = session({ name: "Mine" });
	await named.start();
	await named.ask();
	const later = session();
	await later.start();
	const reply = await later.ask({ messages: [{ role: "user", content: "generated", attribution: "agent", timestamp: 1 }] });
	await later.ask({ messages: [...opening.messages, reply, ...opening.messages] });
	process.env.PI_NO_TITLE = "1";
	const off = session();
	await off.start();
	await off.ask();
	await settle();
	expect([named, later, off].flatMap(s => s.titles())).toEqual([]);
	expect(named.state.name).toBe("Mine");
});

it("drops a title that arrives after a rename, a session switch or a cancel", async () => {
	const cancel = new AbortController();
	const interruptions: ((s: TestSession) => unknown)[] = [
		s => (s.state.name = "Mine"),
		s => {
			s.state.id = crypto.randomUUID();
			return s.emit("session_switch", { reason: "new" });
		},
		() => { process.env.PI_NO_TITLE = "1"; },
		() => cancel.abort(),
	];
	for (const interrupt of interruptions) {
		delete process.env.PI_NO_TITLE;
		const gate = Promise.withResolvers<void>();
		const s = session({ titleGate: gate.promise });
		await s.start();
		await s.ask(opening, { signal: cancel.signal });
		await until(() => s.titles().length === 1);
		await interrupt(s);
		gate.resolve();
		await settle();
		expect(s.names).toEqual([]);
	}
});

it("turns the session it leaves idle on a switch, and the last one before shutdown returns", async () => {
	const s = session({ name: "Mine" });
	await s.start();
	await s.ask();
	await until(() => s.statuses().length === 1);
	s.state.id = crypto.randomUUID();
	await s.emit("session_switch", { reason: "new" });
	await s.ask();
	await s.emit("session_shutdown");
	expect(states(s)).toEqual(["running", "idle", "running", "idle"]);
	const ids = s.statuses().map(({ operation }) => operation.sessionId);
	expect(ids[0]).toBe(ids[1]);
	expect(ids[2]).toBe(ids[3]);
	expect(ids[0]).not.toBe(ids[2]);
});

it("keeps the turn working and does not retry when status updates fail", async () => {
	const s = session({ name: "Mine", failStatus: true });
	await s.start();
	const reply = await s.ask();
	await s.end();
	await until(() => s.statuses().length === 2);
	await settle();
	expect(reply.stopReason).toBe("stop");
	expect(states(s)).toEqual(["running", "idle"]);
});
