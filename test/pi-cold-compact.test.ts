// Every job of the extension, against a stand-in Pi: node --import ./test/register.mjs --test test/*.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
// @ts-expect-error The stand-in Pi (test/stubs) lets a test decide what compact() returns.
import { setCompact } from "@earendil-works/pi-coding-agent";

// What reaches the network once the label guard has seen a request.
const sent: { init?: RequestInit; body?: string }[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const body = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : undefined;
	sent.push({ init, body });
	return new Response("{}", { status: 200 });
}) as typeof fetch;

const agentDir = mkdtempSync(join(tmpdir(), "pi-cold-compact-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_CACHE_RETENTION;

const { default: extension, applyRetention, cacheExpiry } = await import("../index.ts");

const OWNER = Symbol.for("pi-cold-compact.long-cache-owner");
// A session_start asks for the 1-hour cache: every test starts again on Pi's default.
afterEach(() => {
	delete process.env.PI_CACHE_RETENTION;
	delete process.env.PI_COLD_COMPACT_RETENTION;
	delete (globalThis as Record<symbol, unknown>)[OWNER];
});

const MINUTE = 60_000;
const SONNET = { provider: "anthropic", id: "claude-sonnet-5-5", api: "anthropic-messages", contextWindow: 1_000_000, maxTokens: 64_000, promptCache: { short: 300, long: 3600 } };
const OPUS = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages", contextWindow: 1_000_000, maxTokens: 128_000, promptCache: { short: 300, long: 3600 } };
const HAIKU_MODEL = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000, maxTokens: 64_000, promptCache: { short: 300, long: 3600 } };
const HAIKU = "anthropic/claude-haiku-5-5";

function answer(model: typeof SONNET, at: number, stopReason = "stop") {
	return {
		type: "message",
		message: { role: "assistant", provider: model.provider, model: model.id, stopReason, timestamp: at, usage: { input: 10, cacheRead: 150_000, cacheWrite: 0, output: 100 } },
	};
}

type Handler = (event: unknown, ctx: unknown) => unknown;

/** The last line of ~/.pi/agent/cold-compact.jsonl. */
function lastTrace(): Record<string, any> {
	return JSON.parse(readFileSync(join(agentDir, "cold-compact.jsonl"), "utf8").trim().split("\n").at(-1)!);
}

/** Loads the extension into a stand-in Pi with these settings. */
function load(settings: Record<string, unknown>) {
	const handlers = new Map<string, Handler[]>();
	const entries: { customType: string; data: any }[] = [];
	const renderers = new Map<string, Function>();
	const pi = {
		getSettings: () => settings,
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		registerEntryRenderer: (type: string, renderer: Function) => renderers.set(type, renderer),
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
		getThinkingLevel: () => "high",
	};
	extension(pi as any);
	const emit = async (name: string, event: unknown, ctx: unknown) => {
		let result: unknown;
		for (const handler of handlers.get(name) ?? []) result = await handler(event, ctx);
		return result;
	};
	return { emit, entries, renderers };
}

type CompactOptions = { onComplete: (result: any) => void; onError: (error: Error) => void };

/** A stand-in session context: what the handlers read, and what they told the user. */
function session(options: {
	mode?: string;
	hasUI?: boolean;
	idle?: boolean;
	model?: any;
	branch?: any[];
	tokens?: number;
	compact?: (options: CompactOptions) => void;
	models?: any[];
	/** The folder the session was started in. */
	cwd?: string;
	/** The summary request on the session's model: what Pi built from the messages, and what it answers. */
	stream?: (model: any, context: any, options: any) => { result: () => Promise<any> };
	auth?: boolean;
} = {}) {
	const notices: [string, string][] = [];
	let compactions = 0;
	const ctx = {
		mode: options.mode ?? "tui",
		cwd: options.cwd,
		hasUI: options.hasUI ?? true,
		isIdle: () => options.idle ?? true,
		model: "model" in options ? options.model : SONNET,
		sessionManager: { getBranch: () => options.branch ?? [], getSessionId: () => "session-1" },
		getContextUsage: () => (options.tokens === undefined ? undefined : { tokens: options.tokens, contextWindow: 1_000_000, percent: null }),
		ui: { notify: (message: string, type: string) => notices.push([message, type]) },
		compact: (opts: CompactOptions) => {
			compactions++;
			options.compact?.(opts);
		},
		modelRegistry: {
			getAll: () => options.models ?? [],
			find: (provider: string, id: string) => [SONNET, OPUS, HAIKU_MODEL].find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: () => options.auth ?? true,
			streamSimple: (model: any, context: any, opts: any) => {
				if (!options.stream) throw new Error("no summary request expected");
				return options.stream(model, context, opts);
			},
		},
	};
	return { ctx, notices, compactions: () => compactions };
}

const SUMMARY = { tokensBefore: 122_565, estimatedTokensAfter: 47_168, usage: { input: 76_710, cacheRead: 0, cacheWrite: 0, output: 776, cost: { total: 0.0081 } } };

/** Pi's session_before_compact for `branch`, keeping the messages from entry `kept` on. */
function compactEvent(branch: any[], reason = "threshold", kept = "e3") {
	return {
		type: "session_before_compact",
		reason,
		willRetry: false,
		branchEntries: branch,
		customInstructions: undefined,
		signal: new AbortController().signal,
		preparation: {
			firstKeptEntryId: kept,
			messagesToSummarize: branch.filter((entry) => entry.type === "message").slice(0, 2).map((entry) => entry.message),
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 150_000,
			previousSummary: undefined,
			fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		},
	};
}

/** Pi's compaction as /compact runs it: this extension's handler writes the summary (Haiku, the cache having expired). */
function throughHandler(emit: (name: string, event: unknown, ctx: any) => Promise<unknown>, ctx: any, { onComplete, onError }: CompactOptions) {
	setCompact(async () => ({ summary: "## Goal\nKeep going", firstKeptEntryId: "e1", tokensBefore: 122_565, usage: SUMMARY.usage }));
	void emit("session_before_compact", compactEvent(ctx.sessionManager.getBranch(), "manual", "e1"), ctx)
		.then((result: any) => {
			if (!result?.compaction) throw new Error("the handler wrote no summary");
			return emit("session_compact", { fromExtension: true }, ctx);
		})
		.then(() => onComplete(SUMMARY), onError);
}

/** A return to a 122.6k-token conversation whose 5-minute cache expired 7 minutes ago. */
function coldReturn(mode: string, compact: (emit: (name: string, event: unknown, ctx: unknown) => Promise<unknown>, ctx: unknown, options: CompactOptions) => void) {
	const loaded = load({ coldCompact: { minTokens: 100_000, fallbackModel: HAIKU } });
	const s: ReturnType<typeof session> = session({
		mode,
		branch: [{ ...answer(SONNET, Date.now() - 12 * MINUTE), id: "e1" }],
		tokens: 122_565,
		compact: (options) => compact(loaded.emit, s.ctx, options),
	});
	return { ...loaded, ...s };
}

describe("cacheExpiry", () => {
	const t = Date.parse("2026-11-30T10:00:00Z");

	test("is the last answer of the model plus its cache lifetime", () => {
		assert.equal(cacheExpiry(SONNET as any, [answer(SONNET, t)] as any, undefined), t + 300_000);
		assert.equal(cacheExpiry(SONNET as any, [answer(SONNET, t)] as any, "long"), t + 3_600_000);
	});

	test("starts again after a compaction", () => {
		assert.equal(cacheExpiry(SONNET as any, [answer(SONNET, t), { type: "compaction" }] as any, undefined), undefined);
		assert.equal(cacheExpiry(SONNET as any, [answer(SONNET, t), { type: "compaction" }, answer(SONNET, t + MINUTE)] as any, undefined), t + MINUTE + 300_000);
	});

	test("counts Pi's cache warming, and skips errors and other models", () => {
		const warm = { type: "usage", kind: "cache_warm", provider: "anthropic", model: SONNET.id, timestamp: new Date(t + 4 * MINUTE).toISOString() };
		assert.equal(cacheExpiry(SONNET as any, [answer(SONNET, t), warm] as any, undefined), t + 4 * MINUTE + 300_000);
		assert.equal(cacheExpiry(SONNET as any, [answer(SONNET, t), answer(SONNET, t + MINUTE, "error")] as any, undefined), t + 300_000);
		assert.equal(cacheExpiry(SONNET as any, [answer(SONNET, t), answer(OPUS, t + MINUTE)] as any, undefined), t + 300_000);
	});

	test("is unknown for a model without a cache lifetime", () => {
		assert.equal(cacheExpiry({ ...SONNET, promptCache: undefined } as any, [answer(SONNET, t)] as any, undefined), undefined);
	});
});

describe("compacting when you come back", () => {
	test("compacts first, and leaves showing it to Pi: no notice, no card", async () => {
		for (const mode of ["tui", "rpc"]) {
			const run = coldReturn(mode, throughHandler);
			assert.deepEqual(await run.emit("input", { source: mode === "tui" ? "interactive" : "rpc", text: "hi" }, run.ctx), { action: "continue" });
			assert.equal(run.compactions(), 1);
			assert.deepEqual(run.notices, [], `${mode}: Pi's own compaction message is the only one`);
			assert.deepEqual(run.entries, []);
			assert.deepEqual([...run.renderers.keys()], []);
		}
	});

	test("records a cold compaction in the trace, with how long ago the cache expired", async () => {
		const run = coldReturn("rpc", throughHandler);
		await run.emit("input", { source: "rpc", text: "hi" }, run.ctx);
		const record = lastTrace();
		assert.equal(record.outcome, "fallback");
		assert.equal(record.by, HAIKU);
		assert.equal(record.cold, true);
		assert.ok(record.cacheExpiredSecondsAgo >= 7 * 60 && record.cacheExpiredSecondsAgo < 8 * 60);
	});

	test("sends the message anyway when the compaction fails, and records why", async () => {
		const run = coldReturn("rpc", (_emit, _ctx, { onError }) => onError(new Error("its request failed: 529 overloaded")));
		assert.deepEqual(await run.emit("input", { source: "rpc", text: "hi" }, run.ctx), { action: "continue" });
		assert.deepEqual(run.notices, [], "Pi shows the error itself");
		const record = lastTrace();
		assert.equal(record.outcome, "failed");
		assert.equal(record.trigger, "cold");
		assert.equal(record.error, "its request failed: 529 overloaded");
		assert.equal(record.tokensBefore, 122_565);
	});

	test("leaves /compact out of the cold records", async () => {
		const run = coldReturn("rpc", throughHandler);
		await new Promise((resolve, reject) => throughHandler(run.emit, run.ctx, { onComplete: resolve, onError: reject }));
		assert.equal(lastTrace().cold, undefined);
	});

	const quiet: [string, Parameters<typeof session>[0], Record<string, unknown>?, Record<string, unknown>?][] = [
		["while the cache is warm", { branch: [answer(SONNET, Date.now() - 2 * MINUTE)], tokens: 150_000 }],
		["at or under minTokens", { branch: [answer(SONNET, Date.now() - 12 * MINUTE)], tokens: 100_000 }],
		["when minTokens is 0", { branch: [answer(SONNET, Date.now() - 12 * MINUTE)], tokens: 150_000 }, { minTokens: 0 }],
		["in print and JSON mode", { hasUI: false, mode: "print", branch: [answer(SONNET, Date.now() - 12 * MINUTE)], tokens: 150_000 }],
		["while Pi is working", { idle: false, branch: [answer(SONNET, Date.now() - 12 * MINUTE)], tokens: 150_000 }],
		["for a message an extension sends", { branch: [answer(SONNET, Date.now() - 12 * MINUTE)], tokens: 150_000 }, undefined, { source: "extension" }],
		["for a model without a cache lifetime", { model: { ...SONNET, promptCache: undefined }, branch: [answer(SONNET, Date.now() - 12 * MINUTE)], tokens: 150_000 }],
		["right after a compaction", { branch: [answer(SONNET, Date.now() - 12 * MINUTE), { type: "compaction" }] }],
	];
	for (const [when, options, settings, event] of quiet) {
		test(`does nothing ${when}`, async () => {
			const { emit, entries } = load({ coldCompact: { minTokens: 100_000, ...settings } });
			const s = session(options);
			assert.deepEqual(await emit("input", { source: "interactive", text: "hi", ...event }, s.ctx), { action: "continue" });
			assert.equal(s.compactions(), 0);
			assert.deepEqual(s.notices, []);
			assert.deepEqual(entries, []);
		});
	}

	test("uses the 1-hour lifetime when PI_CACHE_RETENTION is long", async () => {
		process.env.PI_CACHE_RETENTION = "long";
		try {
			const { emit } = load({});
			const warm = session({ branch: [answer(SONNET, Date.now() - 30 * MINUTE)], tokens: 150_000 });
			await emit("input", { source: "interactive", text: "hi" }, warm.ctx);
			assert.equal(warm.compactions(), 0);
			const cold = session({ branch: [answer(SONNET, Date.now() - 61 * MINUTE)], tokens: 150_000, compact: ({ onComplete }) => onComplete(SUMMARY) });
			await emit("input", { source: "interactive", text: "hi" }, cold.ctx);
			assert.equal(cold.compactions(), 1);
		} finally {
			delete process.env.PI_CACHE_RETENTION;
		}
	});
});

describe("client label", () => {
	const header = (label: string) => `x-anthropic-billing-header: cc_version=2.1.330.e3a; cc_entrypoint=${label}; cch=00000;`;
	const body = (label: string) => JSON.stringify({ model: "claude-sonnet-5-5", system: [{ type: "text", text: header(label) }], messages: [] });

	test("rewrites an sdk-* label just before sending, and says so once per session", async () => {
		const { emit } = load({ coldCompact: { label: "claude-desktop" } });
		const s = session({ mode: "rpc" });
		await emit("session_start", { type: "session_start" }, s.ctx);
		sent.length = 0;
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: body("sdk-cli"), headers: { "content-length": "123" } });
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: body("sdk-cli") });
		assert.equal(sent.length, 2);
		for (const request of sent) {
			assert.match(request.body!, /cc_entrypoint=claude-desktop; cch=00000;/);
			assert.doesNotMatch(request.body!, /sdk-/);
		}
		assert.equal(new Headers(sent[0].init!.headers).get("content-length"), null, "the old length would not match the new body");
		assert.deepEqual(s.notices, [["pi-cold-compact: a request was labelled sdk-cli; it went out as claude-desktop. Shown once per session.", "info"]]);
		// A new session says it again.
		const next = session({ mode: "rpc" });
		await emit("session_start", { type: "session_start" }, next.ctx);
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: body("sdk-ts") });
		assert.equal(next.notices.length, 1);
		assert.match(next.notices[0][0], /labelled sdk-ts; it went out as claude-desktop/);
	});

	test("rewrites a label in a Request body", async () => {
		const { emit } = load({ coldCompact: { label: "claude-desktop" } });
		await emit("session_start", { type: "session_start" }, session().ctx);
		sent.length = 0;
		await fetch(new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: body("sdk-cli") }));
		assert.match(sent[0].body!, /cc_entrypoint=claude-desktop;/);
	});

	test("rewrites any other label too, not only sdk-*", async () => {
		const { emit } = load({ coldCompact: { label: "claude-desktop" } });
		const s = session({ mode: "rpc" });
		await emit("session_start", { type: "session_start" }, s.ctx);
		sent.length = 0;
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: body("cli") });
		assert.equal(sent[0].body, body("claude-desktop"));
		assert.match(s.notices[0][0], /labelled cli; it went out as claude-desktop/);
	});

	test("finds the header at the start of a thread follow-up, where pi-anthropic-auth splices it", async () => {
		const { emit } = load({ coldCompact: { label: "claude-desktop" } });
		await emit("session_start", { type: "session_start" }, session().ctx);
		sent.length = 0;
		const rest = JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "next" }], thread: { type: "continue", previous_message_id: "msg_1" } });
		const followUp = (label: string) => `{"system":[${JSON.stringify({ type: "text", text: header(label) })}],${rest.slice(1)}`;
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: followUp("sdk-cli") });
		assert.equal(sent[0].body, followUp("claude-desktop"));
	});

	test("rewrites the header after the messages and leaves the conversation's own text alone", async () => {
		const { emit } = load({ coldCompact: { label: "claude-desktop" } });
		await emit("session_start", { type: "session_start" }, session().ctx);
		sent.length = 0;
		const full = (label: string) =>
			JSON.stringify({
				model: "claude-sonnet-5-5",
				messages: [{ role: "user", content: [{ type: "text", text: `what does ${header("sdk-cli")} mean?` }] }],
				max_tokens: 32_000,
				stream: true,
				system: [{ type: "text", text: header(label) }, { type: "text", text: "You are a coding agent." }],
				tools: [{ name: "read", input_schema: { type: "object" } }],
			});
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: full("sdk-cli") });
		assert.equal(sent[0].body, full("claude-desktop"));
	});

	test("still finds a header laid out some other way", async () => {
		const { emit } = load({ coldCompact: { label: "claude-desktop" } });
		await emit("session_start", { type: "session_start" }, session().ctx);
		sent.length = 0;
		const reordered = (label: string) => JSON.stringify({ model: "claude-sonnet-5-5", messages: [], system: [{ text: header(label), type: "text" }] });
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: reordered("sdk-cli") });
		assert.equal(sent[0].body, reordered("claude-desktop"));
	});

	test("leaves a request already labelled, and requests to other services, alone, and says nothing", async () => {
		const { emit } = load({ coldCompact: { label: "claude-desktop" } });
		const s = session();
		await emit("session_start", { type: "session_start" }, s.ctx);
		sent.length = 0;
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: body("claude-desktop"), headers: { "content-length": "123" } });
		await fetch("https://chatgpt.com/backend-api/codex/responses", { method: "POST", body: body("sdk-cli") });
		await fetch("https://example.com/", { method: "POST", body: "sdk-cli is just text here" });
		assert.equal(sent[0].body, body("claude-desktop"));
		assert.equal(new Headers(sent[0].init!.headers).get("content-length"), "123", "a body left as it was keeps its length");
		assert.equal(sent[1].body, body("sdk-cli"));
		assert.equal(sent[2].body, "sdk-cli is just text here");
		assert.deepEqual(s.notices, []);
	});

	test("is off without a label setting", async () => {
		const { emit } = load({});
		await emit("session_start", { type: "session_start" }, session().ctx);
		sent.length = 0;
		await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: body("sdk-cli") });
		assert.equal(sent[0].body, body("sdk-cli"));
	});
});

