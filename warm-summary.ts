// The summary written from the warm prompt cache: the conversation exactly as the last request sent it, plus one
// instruction as the next turn. Anthropic reads nearly all of it from the cache, and the summary sees every tool result
// in full instead of Pi's 2,000-character excerpts.
//
// Ported from pi-cache-keeper 0.11.2 by Gabriel Voicu, itself based on pi-cached-compaction by Nico Bailon (both MIT),
// cut down to Anthropic's Messages API. One change: the tool declarations Pi hides from every request (T3 Code's tool
// aliases) are left out of the rebuilt request too, so it matches the cached one (withoutHiddenDeclarations).
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type Message } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	convertToLlm,
	sessionEntryToContextMessages,
	type FileOperations,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

export type Payload = Record<string, unknown>;

/** The last request the session sent on its own model: the transcript Pi built it from, and its body. */
export interface CapturedRequest {
	transcript: AgentMessage[];
	payload: Payload;
	provider: string;
	model: string;
}

/** Why the rebuilt request doesn't repeat the cached one, with the first bytes that differ. */
export interface PrefixMismatch {
	reason: string;
	captured?: string;
	rebuilt?: string;
}

/** The fewest output tokens a summary is given. */
export const MIN_SUMMARY_TOKENS = 16_000;
/** Room kept free in the window beside the prompt, as an estimate's error margin. */
const PROMPT_MARGIN_TOKENS = 4_000;
/** Entries that add nothing to what the model reads. */
const CONTEXT_FREE_ENTRY_TYPES = new Set(["custom", "label", "session_info", "usage", "thinking_level_change"]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Output tokens a summary request may use: the model's output limit, reduced so the prompt and the summary fit the
 * context window. Undefined when the model declares neither limit.
 */
export function summaryBudget(model: { contextWindow: number; maxTokens: number }, promptTokens: number): number | undefined {
	const cap = model.maxTokens > 0 ? model.maxTokens : Infinity;
	const room = model.contextWindow > 0 ? model.contextWindow - promptTokens - PROMPT_MARGIN_TOKENS : Infinity;
	const budget = Math.min(cap, room);
	return Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : undefined;
}

function sameMessage(a: AgentMessage, b: AgentMessage): boolean {
	// Pi stamps a custom message's entry when it saves it, which can be after it was sent.
	if (a.role === "custom" && b.role === "custom") return a.customType === b.customType && JSON.stringify(a.content) === JSON.stringify(b.content);
	if (a.role !== b.role || a.timestamp !== b.timestamp) return false;
	return a.role !== "toolResult" || b.role !== "toolResult" || a.toolCallId === b.toolCallId;
}

function entryMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") return entry.message;
	if (entry.type === "custom_message") return sessionEntryToContextMessages(entry)[0];
	return undefined;
}

/**
 * The messages saved on the branch after the last request's last message, or why the branch no longer continues that
 * request.
 */
export function trailingMessages(entries: SessionEntry[], transcript: AgentMessage[]): { messages: AgentMessage[] } | { reason: string } {
	const last = transcript.findLast((message) => message.role !== "system");
	const index = !last
		? -1
		: last.role === "custom"
			? entries.findIndex(
					(entry) => entry.type === "custom_message" && Date.parse(entry.timestamp) >= last.timestamp && sameMessage(sessionEntryToContextMessages(entry)[0], last),
				)
			: entries.findLastIndex((entry) => entry.type === "message" && sameMessage(entry.message, last));
	if (index === -1) return { reason: "its last message is no longer on this branch" };
	const messages: AgentMessage[] = [];
	for (const entry of entries.slice(index + 1)) {
		const message = entryMessage(entry);
		if (message) messages.push(message);
		else if (entry.type === "compaction" && transcript.some((m) => m.role === "compactionSummary" && m.timestamp === Date.parse(entry.timestamp))) continue;
		else if (!CONTEXT_FREE_ENTRY_TYPES.has(entry.type)) return { reason: `a ${entry.type} entry came after it` };
	}
	return { messages };
}

