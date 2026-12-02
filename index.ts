// pi-cold-compact
//
// Compacts a conversation when you come back to it after its prompt cache has expired, if it holds
// more than `minTokens`. The message you send would otherwise write the whole conversation to the
// cache again; compacting first means it writes a summary instead. A session you never come back to
// costs nothing.
//
// Two smaller jobs, both off unless set:
// - capTokens: compact every model at this size. Pi's threshold is relative (the model's window minus
//   compaction.reserveTokens), so this writes a per-model reserveTokens override into settings.json for
//   every model with a larger window.
// - label: the client label pi-anthropic-auth puts in Anthropic's billing header. Any sdk-* label is
//   rewritten to this one just before a request is sent. It is plain text there, outside the header's
//   hashes, so the request stays valid.
//
// Everything it does is shown. A cold compaction gets a notice while it runs and a card in the
// transcript once it is done (RPC clients such as T3 Code get a second notice instead of the card).
// Changing the compaction overrides or a client label gets a notice too.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	getAgentDir,
	type CompactionResult,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

type Model = NonNullable<ExtensionContext["model"]>;
type Settings = { minTokens: number; capTokens: number; label: string };

const DEFAULTS: Settings = { minTokens: 100_000, capTokens: 0, label: "" };
// pi-anthropic-auth's billing block as JSON, first in `system`: a thread follow-up starts with it,
// any other request has it after its messages, so neither needs the conversation read.
const BILLING_BLOCK = '"system":[{"type":"text","text":"x-anthropic-billing-header: ';
const ENTRYPOINT = /(cc_entrypoint=)([^;"\\\s]*)/;
const ANY_ENTRYPOINT = /(x-anthropic-billing-header: [^"]*?cc_entrypoint=)([^;"\\\s]*)/g;
// Shared by every copy of this module in the process: a /reload loads a new copy, but fetch is wrapped once.
const GUARDED = Symbol.for("pi-cold-compact.label-guard");
const LABEL = Symbol.for("pi-cold-compact.label");
const LABEL_NOTICE = Symbol.for("pi-cold-compact.label-notice");
/** The custom entry type of the transcript card. Custom entries never reach the model. */
const CARD = "pi-cold-compact";

function readSettings(pi: ExtensionAPI): Settings {
	const raw = (pi.getSettings() as { coldCompact?: Partial<Record<keyof Settings, unknown>> }).coldCompact ?? {};
	const count = (value: unknown, fallback: number) =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
	return {
		minTokens: count(raw.minTokens, DEFAULTS.minTokens),
		capTokens: count(raw.capTokens, DEFAULTS.capTokens),
		label: typeof raw.label === "string" ? raw.label.trim() : DEFAULTS.label,
	};
}

function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

function formatAgo(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "less than a minute";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours >= 48) return `${Math.floor(hours / 24)} days`;
	return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

function formatCost(cost: number): string {
	if (cost >= 0.01) return `$${cost.toFixed(2)}`;
	return cost > 0 ? `$${cost.toFixed(4)}` : "$0";
}

// Compacting when you come back

/**
 * When the prompt cache of `model` expires: the last request that used it, plus the model's cache
 * lifetime for the retention in use, the same lookup as Pi's cache warming. For Anthropic that is
 * 5 minutes, or 1 hour with PI_CACHE_RETENTION=long. Undefined when the model has no known lifetime,
 * or nothing has used the cache since the last compaction.
 */
export function cacheExpiry(model: Model | undefined, branch: SessionEntry[], retention: string | undefined): number | undefined {
	const seconds = model?.promptCache?.[retention === "long" ? "long" : "short"];
	if (!model || !seconds) return undefined;
	let lastUse: number | undefined;
	for (const entry of branch) {
		if (entry.type === "compaction") {
			lastUse = undefined;
		} else if (
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.stopReason !== "error" &&
			entry.message.provider === model.provider &&
			entry.message.model === model.id
		) {
			lastUse = entry.message.timestamp; // Pi stamps an answer when its request goes out
		} else if (entry.type === "usage" && entry.kind === "cache_warm" && entry.provider === model.provider && entry.model === model.id) {
			lastUse = Date.parse(entry.timestamp); // Pi's cache warming refreshed it
		}
	}
	return lastUse === undefined ? undefined : lastUse + seconds * 1000;
}

/** The context size Pi reports, or the last answer's when Pi hasn't measured it in this process yet. */
function contextTokens(ctx: ExtensionContext): number | undefined {
	const measured = ctx.getContextUsage()?.tokens;
	if (typeof measured === "number") return measured;
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "compaction") return undefined;
		if (entry.type === "message" && entry.message.role === "assistant") {
			const u = entry.message.usage;
			return u ? u.input + u.cacheRead + u.cacheWrite + u.output : undefined;
		}
	}
	return undefined;
}

