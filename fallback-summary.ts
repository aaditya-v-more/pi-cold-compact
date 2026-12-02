// Whether the fallback model can write a summary of this session: Pi's own compaction, on another model, where the
// prompt cache can't be used.
//
// Ported from pi-cache-keeper 0.11.2 by Gabriel Voicu (MIT).
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertToLlm, serializeConversation, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { MIN_SUMMARY_TOKENS, summaryBudget } from "./warm-summary.ts";

/** `"provider/modelId"`, split at the first slash. Undefined: not a reference. */
export function parseModelRef(value: string): { provider: string; id: string } | undefined {
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) return undefined;
	return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

/**
 * How text is counted in tokens, high enough for dense text: a short ASCII word counts its length / 3 tokens (at least
 * 1); any other word (longer, or not ASCII: base64, hashes, minified code, CJK) one token per UTF-8 byte.
 */
const SHORT_WORD = 20;
/** Pi's summarizer prompt around the conversation, in tokens, rounded up. */
const PROMPT_TOKENS = 700;
const encoder = new TextEncoder();
const ASCII = /^[\x00-\x7f]*$/;

export function textTokens(text: string): number {
	let tokens = 0;
	for (const word of text.split(/\s+/)) {
		if (!word) continue;
		tokens += ASCII.test(word) && word.length <= SHORT_WORD ? Math.max(1, word.length / 3) : encoder.encode(word).length;
	}
	return Math.ceil(tokens);
}

const conversationTokens = (messages: AgentMessage[]) => textTokens(serializeConversation(convertToLlm(messages)));

/** The larger of the requests Pi's compact() sends for a preparation (two for a split turn), in tokens. */
export function fallbackNeedTokens(preparation: SessionBeforeCompactEvent["preparation"], customInstructions?: string): number {
	const { messagesToSummarize, turnPrefixMessages, isSplitTurn, previousSummary } = preparation;
	const focus = customInstructions ? textTokens(`\n\nAdditional focus: ${customInstructions}`) : 0;
	const splitTurn = isSplitTurn && turnPrefixMessages.length > 0;
	const requests: number[] = [];
	if (!splitTurn || messagesToSummarize.length > 0) {
		requests.push(conversationTokens(messagesToSummarize) + textTokens(previousSummary ?? "") + PROMPT_TOKENS + focus);
	}
	if (splitTurn) requests.push(conversationTokens(turnPrefixMessages) + PROMPT_TOKENS + focus);
	return Math.max(0, ...requests);
}

/** The output a model that can't turn thinking off adds for its lowest level (Pi's default thinking budgets). */
const THINKING_RESERVE: Record<string, number> = { off: 0, minimal: 1_024, low: 2_048, medium: 8_192, high: 16_384 };
export const thinkingReserve = (level: string): number => THINKING_RESERVE[level] ?? 16_384;

/**
 * Whether a model holds the summary request: a known window, and room beside the request for a summary of at least 16k
 * tokens (or the model's whole output limit, where that is smaller), less what thinking adds. `maxTokens` is the output
 * cap the request is sent with.
 */
export function fallbackFit(
	model: { contextWindow: number; maxTokens: number },
	need: number,
	reserve = 0,
): { fits: true; maxTokens: number } | { fits: false; why: string } {
	if (!(model.contextWindow > 0)) return { fits: false, why: "it declares no context window" };
	const least = model.maxTokens > 0 ? Math.min(MIN_SUMMARY_TOKENS, model.maxTokens) : MIN_SUMMARY_TOKENS;
	if (model.maxTokens > 0 && model.maxTokens - reserve < least) return { fits: false, why: "its output limit is too small" };
	const room = (summaryBudget(model, need) ?? 0) - reserve;
	if (room >= least) return { fits: true, maxTokens: room };
	return { fits: false, why: `it needs about ${need} tokens and its window is ${model.contextWindow}` };
}