type Declared = { name: string };
type SystemMessage = AgentMessage & { role: "system"; toolsAdded?: Declared[]; toolsRemoved?: Declared[] };

/**
 * `messages` without the tool declarations the cached request left out. Pi records every active tool's declaration in
 * the transcript, then drops the ones a tool hides (`prepareLoadout`) from each request, after the context hooks have
 * run: T3 Code's `mcp__t3_code__*` aliases hide theirs this way. The transcript seen here still declares them, so a
 * request rebuilt from it would list tools the cached one never had, and never match it. A declaration is hidden when
 * its name appears nowhere in the cached request, in any case (a subscription login sends Claude Code's casing of some
 * names). They are left out as Pi leaves them out: from every system message, with an empty list dropped.
 */
export function withoutHiddenDeclarations(messages: AgentMessage[], payload: Payload): AgentMessage[] {
	const sent = JSON.stringify(payload).toLowerCase();
	const hidden = new Set<string>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const tool of (message as SystemMessage).toolsAdded ?? []) {
			if (!sent.includes(JSON.stringify(tool.name.toLowerCase()))) hidden.add(tool.name);
		}
	}
	if (hidden.size === 0) return messages;
	return messages.map((message) => {
		if (message.role !== "system") return message;
		const { toolsAdded, toolsRemoved, ...rest } = message as SystemMessage;
		if (!toolsAdded && !toolsRemoved) return message;
		const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
		const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
		return { ...rest, ...(added.length > 0 ? { toolsAdded: added } : {}), ...(removed.length > 0 ? { toolsRemoved: removed } : {}) } as AgentMessage;
	});
}

function canonical(value: unknown): string {
	// Pi moves the cache breakpoint to the newest message on every request.
	return JSON.stringify(value, (key, field) => (key === "cache_control" ? undefined : field)) ?? "undefined";
}

function difference(reason: string, captured: string, rebuilt: string): PrefixMismatch {
	let at = 0;
	while (at < captured.length && captured[at] === rebuilt[at]) at++;
	const from = Math.max(0, at - 40);
	return { reason, captured: captured.slice(from, at + 160), rebuilt: rebuilt.slice(from, at + 160) };
}

/** Why `rebuilt` doesn't repeat `captured` byte for byte up to its new messages, or undefined when it does. */
export function prefixMismatch(captured: Payload, rebuilt: Payload): PrefixMismatch | undefined {
	for (const field of new Set([...Object.keys(captured), ...Object.keys(rebuilt)])) {
		// The output limit is outside the cached prefix.
		if (field === "messages" || field === "max_tokens") continue;
		const [was, now] = [canonical(captured[field]), canonical(rebuilt[field])];
		if (was !== now) return difference(`request field "${field}" differs`, was, now);
	}
	const before = captured.messages;
	const after = rebuilt.messages;
	if (!Array.isArray(before) || !Array.isArray(after)) return { reason: 'a request has no "messages" array' };
	let end = before.length;
	// The effort marker trails the cache breakpoint, and the next request moves it after the new turns.
	while (end > 0 && isPlainObject(before[end - 1]) && (before[end - 1] as Payload).role === "system") end--;
	if (after.length <= end) return { reason: "the request is shorter than the cached one" };
	for (let index = 0; index < end; index++) {
		const [was, now] = [canonical(before[index]), canonical(after[index])];
		if (was !== now) return difference(`message ${index} differs`, was, now);
	}
	return undefined;
}

/**
 * The summary request's body: the one Pi built, with any field only the cached request has (an extension's
 * before_provider_request may add one) taken from it. Or why it doesn't repeat the cached request.
 */
export function summaryPayload(params: unknown, captured: Payload): { payload: Payload } | PrefixMismatch {
	if (!isPlainObject(params)) return { reason: "the provider payload is not an object" };
	const missing = Object.keys(captured).filter((field) => !(field in params));
	const payload = { ...params, ...Object.fromEntries(missing.map((field) => [field, captured[field]])) };
	return prefixMismatch(captured, payload) ?? { payload };
}

