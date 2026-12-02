// Every job of the extension, against a stand-in Pi: node --import ./test/register.mjs --test test/*.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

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

const { default: extension, cacheExpiry, describeCard } = await import("../index.ts");

const MINUTE = 60_000;
const SONNET = { provider: "anthropic", id: "claude-sonnet-5-5", contextWindow: 1_000_000, promptCache: { short: 300, long: 3600 } };
const OPUS = { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 1_000_000, promptCache: { short: 300, long: 3600 } };
const HAIKU = "anthropic/claude-haiku-5-5";
const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };

function answer(model: typeof SONNET, at: number, stopReason = "stop") {
	return {
		type: "message",
		message: { role: "assistant", provider: model.provider, model: model.id, stopReason, timestamp: at, usage: { input: 10, cacheRead: 150_000, cacheWrite: 0, output: 100 } },
	};
}

type Handler = (event: unknown, ctx: unknown) => unknown;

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
} = {}) {
	const notices: [string, string][] = [];
	let compactions = 0;
	const ctx = {
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		isIdle: () => options.idle ?? true,
		model: "model" in options ? options.model : SONNET,
		sessionManager: { getBranch: () => options.branch ?? [] },
		getContextUsage: () => (options.tokens === undefined ? undefined : { tokens: options.tokens, contextWindow: 1_000_000, percent: null }),
		ui: { notify: (message: string, type: string) => notices.push([message, type]) },
		compact: (opts: CompactOptions) => {
			compactions++;
			options.compact?.(opts);
		},
		modelRegistry: { getAll: () => options.models ?? [] },
	};
	return { ctx, notices, compactions: () => compactions };
}

const SUMMARY = { tokensBefore: 122_565, estimatedTokensAfter: 47_168, usage: { input: 76_710, cacheRead: 0, cacheWrite: 0, output: 776, cost: { total: 0.0081 } } };

