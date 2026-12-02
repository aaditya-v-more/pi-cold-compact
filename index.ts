// pi-cold-compact
//
// Keeps a long Pi conversation cheap around its prompt cache:
// - Compacting when you come back: if the cache expired and the conversation holds more than `minTokens`, it is
//   compacted before your message goes out, so that message writes a summary to the cache instead of everything.
// - Warm summaries: every compaction while the cache is warm (Pi's threshold, `/compact`) is written by the session's
//   own model from the cache: the conversation exactly as the last request sent it, plus one instruction. On Anthropic
//   nearly all of it is read from the cache, and the summary sees every tool result in full.
// - fallbackModel: where the cache can't be used (it expired, Pi restarted, or the request can't be proved to repeat
//   the last one), this model writes the summary with Pi's own compaction instead of the session's model.
// - longCache: interactive sessions ask for the 1-hour cache (PI_CACHE_RETENTION=long); headless runs keep 5 minutes.
// - capTokens: compact every model at this size, through a per-model reserveTokens override in settings.json.
// - label: the client label pi-anthropic-auth puts in Anthropic's billing header, rewritten just before a request is
//   sent. It is plain text there, outside the header's hashes, so the request stays valid.
//
// A cold compaction gets a notice while it runs and a card in the transcript once it is done (RPC clients such as
// T3 Code get a second notice instead). Every compaction this extension handles adds one line to
// ~/.pi/agent/cold-compact.jsonl: which path wrote the summary, and why the cache couldn't be used where it wasn't.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, contentText, type AssistantMessage, type ThinkingLevel, type Usage } from "@earendil-works/pi-ai";
import {
	compact,
	convertToLlm,
	getAgentDir,
	getLatestCompactionEntry,
	type CompactionResult,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { fallbackFit, fallbackNeedTokens, parseModelRef, thinkingReserve } from "./fallback-summary.ts";
import {
	checkpointSummary,
	isPlainObject,
	keptStart,
	MIN_SUMMARY_TOKENS,
	summaryBody,
	summaryBudget,
	summaryInstruction,
	summaryPayload,
	trailingMessages,
	withoutHiddenDeclarations,
	type CapturedRequest,
	type PrefixMismatch,
} from "./warm-summary.ts";

type Model = NonNullable<ExtensionContext["model"]>;
type Settings = { minTokens: number; capTokens: number; label: string; longCache: boolean; warmSummary: boolean; fallbackModel: string };
type CompactResult = { cancel?: boolean; compaction?: CompactionResult };

const DEFAULTS: Settings = { minTokens: 100_000, capTokens: 0, label: "", longCache: true, warmSummary: true, fallbackModel: "" };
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
/** Set beside PI_CACHE_RETENTION when this extension set it, so a value set by hand is told apart. */
const RETENTION_MARKER = "PI_COLD_COMPACT_RETENTION";
const LONG_CACHE_OWNER = Symbol.for("pi-cold-compact.long-cache-owner");
const PREFIX_MISMATCH = "pi-cold-compact: the summary request doesn't repeat the cached request";

function readSettings(pi: ExtensionAPI): Settings {
	const raw = (pi.getSettings() as { coldCompact?: Partial<Record<keyof Settings, unknown>> }).coldCompact ?? {};
	const count = (value: unknown, fallback: number) =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
	const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
	return {
		minTokens: count(raw.minTokens, DEFAULTS.minTokens),
		capTokens: count(raw.capTokens, DEFAULTS.capTokens),
		label: typeof raw.label === "string" ? raw.label.trim() : DEFAULTS.label,
		longCache: flag(raw.longCache, DEFAULTS.longCache),
		warmSummary: flag(raw.warmSummary, DEFAULTS.warmSummary),
		fallbackModel: typeof raw.fallbackModel === "string" ? raw.fallbackModel.trim() : DEFAULTS.fallbackModel,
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

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const modelRef = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

// The prompt cache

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

/** Whether the last answer on the branch, since the last compaction, read or wrote the prompt cache. */
function lastAnswerCached(branch: SessionEntry[]): boolean {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "compaction") return false;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (entry.message.stopReason === "error" || entry.message.stopReason === "aborted") continue;
		return entry.message.usage.cacheRead + entry.message.usage.cacheWrite > 0;
	}
	return false;
}

/**
 * Sets PI_CACHE_RETENTION=long in an interactive session (the terminal UI, and RPC clients such as T3 Code) and takes
 * it away in a headless run that inherited it from one (`pi -p`, JSON mode, subagent processes), which then keeps the
 * 5-minute cache. A value set by hand is left alone.
 */
export function applyRetention(long: boolean, interactive: boolean): void {
	const current = process.env.PI_CACHE_RETENTION;
	if (current !== undefined && process.env[RETENTION_MARKER] !== current) return;
	const host = globalThis as Record<symbol, unknown>;
	if (long && interactive) {
		process.env.PI_CACHE_RETENTION = process.env[RETENTION_MARKER] = "long";
		host[LONG_CACHE_OWNER] = true;
	} else if (interactive || !host[LONG_CACHE_OWNER]) {
		delete process.env.PI_CACHE_RETENTION;
		delete process.env[RETENTION_MARKER];
		host[LONG_CACHE_OWNER] = false;
	}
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

// Writing the summary

/** Why a reply is no summary, or undefined: anything but a normal stop, or no text once the file lists are taken out. */
function replyFailure(reply: AssistantMessage): string | undefined {
	if (reply.stopReason === "toolUse" || reply.content.some((block) => block.type === "toolCall")) return "the model called a tool instead of writing the summary";
	if (reply.stopReason === "length") return "the summary hit the output limit";
	if (reply.stopReason === "aborted") return "its request was aborted";
	if (reply.stopReason === "error") return `its request failed: ${reply.errorMessage ?? "unknown error"}`;
	if (reply.stopReason !== "stop") return `its request ended with ${reply.stopReason}`;
	if (!summaryBody(contentText(reply.content))) return "it returned no summary text";
	return undefined;
}

type Written = { result: CompactResult; usage?: Usage; by: string };
type NotWritten = { reason: string; mismatch?: PrefixMismatch };

function compaction(event: SessionBeforeCompactEvent, text: string, usage: Usage | undefined): CompactResult {
	const { preparation } = event;
	const checkpoint = checkpointSummary(text, preparation.fileOps, getLatestCompactionEntry(event.branchEntries)?.details);
	return {
		compaction: {
			summary: checkpoint.summary,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			usage,
			details: { readFiles: checkpoint.readFiles, modifiedFiles: checkpoint.modifiedFiles },
		},
	};
}

/**
 * The summary from the warm cache, on the session's model: the last request's conversation, the messages saved since,
 * and the instruction, checked to repeat the last request byte for byte before it leaves. Anthropic only.
 */
async function warmSummary(
	ctx: ExtensionContext,
	event: SessionBeforeCompactEvent,
	request: CapturedRequest | undefined,
	thinking: ThinkingLevel | "off",
): Promise<Written | NotWritten | "cancelled"> {
	const model = ctx.model;
	if (!request) return { reason: "no request since the session started or compacted" };
	if (!model || model.provider !== request.provider || model.id !== request.model) return { reason: "the model changed since the last request" };
	if (model.api !== "anthropic-messages") return { reason: `${model.api} requests are not supported` };
	const branch = event.branchEntries;
	const trailing = trailingMessages(branch, request.transcript);
	if ("reason" in trailing) return { reason: `the conversation changed since the last request: ${trailing.reason}` };
	const expiry = cacheExpiry(model, branch, process.env.PI_CACHE_RETENTION);
	if (expiry === undefined || !lastAnswerCached(branch)) return { reason: "the last request didn't use the prompt cache" };
	if (Date.now() >= expiry) return { reason: "the prompt cache has expired" };

	const { preparation } = event;
	const budget = summaryBudget(model, preparation.tokensBefore);
	if (budget !== undefined && budget < MIN_SUMMARY_TOKENS) {
		return { reason: `only ${formatTokens(budget)} tokens of the window are left for the summary` };
	}
	const conversation = withoutHiddenDeclarations([...request.transcript, ...trailing.messages], request.payload);
	const kept = keptStart(branch, preparation.firstKeptEntryId, conversation);
	if (!kept) return { reason: "no kept message has text to mark where the summary ends" };
	const instruction = { role: "user", content: [{ type: "text", text: summaryInstruction(kept, event.customInstructions) }], timestamp: Date.now() } as AgentMessage;

	let mismatch: PrefixMismatch | undefined;
	let reply: AssistantMessage;
	try {
		reply = await ctx.modelRegistry
			.streamSimple(model, { messages: convertToLlm([...conversation, instruction]) }, {
				// The session's level: the thinking settings are part of the cached prefix.
				reasoning: thinking === "off" ? undefined : thinking,
				maxTokens: budget ?? Math.floor(0.8 * preparation.settings.reserveTokens),
				sessionId: ctx.sessionManager.getSessionId(),
				signal: event.signal,
				onPayload: (params: unknown) => {
					const built = summaryPayload(params, request.payload);
					if ("reason" in built) {
						mismatch = built;
						throw new Error(PREFIX_MISMATCH);
					}
					return built.payload;
				},
			})
			.result();
	} catch (error) {
		if (event.signal.aborted) return "cancelled";
		return mismatch ? { reason: mismatch.reason, mismatch } : { reason: `the summary request failed: ${errorText(error)}` };
	}
	if (event.signal.aborted) return "cancelled";
	if (mismatch) return { reason: mismatch.reason, mismatch };
	const failure = replyFailure(reply);
	if (failure) return { reason: failure };
	return { result: compaction(event, contentText(reply.content), reply.usage), usage: reply.usage, by: modelRef(model) };
}

/**
 * The summary by the fallback model: Pi's own compaction on that model, beside the session (its model and thinking
 * level are not touched), with the model's lowest thinking level. Each reply is checked before Pi's summarizer sees it,
 * and after a failed one nothing more is sent.
 */
async function fallbackSummary(ctx: ExtensionContext, event: SessionBeforeCompactEvent, ref: string): Promise<Written | { skipped: string } | "cancelled"> {
	if (!ref) return { skipped: "no fallbackModel is set" };
	const parsed = parseModelRef(ref);
	if (!parsed) return { skipped: `${ref} is not a provider/model reference` };
	if (ctx.model?.provider === parsed.provider && ctx.model.id === parsed.id) return { skipped: "it is the session's own model" };
	const model = ctx.modelRegistry.find(parsed.provider, parsed.id);
	if (!model) return { skipped: "Pi doesn't list it" };
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) return { skipped: `Pi has no credentials for ${model.provider}` };
	const { preparation, signal, customInstructions } = event;
	const thinking = clampThinkingLevel(model, "off");
	const fit = fallbackFit(model, fallbackNeedTokens(preparation, customInstructions), thinkingReserve(thinking));
	if (!fit.fits) return { skipped: fit.why };

	let failure: string | undefined;
	const transport = ((target, context, options) => {
		if (failure) throw new Error(failure);
		const stream = ctx.modelRegistry.streamSimple(target, context, { ...options, maxTokens: Math.min(options?.maxTokens ?? Infinity, fit.maxTokens) });
		const checked = stream.result().then((reply) => {
			failure = replyFailure(reply);
			if (failure) throw new Error(failure);
			return reply;
		});
		checked.catch(() => {});
		return { result: () => checked };
	}) as StreamFn;
	let result: CompactionResult;
	try {
		result = await compact(preparation, model, undefined, undefined, customInstructions, signal, thinking, transport);
	} catch (error) {
		if (signal.aborted) return "cancelled";
		return { skipped: failure ?? `its request failed: ${errorText(error)}` };
	}
	if (signal.aborted) return "cancelled";
	if (!summaryBody(result.summary)) return { skipped: "it returned no summary text" };
	return { result: compaction(event, result.summary, result.usage), usage: result.usage, by: ref };
}

/** One line per compaction in ~/.pi/agent/cold-compact.jsonl. */
function trace(record: Record<string, unknown>): void {
	try {
		appendFileSync(join(getAgentDir(), "cold-compact.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
	} catch {
		// The record is only for reading later; a compaction never fails over it.
	}
}

const usageRecord = (usage: Usage | undefined) =>
	usage && { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, cost: usage.cost?.total };

// The card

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

// Same size cap on every model

type Overrides = Record<string, Record<string, unknown>>;
type Windowed = { provider: string; id: string; contextWindow: number };
/** The cap the overrides were last written for, beside settings.json. */
const CAP_FILE = "cold-compact-cap.json";

function writeJson(path: string, value: unknown): void {
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
	renameSync(tmp, path);
}

/**
 * The cap the overrides were last written for: an override this extension wrote puts its model's threshold exactly
 * there. Up to 0.4.0 it wasn't kept, so with the cap on it is the threshold most overrides put their model at.
 */
function lastCap(dir: string, overrides: Overrides, models: Windowed[], cap: number): number | undefined {
	try {
		const kept = JSON.parse(readFileSync(join(dir, CAP_FILE), "utf8")).capTokens;
		if (typeof kept === "number") return kept;
	} catch {
		// Not kept yet.
	}
	if (cap <= 0) return undefined;
	const counts = new Map<number, number>();
	for (const m of models) {
		const reserve = overrides[modelRef(m)]?.reserveTokens;
		if (typeof reserve !== "number" || reserve <= 0 || m.contextWindow <= reserve) continue;
		counts.set(m.contextWindow - reserve, (counts.get(m.contextWindow - reserve) ?? 0) + 1);
	}
	let found: [number, number] | undefined;
	for (const entry of counts) if (!found || entry[1] > found[1]) found = entry;
	return found?.[0];
}

/**
 * Gives every model with a larger window than `cap` the reserveTokens override that makes Pi compact it at `cap`, and
 * takes back the overrides written for an earlier cap that no longer apply (the cap went up past the model's window,
 * or is off): Pi's own threshold applies to those again. Overrides of anyone else's are left alone.
 */
export function syncCap(dir: string, models: Windowed[], cap: number): { capped: number; released: number } {
	const path = join(dir, "settings.json");
	const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
	settings.compaction ??= {};
	const overrides: Overrides = (settings.compaction.modelOverrides ??= {});
	const previous = lastCap(dir, overrides, models, cap);

	let capped = 0;
	let released = 0;
	const seen = new Set<string>();
	for (const m of models) {
		const key = modelRef(m);
		if (!m.contextWindow || seen.has(key)) continue;
		seen.add(key);
		const reserve = overrides[key]?.reserveTokens;
		if (cap > 0 && m.contextWindow > cap) {
			if (reserve === m.contextWindow - cap) continue;
			overrides[key] = { ...(overrides[key] ?? {}), reserveTokens: m.contextWindow - cap };
			capped++;
		} else if (previous !== undefined && previous > 0 && reserve === m.contextWindow - previous) {
			const { reserveTokens: _, ...rest } = overrides[key];
			if (Object.keys(rest).length > 0) overrides[key] = rest;
			else delete overrides[key];
			released++;
		}
	}
	if (capped + released > 0) writeJson(path, settings);
	if (previous !== cap && (cap > 0 || previous !== undefined)) writeJson(join(dir, CAP_FILE), { capTokens: cap });
	return { capped, released };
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

	// The last request on the session's model, for a warm summary: the transcript the context hooks saw, then its body.
	let pending: AgentMessage[] | undefined;
	let captured: CapturedRequest | undefined;
	pi.on("context_with_system", (event) => {
		pending = [...event.messages];
	});
	pi.on("before_provider_request", (event, ctx) => {
		const transcript = pending;
		pending = undefined;
		const model = ctx.model;
		if (!transcript || model?.api !== "anthropic-messages" || !isPlainObject(event.payload) || !Array.isArray(event.payload.messages)) return;
		captured = { transcript, payload: event.payload, provider: model.provider, model: model.id };
	});

	// Set while a cold compaction runs: who wrote the summary, and whether an extension did (session_compact).
	let running: { fromExtension?: boolean; by?: string } | undefined;
	pi.on("session_compact", (event) => {
		captured = undefined;
		if (running) running.fromExtension = event.fromExtension;
	});

	// Every compaction: from the warm cache where it can be proved to repeat the last request, else by the fallback
	// model, else Pi's own compaction on the session's model.
	pi.on("session_before_compact", async (event, ctx) => {
		const settings = readSettings(pi);
		const started = Date.now();
		const log = (outcome: string, details: Record<string, unknown>) =>
			trace({
				session: ctx.sessionManager.getSessionId(),
				trigger: event.reason,
				model: ctx.model && modelRef(ctx.model),
				tokensBefore: event.preparation.tokensBefore,
				outcome,
				...details,
				seconds: (Date.now() - started) / 1000,
			});

		let notWarm: NotWritten = { reason: "warmSummary is off" };
		if (settings.warmSummary) {
			const warm =
				event.reason === "overflow"
					? { reason: "the last request overflowed the context window" }
					: await warmSummary(ctx, event, captured, pi.getThinkingLevel());
			if (warm === "cancelled") {
				log("cancelled", {});
				return { cancel: true };
			}
			if ("result" in warm) {
				if (running) running.by = warm.by;
				log("warm", { usage: usageRecord(warm.usage) });
				return warm.result;
			}
			notWarm = warm;
		}
		const why = { reason: notWarm.reason, ...(notWarm.mismatch?.captured === undefined ? {} : { mismatch: { captured: notWarm.mismatch.captured, rebuilt: notWarm.mismatch.rebuilt } }) };
		const fallback = await fallbackSummary(ctx, event, settings.fallbackModel);
		if (fallback === "cancelled") {
			log("cancelled", why);
			return { cancel: true };
		}
		if ("result" in fallback) {
			if (running) running.by = fallback.by;
			log("fallback", { ...why, by: fallback.by, usage: usageRecord(fallback.usage) });
			return fallback.result;
		}
		log("pi", { ...why, fallback: fallback.skipped });
		return undefined;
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
		const run: { fromExtension?: boolean; by?: string } = {};
		running = run;
		const outcome = await new Promise<{ result?: CompactionResult; error?: Error }>((resolve) =>
			ctx.compact({ onComplete: (result) => resolve({ result }), onError: (error) => resolve({ error }) }),
		);
		running = undefined;

		const usage = outcome.result?.usage;
		const by = run.by ?? (run.fromExtension === false && ctx.model ? modelRef(ctx.model) : undefined);
		const card: ColdCompactCard = {
			expiredAgo,
			tokensBefore: outcome.result?.tokensBefore ?? tokens,
			tokensAfter: outcome.result?.estimatedTokensAfter,
			summarizer: outcome.result ? by : undefined,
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
		try {
			const models: Windowed[] = [...ctx.modelRegistry.getAll()];
			if (ctx.model) models.push(ctx.model);
			const { capped, released } = syncCap(getAgentDir(), models, capTokens);
			const count = (n: number) => (n === 1 ? "1 model" : `${n} models`);
			const said = [
				capped > 0 ? `${count(capped)} now auto-compact at ${formatTokens(capTokens)} tokens` : "",
				released > 0 ? `${count(released)} back on Pi's own compaction threshold` : "",
			].filter(Boolean);
			if (said.length > 0 && ctx.hasUI) ctx.ui.notify(`pi-cold-compact: ${said.join(", ")}, from the next session`, "info");
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`pi-cold-compact couldn't update the compaction overrides: ${(error as Error).message}`, "error");
		}
	};
	pi.on("session_start", (_event, ctx) => {
		pending = undefined;
		captured = undefined;
		const settings = readSettings(pi);
		applyRetention(settings.longCache, ctx.hasUI);
		setLabel(settings.label);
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
	pi.on("session_shutdown", () => {
		pending = undefined;
		captured = undefined;
	});
	pi.on("model_select", (_event, ctx) => syncCapAndReport(ctx));
}
