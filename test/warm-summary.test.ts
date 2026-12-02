// The pieces of a warm summary and of the fallback model's fit, on their own.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const { checkpointSummary, prefixMismatch, summaryBudget, summaryPayload, trailingMessages, withoutHiddenDeclarations } = await import("../warm-summary.ts");
const { fallbackFit, parseModelRef } = await import("../fallback-summary.ts");

const tool = (name: string) => ({ name, description: name, parameters: { type: "object" } });

describe("withoutHiddenDeclarations", () => {
	// T3 Code's alias of each of its tools hides its own declaration: Pi records it in the transcript, but no request
	// carries it. A subscription login sends some names in Claude Code's casing.
	const payload = { tools: [{ name: "Read" }, { name: "mcp__t3-code__delegate_task" }], messages: [] };
	const system = {
		role: "system",
		content: "You are a coding agent.",
		toolsAdded: [tool("read"), tool("mcp__t3-code__delegate_task"), tool("mcp__t3_code__delegate_task")],
		timestamp: 0,
	};

	test("leaves out the declarations no request carries, as Pi does", () => {
		const later = { role: "system", content: "", toolsAdded: [tool("mcp__t3_code__task_status")], toolsRemoved: [tool("read")], timestamp: 5 };
		const user = { role: "user", content: "hi", timestamp: 1 };
		const result = withoutHiddenDeclarations([system, user, later] as any, payload);
		assert.deepEqual(
			(result[0] as any).toolsAdded.map((t: { name: string }) => t.name),
			["read", "mcp__t3-code__delegate_task"],
		);
		assert.equal(result[1], user);
		assert.deepEqual(result[2], { role: "system", content: "", toolsRemoved: [tool("read")], timestamp: 5 }, "an empty list is dropped");
	});

	test("returns the messages as they are when nothing is hidden", () => {
		const messages = [{ ...system, toolsAdded: [tool("read")] }];
		assert.equal(withoutHiddenDeclarations(messages as any, payload), messages);
	});

	test("counts only a whole name as sent", () => {
		const quoted = { tools: [{ name: "read" }], messages: [{ role: "user", content: 'call "mcp__t3_code__delegate_task" now' }] };
		const result = withoutHiddenDeclarations([{ ...system, toolsAdded: [tool("read"), tool("mcp__t3_code__delegate_task")] }] as any, quoted);
		assert.deepEqual((result[0] as any).toolsAdded.map((t: { name: string }) => t.name), ["read"]);
	});
});

describe("summaryPayload", () => {
	const captured = {
		model: "claude-opus-5-5",
		messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }],
		max_tokens: 64_000,
		stream: true,
		system: [{ type: "text", text: "prompt", cache_control: { type: "ephemeral", ttl: "1h" } }],
		tools: [{ name: "Read" }],
		metadata: { user_id: "u" },
	};
	const rebuilt = (changes: Record<string, unknown> = {}) => ({
		model: "claude-opus-5-5",
		messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "summarize" }],
		max_tokens: 128_000,
		stream: true,
		system: [{ type: "text", text: "prompt" }],
		tools: [{ name: "Read" }],
		...changes,
	});

	test("keeps a request that repeats the cached one, cache markers and output limit aside, and fills in what only the cached one has", () => {
		const built = summaryPayload(rebuilt(), captured);
		assert.ok("payload" in built);
		assert.deepEqual(built.payload.metadata, { user_id: "u" });
		assert.equal(built.payload.max_tokens, 128_000);
	});

	test("says which field or message differs", () => {
		const tools = summaryPayload(rebuilt({ tools: [{ name: "Read" }, { name: "mcp__t3_code__delegate_task" }] }), captured);
		assert.ok("reason" in tools);
		assert.equal(tools.reason, 'request field "tools" differs');
		assert.match(tools.rebuilt!, /mcp__t3_code__delegate_task/);
		const message = summaryPayload(rebuilt({ messages: [{ role: "user", content: "x" }, { role: "assistant", content: "b" }, { role: "user", content: "s" }] }), captured);
		assert.ok("reason" in message);
		assert.equal(message.reason, "message 0 differs");
		const short = summaryPayload(rebuilt({ messages: captured.messages }), captured);
		assert.ok("reason" in short);
		assert.equal(short.reason, "the request is shorter than the cached one");
	});

	test("skips the effort marker that trails the cached messages", () => {
		const withEffort = { ...captured, messages: [...captured.messages, { role: "system", content: "effort: max" }] };
		assert.equal(prefixMismatch(withEffort, rebuilt({ metadata: { user_id: "u" } })), undefined);
	});
});