/** A return to a 122.6k-token conversation whose 5-minute cache expired 7 minutes ago. */
function coldReturn(mode: string, compact: (emit: (name: string, event: unknown, ctx: unknown) => Promise<unknown>, ctx: unknown, options: CompactOptions) => void) {
	const loaded = load({ coldCompact: { minTokens: 100_000 }, cacheKeeper: { fallbackCompactionModel: HAIKU } });
	const s: ReturnType<typeof session> = session({
		mode,
		branch: [answer(SONNET, Date.now() - 12 * MINUTE)],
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
	test("compacts first, tells you while it runs, and leaves a card in the terminal transcript", async () => {
		const run = coldReturn("tui", (emit, ctx, { onComplete }) => {
			void emit("session_compact", { fromExtension: true }, ctx).then(() => onComplete(SUMMARY));
		});
		assert.deepEqual(await run.emit("input", { source: "interactive", text: "hi" }, run.ctx), { action: "continue" });
		assert.equal(run.compactions(), 1);
		assert.equal(run.notices.length, 1, "the terminal gets the notice while it runs, and the card afterwards");
		assert.match(run.notices[0][0], /^❄ The prompt cache expired 7 min ago: compacting 123k tokens before your message goes out…$/);
		assert.equal(run.notices[0][1], "info");
		assert.equal(run.entries.length, 1);
		assert.equal(run.entries[0].customType, "pi-cold-compact");
		const card = run.entries[0].data;
		assert.equal(card.tokensBefore, 122_565);
		assert.equal(card.tokensAfter, 47_168);
		assert.equal(card.summarizer, HAIKU);
		assert.deepEqual(card.summary, { input: 76_710, output: 776, cost: 0.0081 });
		assert.equal(card.error, undefined);
		assert.ok(card.expiredAgo >= 7 * MINUTE && card.expiredAgo < 8 * MINUTE);
	});

	test("draws the card in the transcript", async () => {
		const run = coldReturn("tui", (emit, ctx, { onComplete }) => {
			void emit("session_compact", { fromExtension: true }, ctx).then(() => onComplete(SUMMARY));
		});
		await run.emit("input", { source: "interactive", text: "hi" }, run.ctx);
		const box = run.renderers.get("pi-cold-compact")!({ data: run.entries[0].data }, { expanded: false }, theme);
		const [title, detail] = box.children.map((child: { text: string }) => child.text);
		assert.equal(title, "❄ Cold compact · the prompt cache expired 7 min ago");
		assert.match(detail, /^123k → 47k tokens · summary by anthropic\/claude-haiku-5-5 · 77k in, 776 out, \$0\.0081 · \d+\.\d s$/);
		assert.equal(run.renderers.get("pi-cold-compact")!({ data: { junk: true } }, { expanded: false }, theme), undefined);
	});

	test("tells RPC clients such as T3 Code the result as a second notice", async () => {
		const run = coldReturn("rpc", (emit, ctx, { onComplete }) => {
			void emit("session_compact", { fromExtension: true }, ctx).then(() => onComplete(SUMMARY));
		});
		await run.emit("input", { source: "rpc", text: "hi" }, run.ctx);
		assert.equal(run.notices.length, 2);
		assert.match(run.notices[1][0], /^❄ Cold compact · the prompt cache expired 7 min ago · 123k → 47k tokens · summary by anthropic\/claude-haiku-5-5 · 77k in, 776 out, \$0\.0081 · \d+\.\d s$/);
		assert.equal(run.notices[1][1], "info");
		assert.equal(run.entries.length, 1, "the card is kept in the session for when it is opened in the terminal");
	});

	test("names the session's model when Pi wrote the summary itself", async () => {
		const run = coldReturn("rpc", (emit, ctx, { onComplete }) => {
			void emit("session_compact", { fromExtension: false }, ctx).then(() => onComplete(SUMMARY));
		});
		await run.emit("input", { source: "rpc", text: "hi" }, run.ctx);
		assert.equal(run.entries[0].data.summarizer, "anthropic/claude-sonnet-5-5");
	});

	test("sends the message anyway when the compaction fails, and says so", async () => {
		const run = coldReturn("rpc", (_emit, _ctx, { onError }) => onError(new Error("its request failed: 529 overloaded")));
		assert.deepEqual(await run.emit("input", { source: "rpc", text: "hi" }, run.ctx), { action: "continue" });
		assert.equal(run.notices.length, 2);
		assert.equal(run.notices[1][1], "warning");
		assert.match(run.notices[1][0], /^❄ Cold compact failed · the prompt cache expired 7 min ago · its request failed: 529 overloaded\. This message went out on the whole conversation \(123k tokens\)\.$/);
		assert.equal(run.entries[0].data.error, "its request failed: 529 overloaded");
		const box = run.renderers.get("pi-cold-compact")!({ data: run.entries[0].data }, { expanded: false }, theme);
		assert.equal(box.children[0].text, "❄ Cold compact failed · the prompt cache expired 7 min ago");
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
			assert.match(cold.notices[0][0], /expired 1 min ago/);
		} finally {
			delete process.env.PI_CACHE_RETENTION;
		}
	});
});

describe("describeCard", () => {
	test("says what it knows", () => {
		assert.deepEqual(describeCard({ expiredAgo: 90 * MINUTE, tokensBefore: 350_000, seconds: 4.04 }), {
			title: "Cold compact · the prompt cache expired 1 h 30 min ago",
			detail: "350k → ? tokens · 4.0 s",
			failed: false,
		});
		assert.match(describeCard({ expiredAgo: 120 * MINUTE, tokensBefore: 1, seconds: 1 }).title, /expired 2 h ago$/);
		assert.match(describeCard({ expiredAgo: 3 * 24 * 60 * MINUTE, tokensBefore: 1, seconds: 1 }).title, /expired 3 days ago$/);
		assert.match(describeCard({ expiredAgo: 20_000, tokensBefore: 1, seconds: 1 }).title, /expired less than a minute ago$/);
		assert.match(describeCard({ expiredAgo: 0, tokensBefore: 1_200_000, tokensAfter: 40_000, seconds: 1 }).detail, /^1\.2M → 40k tokens/);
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

	test("is off by default", async () => {
		writeFileSync(settingsPath, "{}");
		const { emit } = load({});
		await emit("session_start", { type: "session_start" }, session({ models }).ctx);
		assert.equal(readFileSync(settingsPath, "utf8"), "{}");
	});
});