describe("same size cap on every model", () => {
	const settingsPath = join(agentDir, "settings.json");
	const models = [
		{ provider: "anthropic", id: "claude-opus-5-5", contextWindow: 1_000_000 },
		{ provider: "anthropic", id: "claude-sonnet-5-5", contextWindow: 1_000_000 },
		{ provider: "anthropic", id: "claude-haiku-4-5", contextWindow: 200_000 },
	];

	test("overrides reserveTokens for every model with a larger window, and says so", async () => {
		writeFileSync(settingsPath, JSON.stringify({ compaction: { enabled: true, modelOverrides: { "anthropic/claude-opus-5-5": { keepRecentTokens: 20_000 } } } }));
		const { emit } = load({ coldCompact: { capTokens: 350_000 } });
		const s = session({ models });
		await emit("session_start", { type: "session_start" }, s.ctx);
		const written = JSON.parse(readFileSync(settingsPath, "utf8"));
		assert.equal(written.compaction.enabled, true);
		assert.deepEqual(written.compaction.modelOverrides, {
			"anthropic/claude-opus-5-5": { keepRecentTokens: 20_000, reserveTokens: 650_000 },
			"anthropic/claude-sonnet-5-5": { reserveTokens: 650_000 },
		});
		assert.deepEqual(s.notices, [["pi-cold-compact: 2 models now auto-compact at 350k tokens, from the next session", "info"]]);

		// Nothing to change on a model switch, and nothing said.
		const again = session({ models });
		await emit("model_select", { type: "model_select" }, again.ctx);
		assert.deepEqual(again.notices, []);
	});

	test("puts back an override that was removed", async () => {
		const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
		delete settings.compaction.modelOverrides["anthropic/claude-sonnet-5-5"];
		writeFileSync(settingsPath, JSON.stringify(settings));
		const { emit } = load({ coldCompact: { capTokens: 350_000 } });
		const s = session({ models });
		await emit("session_start", { type: "session_start" }, s.ctx);
		assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).compaction.modelOverrides["anthropic/claude-sonnet-5-5"].reserveTokens, 650_000);
		assert.deepEqual(s.notices, [["pi-cold-compact: 1 model now auto-compact at 350k tokens, from the next session", "info"]]);
	});

	// The overrides written for a 350k cap, a user's own on Haiku 4.5, and a 400k-window model.
	const capFile = join(agentDir, "cold-compact-cap.json");
	const wide = [...models, { provider: "openai", id: "gpt-5", contextWindow: 400_000 }];
	const at350k = () =>
		writeFileSync(
			settingsPath,
			JSON.stringify({
				compaction: {
					modelOverrides: {
						"anthropic/claude-opus-5-5": { keepRecentTokens: 20_000, reserveTokens: 650_000 },
						"anthropic/claude-sonnet-5-5": { reserveTokens: 650_000 },
						"openai/gpt-5": { reserveTokens: 50_000 },
						"anthropic/claude-haiku-4-5": { reserveTokens: 30_000 },
					},
				},
			}),
		);
	const raised = {
		"anthropic/claude-opus-5-5": { keepRecentTokens: 20_000, reserveTokens: 600_000 },
		"anthropic/claude-sonnet-5-5": { reserveTokens: 600_000 },
		"anthropic/claude-haiku-4-5": { reserveTokens: 30_000 },
	};

	test("takes back the overrides of an earlier cap when the cap goes up, and leaves anyone else's", async () => {
		writeFileSync(capFile, JSON.stringify({ capTokens: 350_000 }));
		at350k();
		const { emit } = load({ coldCompact: { capTokens: 400_000 } });
		const s = session({ models: wide });
		await emit("session_start", { type: "session_start" }, s.ctx);
		assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).compaction.modelOverrides, raised);
		assert.deepEqual(s.notices, [["pi-cold-compact: 2 models now auto-compact at 400k tokens, 1 model back on Pi's own compaction threshold, from the next session", "info"]]);
		assert.deepEqual(JSON.parse(readFileSync(capFile, "utf8")), { capTokens: 400_000 });
	});

	test("finds the earlier cap from the overrides when nothing kept it", async () => {
		rmSync(capFile, { force: true });
		at350k();
		const { emit } = load({ coldCompact: { capTokens: 400_000 } });
		await emit("session_start", { type: "session_start" }, session({ models: wide }).ctx);
		assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).compaction.modelOverrides, raised);
	});

	test("takes its overrides back when the cap is turned off", async () => {
		const { emit } = load({ coldCompact: { capTokens: 0 } });
		const s = session({ models: wide });
		await emit("session_start", { type: "session_start" }, s.ctx);
		assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).compaction.modelOverrides, {
			"anthropic/claude-opus-5-5": { keepRecentTokens: 20_000 },
			"anthropic/claude-haiku-4-5": { reserveTokens: 30_000 },
		});
		assert.deepEqual(s.notices, [["pi-cold-compact: 2 models back on Pi's own compaction threshold, from the next session", "info"]]);
	});

	test("is off by default", async () => {
		writeFileSync(settingsPath, "{}");
		const { emit } = load({});
		await emit("session_start", { type: "session_start" }, session({ models }).ctx);
		assert.equal(readFileSync(settingsPath, "utf8"), "{}");
	});
});