/** What one cold compaction did. Kept in the session as a custom entry, so it shows again on resume. */
export type ColdCompactCard = {
	/** How long before the compaction the prompt cache had expired, in milliseconds. */
	expiredAgo: number;
	tokensBefore: number;
	/** Pi's estimate of the context after the compaction. */
	tokensAfter?: number;
	/** The model that wrote the summary, as "provider/id", where it is known. */
	summarizer?: string;
	/** The summary request's usage: tokens in, tokens out, and its cost where Pi knows the price. */
	summary?: { input: number; output: number; cost?: number };
	seconds: number;
	/** Set when the compaction failed: the message then went out on the whole conversation. */
	error?: string;
};

function isCard(data: unknown): data is ColdCompactCard {
	const card = data as Partial<ColdCompactCard> | undefined;
	return !!card && typeof card.expiredAgo === "number" && typeof card.tokensBefore === "number" && typeof card.seconds === "number";
}

/** The card's two lines: what happened and when the cache expired, then the numbers. */
export function describeCard(card: ColdCompactCard): { title: string; detail: string; failed: boolean } {
	const expired = `the prompt cache expired ${formatAgo(card.expiredAgo)} ago`;
	if (card.error) {
		return {
			title: `Cold compact failed · ${expired}`,
			detail: `${card.error.replace(/\.$/, "")}. This message went out on the whole conversation (${formatTokens(card.tokensBefore)} tokens).`,
			failed: true,
		};
	}
	const parts = [`${formatTokens(card.tokensBefore)} → ${card.tokensAfter === undefined ? "?" : formatTokens(card.tokensAfter)} tokens`];
	if (card.summarizer) parts.push(`summary by ${card.summarizer}`);
	if (card.summary) {
		const cost = card.summary.cost === undefined ? "" : `, ${formatCost(card.summary.cost)}`;
		parts.push(`${formatTokens(card.summary.input)} in, ${formatTokens(card.summary.output)} out${cost}`);
	}
	parts.push(`${card.seconds.toFixed(1)} s`);
	return { title: `Cold compact · ${expired}`, detail: parts.join(" · "), failed: false };
}

/** The model that wrote the summary: pi-cache-keeper's fallback model when an extension wrote it, else the session's. */
function summarizer(pi: ExtensionAPI, ctx: ExtensionContext, fromExtension: boolean | undefined): string | undefined {
	if (fromExtension === undefined) return undefined;
	if (!fromExtension) return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const fallback = (pi.getSettings() as { cacheKeeper?: { fallbackCompactionModel?: unknown } }).cacheKeeper?.fallbackCompactionModel;
	return typeof fallback === "string" && fallback.includes("/") ? fallback : undefined;
}

// Same size cap on every model