function messagePreview(message: Message): string | undefined {
	let text: string | undefined;
	if (message.role === "user") {
		text = contentText(message.content);
	} else if (message.role === "assistant") {
		text = message.content
			.flatMap((block) => (block.type === "text" ? [block.text] : block.type === "toolCall" ? [`[tool call: ${block.name} ${JSON.stringify(block.arguments)}]`] : []))
			.join("\n");
	}
	text = text?.trim();
	if (!text) return undefined;
	return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/** Where the messages Pi keeps start: the first kept message's text, which of the messages with that text it is, and how many are kept. */
export interface KeptStart {
	text: string;
	fromEnd: number;
	count: number;
}

export function keptStart(entries: SessionEntry[], firstKeptEntryId: string, conversation: AgentMessage[]): KeptStart | undefined {
	const projected = buildSessionProjection(entries).entries;
	const start = projected.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	if (start === -1) return undefined;
	const sent = conversation.filter((message) => convertToLlm([message]).length > 0);
	let at = -1;
	for (const message of projected.slice(start).flatMap((entry) => entry.messages)) {
		at = sent.findLastIndex((candidate) => sameMessage(candidate, message));
		if (at !== -1) break;
	}
	if (at === -1) return undefined;
	const previews = convertToLlm(sent.slice(at)).map(messagePreview);
	const text = previews[0];
	return text ? { text, fromEnd: previews.filter((preview) => preview === text).length, count: previews.length } : undefined;
}

export function summaryInstruction(kept: KeptStart, customInstructions: string | undefined): string {
	const repeated = kept.fromEnd > 1 ? ` Several kept messages begin with this text: it is number ${kept.fromEnd} of them, counting back from the end.` : "";
	const toolCalls = kept.text.includes("[tool call: ") ? " Tool calls are written as [tool call: name arguments]." : "";
	const focus = customInstructions?.trim() ? `\n\nAdditional focus: ${customInstructions.trim()}` : "";
	return `Stop working on the task and do not call any tools. Write a structured context checkpoint summary of the earlier part of the conversation above. Another LLM will continue the work from your summary, followed by the last ${kept.count} messages of the conversation, which stay in context verbatim.

The kept messages start with the message that begins with the text below.${repeated}${toolCalls}

<kept-start>
${kept.text}
</kept-start>

Summarize only the messages before it, as if the conversation ended right there. Done lists only work finished before it. Whatever happens from that message on, including its tool calls, their results, and later replies, has not happened as far as your summary knows: leave it out, or list it under Next Steps if it was already planned.

If the conversation starts with an earlier summary, fold it into the new one: keep its facts, move finished items to Done, and update Next Steps.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages. Reply with the summary only, and stop it right before the message that begins with the <kept-start> text.${focus}`;
}

/** A summary without the file lists Pi or the model added: what is checked for being empty. */
export function summaryBody(text: string): string {
	return text.replace(/<(read-files|modified-files)>[\s\S]*?<\/\1>/g, "").trim();
}

/** The summary with Pi's file lists. Pi carries them forward only from its own compactions, so the previous `details` are merged here. */
export function checkpointSummary(text: string, fileOps: FileOperations, previousDetails: unknown): { summary: string; readFiles: string[]; modifiedFiles: string[] } {
	const read = new Set(fileOps.read);
	const modified = new Set([...fileOps.written, ...fileOps.edited]);
	if (isPlainObject(previousDetails)) {
		const { readFiles, modifiedFiles } = previousDetails;
		if (Array.isArray(readFiles)) for (const file of readFiles) if (typeof file === "string") read.add(file);
		if (Array.isArray(modifiedFiles)) for (const file of modifiedFiles) if (typeof file === "string") modified.add(file);
	}
	const readFiles = [...read].filter((file) => !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();
	const sections = [
		summaryBody(text),
		readFiles.length > 0 ? `<read-files>\n${readFiles.join("\n")}\n</read-files>` : "",
		modifiedFiles.length > 0 ? `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>` : "",
	];
	return { summary: sections.filter(Boolean).join("\n\n"), readFiles, modifiedFiles };
}