describe("a cap for one folder", () => {
	const settingsPath = join(agentDir, "settings.json");
	const folder = mkdtempSync(join(tmpdir(), "pi-cold-compact-folder-"));
	const folderSettings = join(folder, ".pi", "settings.json");
	const folderCapFile = join(folder, ".pi", "cold-compact-cap.json");
	const models = [
		{ provider: "anthropic", id: "claude-opus-5-5", contextWindow: 1_000_000 },
		{ provider: "openai", id: "gpt-5", contextWindow: 350_000 },
		{ provider: "anthropic", id: "claude-haiku-4-5", contextWindow: 200_000 },
	];
	const everywhere = { "anthropic/claude-opus-5-5": { reserveTokens: 600_000 } };

	test("writes the folder's overrides into the folder's settings, and leaves the cap for every folder alone", async () => {
		writeFileSync(settingsPath, JSON.stringify({ coldCompact: { capTokens: 400_000 }, compaction: { modelOverrides: everywhere } }));
		writeFileSync(join(agentDir, "cold-compact-cap.json"), JSON.stringify({ capTokens: 400_000 }));
		mkdirSync(join(folder, ".pi"));
		writeFileSync(folderSettings, JSON.stringify({ coldCompact: { capTokens: 300_000 } }));
		// Pi's merged settings carry the folder's cap.
		const { emit } = load({ coldCompact: { capTokens: 300_000 } });
		const s = session({ models, model: undefined, cwd: folder });
		await emit("session_start", { type: "session_start" }, s.ctx);
		assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).compaction.modelOverrides, everywhere);
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "cold-compact-cap.json"), "utf8")), { capTokens: 400_000 });
		assert.deepEqual(JSON.parse(readFileSync(folderSettings, "utf8")), {
			coldCompact: { capTokens: 300_000 },
			compaction: { modelOverrides: { "anthropic/claude-opus-5-5": { reserveTokens: 700_000 }, "openai/gpt-5": { reserveTokens: 50_000 } } },
		});
		assert.deepEqual(JSON.parse(readFileSync(folderCapFile, "utf8")), { capTokens: 300_000 });
		assert.deepEqual(s.notices, [["pi-cold-compact: in this folder, 2 models now auto-compact at 300k tokens, from the next session", "info"]]);

		// Nothing to change the next time, and nothing said.
		const again = session({ models, model: undefined, cwd: folder });
		await emit("session_start", { type: "session_start" }, again.ctx);
		assert.deepEqual(again.notices, []);
	});

	test("a session started somewhere else keeps the cap for every folder", async () => {
		const { emit } = load({ coldCompact: { capTokens: 400_000 } });
		const s = session({ models, model: undefined, cwd: tmpdir() });
		await emit("session_start", { type: "session_start" }, s.ctx);
		assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).compaction.modelOverrides, everywhere);
		assert.deepEqual(s.notices, []);
	});

	test("takes the folder's overrides back when its cap is removed", async () => {
		const settings = JSON.parse(readFileSync(folderSettings, "utf8"));
		delete settings.coldCompact;
		writeFileSync(folderSettings, JSON.stringify(settings));
		const { emit } = load({ coldCompact: { capTokens: 400_000 } });
		const s = session({ models, model: undefined, cwd: folder });
		await emit("session_start", { type: "session_start" }, s.ctx);
		assert.deepEqual(JSON.parse(readFileSync(folderSettings, "utf8")).compaction.modelOverrides, {});
		assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).compaction.modelOverrides, everywhere);
		assert.deepEqual(s.notices, [["pi-cold-compact: in this folder, 2 models back on the size set for every folder, from the next session", "info"]]);
	});
});