describe("trailingMessages", () => {
	const user = { role: "user", content: "a", timestamp: 1 };
	const answer = { role: "assistant", content: [], timestamp: 2 };
	const next = { role: "user", content: "b", timestamp: 3 };
	const entries = [
		{ type: "message", message: user },
		{ type: "message", message: answer },
		{ type: "custom", customType: "card" },
		{ type: "message", message: next },
	];

	test("is what was saved after the last request's last message", () => {
		assert.deepEqual(trailingMessages(entries as any, [user, answer] as any), { messages: [next] });
		assert.deepEqual(trailingMessages(entries as any, [user] as any), { messages: [answer, next] });
	});

	test("says why the branch no longer continues the request", () => {
		assert.deepEqual(trailingMessages(entries as any, [{ role: "user", content: "z", timestamp: 9 }] as any), { reason: "its last message is no longer on this branch" });
		const switched = [...entries, { type: "model_change" }];
		assert.deepEqual(trailingMessages(switched as any, [user] as any), { reason: "a model_change entry came after it" });
	});
});

describe("checkpointSummary", () => {
	test("adds the file lists, with the previous compaction's", () => {
		const { summary, readFiles, modifiedFiles } = checkpointSummary(
			"## Goal\nShip it\n<read-files>\nold\n</read-files>",
			{ read: new Set(["a.ts", "b.ts"]), written: new Set(["b.ts"]), edited: new Set() } as any,
			{ readFiles: ["c.ts"], modifiedFiles: ["d.ts"] },
		);
		assert.deepEqual(readFiles, ["a.ts", "c.ts"]);
		assert.deepEqual(modifiedFiles, ["b.ts", "d.ts"]);
		assert.equal(summary, "## Goal\nShip it\n\n<read-files>\na.ts\nc.ts\n</read-files>\n\n<modified-files>\nb.ts\nd.ts\n</modified-files>");
	});
});

describe("room for a summary", () => {
	test("summaryBudget leaves the prompt and a margin in the window", () => {
		assert.equal(summaryBudget({ contextWindow: 1_000_000, maxTokens: 128_000 }, 350_000), 128_000);
		assert.equal(summaryBudget({ contextWindow: 200_000, maxTokens: 64_000 }, 180_000), 16_000);
		assert.equal(summaryBudget({ contextWindow: 0, maxTokens: 0 }, 1), undefined);
	});

	test("fallbackFit takes a model whose window holds the request and a summary", () => {
		const haiku = { contextWindow: 1_000_000, maxTokens: 64_000 };
		assert.deepEqual(fallbackFit(haiku, 200_000), { fits: true, maxTokens: 64_000 });
		assert.equal(fallbackFit(haiku, 990_000).fits, false);
		assert.equal(fallbackFit({ contextWindow: 0, maxTokens: 0 }, 1).fits, false);
		assert.deepEqual(fallbackFit({ contextWindow: 1_000_000, maxTokens: 8_000 }, 1, 2_048), { fits: false, why: "its output limit is too small" });
	});

	test("parseModelRef splits at the first slash", () => {
		assert.deepEqual(parseModelRef("anthropic/claude-haiku-5-5"), { provider: "anthropic", id: "claude-haiku-5-5" });
		assert.deepEqual(parseModelRef("openrouter/anthropic/claude"), { provider: "openrouter", id: "anthropic/claude" });
		assert.equal(parseModelRef("haiku"), undefined);
		assert.equal(parseModelRef("anthropic/"), undefined);
	});
});