function syncCap(ctx: ExtensionContext, cap: number): number {
	const path = join(getAgentDir(), "settings.json");
	const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
	settings.compaction ??= {};
	const overrides: Record<string, Record<string, unknown>> = (settings.compaction.modelOverrides ??= {});

	const models = [...ctx.modelRegistry.getAll()];
	if (ctx.model) models.push(ctx.model);

	let changed = 0;
	for (const m of models) {
		if (!m?.contextWindow || m.contextWindow <= cap) continue;
		const key = `${m.provider}/${m.id}`;
		const reserve = m.contextWindow - cap;
		if (overrides[key]?.reserveTokens === reserve) continue;
		overrides[key] = { ...(overrides[key] ?? {}), reserveTokens: reserve };
		changed++;
	}
	if (changed > 0) {
		const tmp = `${path}.tmp-${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
		renameSync(tmp, path);
	}
	return changed;
}

// Client label

type Shared = typeof globalThis & { [LABEL]?: string; [LABEL_NOTICE]?: (from: string, to: string) => void };

function setLabel(label: string): void {
	(globalThis as Shared)[LABEL] = label;
	if (label) guardLabels();
}

function guardLabels(): void {
	const inner = globalThis.fetch as (typeof fetch & { [GUARDED]?: true }) | undefined;
	if (!inner || inner[GUARDED]) return;
	const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const label = (globalThis as Shared)[LABEL];
		if (!label || !toMessagesApi(input)) return inner(input, init);
		if (typeof init?.body === "string") {
			const body = relabel(init.body, label);
			if (body !== init.body) {
				const headers = new Headers(init.headers);
				headers.delete("content-length");
				init = { ...init, body, headers };
			}
		} else if (init?.body == null && input instanceof Request && input.body) {
			const text = await input.clone().text();
			const body = relabel(text, label);
			if (body !== text) {
				const headers = new Headers(input.headers);
				headers.delete("content-length");
				input = new Request(input, { body, headers });
			}
		}
		return inner(input, init);
	};
	(guarded as typeof guarded & { [GUARDED]?: true })[GUARDED] = true;
	globalThis.fetch = guarded as typeof fetch;
}

/** Only a Messages API request carries a billing header; the rest are never read. */
function toMessagesApi(input: RequestInfo | URL): boolean {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	return url.includes("/v1/messages");
}

/** `body` with its billing header's entrypoint set to `label`, or `body` itself when it already is. */
function relabel(body: string, label: string): string {
	const said = (from: string) => (globalThis as Shared)[LABEL_NOTICE]?.(from, label);
	const at = body.startsWith(BILLING_BLOCK, 1) ? 1 : body.lastIndexOf(BILLING_BLOCK);
	if (at >= 0) {
		const start = at + BILLING_BLOCK.length;
		const end = body.indexOf('"', start);
		const found = end < 0 ? null : ENTRYPOINT.exec(body.slice(start, end));
		if (found) {
			if (found[2] === label) return body;
			said(found[2]);
			const from = start + found.index + found[1].length;
			return body.slice(0, from) + label + body.slice(from + found[2].length);
		}
	}
	// A header laid out some other way is still found, by reading the whole body.
	return body.replace(ANY_ENTRYPOINT, (match, head: string, from: string) => {
		if (from === label) return match;
		said(from);
		return `${head}${label}`;
	});
}

export default function (pi: ExtensionAPI) {
	try {
		setLabel(readSettings(pi).label);
	} catch {
		// Settings not readable yet: session_start sets it before any request.
	}

	pi.registerEntryRenderer<ColdCompactCard>(CARD, (entry, _options, theme) => {
		if (!isCard(entry.data)) return undefined;
		const { title, detail, failed } = describeCard(entry.data);
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(theme.fg(failed ? "warning" : "accent", theme.bold(`❄ ${title}`)), 0, 0));
		box.addChild(new Text(theme.fg(failed ? "warning" : "muted", detail), 0, 0));
		return box;
	});

	// Set while this extension's compaction runs: session_compact says whether an extension wrote the summary.
	let running: { fromExtension?: boolean } | undefined;
	pi.on("session_compact", (event) => {
		if (running) running.fromExtension = event.fromExtension;
	});

	// Only interactive sessions (the terminal UI, and RPC clients such as T3 Code) compact first. A
	// headless run is a script or a subagent, and runs on the 5-minute cache, so it would misjudge a
	// conversation cached for an hour.
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension" || !ctx.hasUI || !ctx.isIdle()) return { action: "continue" };
		const { minTokens } = readSettings(pi);
		if (minTokens <= 0) return { action: "continue" };
		const expiry = cacheExpiry(ctx.model, ctx.sessionManager.getBranch(), process.env.PI_CACHE_RETENTION);
		if (expiry === undefined || Date.now() < expiry) return { action: "continue" };
		const tokens = contextTokens(ctx);
		if (tokens === undefined || tokens <= minTokens) return { action: "continue" };

		const expiredAgo = Date.now() - expiry;
		ctx.ui.notify(
			`❄ The prompt cache expired ${formatAgo(expiredAgo)} ago: compacting ${formatTokens(tokens)} tokens before your message goes out…`,
			"info",
		);
		const started = Date.now();
		running = {};
		const outcome = await new Promise<{ result?: CompactionResult; error?: Error }>((resolve) =>
			ctx.compact({ onComplete: (result) => resolve({ result }), onError: (error) => resolve({ error }) }),
		);
		const fromExtension = running.fromExtension;
		running = undefined;

		const usage = outcome.result?.usage;
		const card: ColdCompactCard = {
			expiredAgo,
			tokensBefore: outcome.result?.tokensBefore ?? tokens,
			tokensAfter: outcome.result?.estimatedTokensAfter,
			summarizer: outcome.result ? summarizer(pi, ctx, fromExtension) : undefined,
			summary: usage ? { input: usage.input + usage.cacheRead + usage.cacheWrite, output: usage.output, cost: usage.cost?.total } : undefined,
			seconds: (Date.now() - started) / 1000,
			error: outcome.error ? outcome.error.message || String(outcome.error) : undefined,
		};
		// The card stays in the session (custom entries never reach the model). The terminal UI draws it;
		// other clients get it as a notice. Never hold the message back: without the compaction it still
		// goes out, on the whole conversation.
		pi.appendEntry(CARD, card);
		if (ctx.mode !== "tui") {
			const { title, detail, failed } = describeCard(card);
			ctx.ui.notify(`❄ ${title} · ${detail}`, failed ? "warning" : "info");
		}
		return { action: "continue" };
	});

	const syncCapAndReport = (ctx: ExtensionContext) => {
		const { capTokens } = readSettings(pi);
		if (capTokens <= 0) return;
		try {
			const changed = syncCap(ctx, capTokens);
			if (changed > 0 && ctx.hasUI) {
				const models = changed === 1 ? "1 model" : `${changed} models`;
				ctx.ui.notify(`pi-cold-compact: ${models} now auto-compact at ${formatTokens(capTokens)} tokens, from the next session`, "info");
			}
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`pi-cold-compact couldn't update the compaction overrides: ${(error as Error).message}`, "error");
		}
	};
	pi.on("session_start", (_event, ctx) => {
		setLabel(readSettings(pi).label);
		// A rewritten label is shown once per session and label, when the session has a UI.
		const told = new Set<string>();
		(globalThis as Shared)[LABEL_NOTICE] = (from, to) => {
			if (told.has(from) || !ctx.hasUI) return;
			told.add(from);
			try {
				ctx.ui.notify(`pi-cold-compact: a request was labelled ${from}; it went out as ${to}. Shown once per session.`, "info");
			} catch {
				// The session was replaced while the request was in flight.
			}
		};
		syncCapAndReport(ctx);
	});
	pi.on("model_select", (_event, ctx) => syncCapAndReport(ctx));
}