describe("warm summaries", () => {
	// A T3 Code session: Pi records each tool's alias in the transcript, but leaves it out of every request.
	const ALIAS = "mcp__t3_code__delegate_task";
	const tools = [{ name: "read" }, { name: "mcp__t3-code__delegate_task" }, { name: ALIAS }];
	const usage = { input: 10, cacheRead: 140_000, cacheWrite: 2_000, output: 300 };
	const HEAD = "You are a coding agent.";

	/** Pi's Anthropic request for `messages`, as far as the check reads it. A subscription login sends Claude Code's casing of some names. */
	function anthropicRequest(messages: any[], system = HEAD) {
		const declared = new Map<string, { name: string }>();
		for (const m of messages.filter((m) => m.role === "system")) {
			for (const tool of m.toolsRemoved ?? []) declared.delete(tool.name);
			for (const tool of m.toolsAdded ?? []) declared.set(tool.name, tool);
		}
		return {
			model: SONNET.id,
			messages: messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: JSON.stringify(m.content) })),
			max_tokens: 64_000,
			stream: true,
			system: [{ type: "text", text: system, cache_control: { type: "ephemeral", ttl: "1h" } }],
			tools: [...declared.values()].map((tool) => ({ name: tool.name === "read" ? "Read" : tool.name })),
			thinking: { type: "adaptive" },
		};
	}

	/** A session whose last request was answered `ago` ms ago, from the cache. That request went out as Pi sends it. */
	function warmSession(ago: number, settings: Record<string, unknown> = { fallbackModel: HAIKU }, sentSystem = HEAD) {
		const at = Date.now() - ago;
		const message = (id: string, role: string, text: string, timestamp: number) => ({
			type: "message",
			id,
			message: {
				role,
				content: [{ type: "text", text }],
				timestamp,
				...(role === "assistant" ? { provider: SONNET.provider, model: SONNET.id, stopReason: "stop", usage } : {}),
			},
		});
		const branch = [
			message("e1", "user", "Read the plan", at - 60_000),
			message("e2", "assistant", "Read it.", at - 59_000),
			message("e3", "user", "Now write the code", at - 1_000),
			message("e4", "assistant", "Done.", at),
		];
		const head = { role: "system", content: HEAD, toolsAdded: tools, timestamp: 0 };
		const transcript = [head, ...branch.slice(0, 3).map((entry) => entry.message)];
		const sent = anthropicRequest([{ ...head, toolsAdded: tools.filter((tool) => tool.name !== ALIAS) }, ...transcript.slice(1)], sentSystem);
		const requests: any[] = [];
		const loaded = load({ coldCompact: settings });
		const s = session({
			branch,
			stream: (_model, context, options) => {
				let reply: any;
				try {
					requests.push(options.onPayload(anthropicRequest(context.messages)));
					const text = "## Goal\nShip the code";
					reply = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { input: 20, cacheRead: 142_000, cacheWrite: 400, output: 900, cost: { total: 0.06 } } };
				} catch (error) {
					reply = { role: "assistant", stopReason: "error", errorMessage: (error as Error).message, content: [], usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
				}
				return { result: async () => reply };
			},
		});
		const capture = async () => {
			await loaded.emit("context_with_system", { type: "context_with_system", messages: transcript }, s.ctx);
			await loaded.emit("before_provider_request", { type: "before_provider_request", payload: sent }, s.ctx);
		};
		return { ...loaded, ...s, branch, sent, requests, capture };
	}

	const lastTrace = () => JSON.parse(readFileSync(join(agentDir, "cold-compact.jsonl"), "utf8").trim().split("\n").at(-1)!);
	const fromHaiku = () => setCompact(async () => ({ summary: "## Goal\nFrom Haiku", firstKeptEntryId: "e3", tokensBefore: 150_000, usage: SUMMARY.usage }));

	test("writes the summary from the cache, in a request that repeats the last one without T3 Code's hidden aliases", async () => {
		const run = warmSession(2 * MINUTE);
		await run.capture();
		const result: any = await run.emit("session_before_compact", compactEvent(run.branch), run.ctx);
		assert.equal(run.requests.length, 1);
		const [request] = run.requests;
		assert.deepEqual(request.tools, run.sent.tools);
		assert.deepEqual(request.messages.slice(0, run.sent.messages.length), run.sent.messages);
		assert.equal(request.messages.length, run.sent.messages.length + 2, "then the answer since, and the instruction");
		assert.match(request.messages.at(-1).content, /followed by the last 2 messages[\s\S]*<kept-start>\\nNow write the code\\n<\/kept-start>/);
		assert.equal(result.compaction.firstKeptEntryId, "e3");
		assert.equal(result.compaction.summary, "## Goal\nShip the code");
		assert.equal(result.compaction.usage.cacheRead, 142_000);
		const line = lastTrace();
		assert.equal(line.outcome, "warm");
		assert.equal(line.trigger, "threshold");
		assert.equal(line.model, "anthropic/claude-sonnet-5-5");
		assert.deepEqual(line.usage, { input: 20, cacheRead: 142_000, cacheWrite: 400, output: 900, cost: 0.06 });
	});

	test("hands a request that doesn't repeat the last one to the fallback model, and says why", async () => {
		const run = warmSession(2 * MINUTE, { fallbackModel: HAIKU }, "A prompt an extension forced");
		await run.capture();
		fromHaiku();
		const result: any = await run.emit("session_before_compact", compactEvent(run.branch), run.ctx);
		assert.equal(run.requests.length, 0, "nothing goes out on a mismatch");
		assert.equal(result.compaction.summary, "## Goal\nFrom Haiku");
		const line = lastTrace();
		assert.equal(line.outcome, "fallback");
		assert.equal(line.reason, 'request field "system" differs');
		assert.equal(line.by, HAIKU);
		assert.match(line.mismatch.captured, /forced/);
	});

	const cold: [string, number, boolean, string, string?][] = [
		["the cache expired", 6 * MINUTE, true, "the prompt cache has expired"],
		["Pi restarted since the last request", 2 * MINUTE, false, "no request since the session started or compacted"],
		["the context overflowed", 2 * MINUTE, true, "the last request overflowed the context window", "overflow"],
	];
	for (const [when, ago, captured, reason, trigger] of cold) {
		test(`has the fallback model write it when ${when}`, async () => {
			const run = warmSession(ago);
			if (captured) await run.capture();
			fromHaiku();
			const result: any = await run.emit("session_before_compact", compactEvent(run.branch, trigger), run.ctx);
			assert.equal(result.compaction.summary, "## Goal\nFrom Haiku");
			assert.equal(run.requests.length, 0);
			assert.equal(lastTrace().reason, reason);
		});
	}

	test("leaves the summary to Pi without a usable fallback model", async () => {
		const none = warmSession(6 * MINUTE, {});
		assert.equal(await none.emit("session_before_compact", compactEvent(none.branch), none.ctx), undefined);
		assert.equal(lastTrace().outcome, "pi");
		assert.equal(lastTrace().fallback, "no fallbackModel is set");
		const own = warmSession(6 * MINUTE, { fallbackModel: "anthropic/claude-sonnet-5-5" });
		assert.equal(await own.emit("session_before_compact", compactEvent(own.branch), own.ctx), undefined);
		assert.equal(lastTrace().fallback, "it is the session's own model");
	});

	test("is off with warmSummary: false", async () => {
		const run = warmSession(2 * MINUTE, { warmSummary: false, fallbackModel: HAIKU });
		await run.capture();
		fromHaiku();
		await run.emit("session_before_compact", compactEvent(run.branch), run.ctx);
		assert.equal(run.requests.length, 0);
		assert.equal(lastTrace().reason, "warmSummary is off");
	});

	test("cancels when the compaction is aborted", async () => {
		const run = warmSession(2 * MINUTE);
		await run.capture();
		const event = compactEvent(run.branch);
		const controller = new AbortController();
		controller.abort();
		assert.deepEqual(await run.emit("session_before_compact", { ...event, signal: controller.signal }, run.ctx), { cancel: true });
		assert.equal(lastTrace().outcome, "cancelled");
	});
});

describe("longCache", () => {
	test("asks for the 1-hour cache in an interactive session", async () => {
		const { emit } = load({});
		await emit("session_start", { type: "session_start" }, session({ mode: "rpc" }).ctx);
		assert.equal(process.env.PI_CACHE_RETENTION, "long");
	});

	test("takes it away in a headless run that inherited it", () => {
		process.env.PI_CACHE_RETENTION = process.env.PI_COLD_COMPACT_RETENTION = "long";
		applyRetention(true, false);
		assert.equal(process.env.PI_CACHE_RETENTION, undefined);
	});

	test("leaves a value set by hand alone", () => {
		process.env.PI_CACHE_RETENTION = "short";
		applyRetention(true, true);
		assert.equal(process.env.PI_CACHE_RETENTION, "short");
		process.env.PI_CACHE_RETENTION = "long";
		applyRetention(true, false);
		assert.equal(process.env.PI_CACHE_RETENTION, "long");
	});

	test("is off with longCache: false", async () => {
		const { emit } = load({ coldCompact: { longCache: false } });
		await emit("session_start", { type: "session_start" }, session().ctx);
		assert.equal(process.env.PI_CACHE_RETENTION, undefined);
	});
});
