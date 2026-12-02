// The runtime imports the extension takes from Pi, as far as the tests need them. The agent folder is a
// temporary one, and compact() runs whatever the test sets with setCompact().
export function getAgentDir() {
	return process.env.PI_CODING_AGENT_DIR;
}

/** The messages a model reads: a custom message becomes a user message, Pi's other kinds are left out. */
export function convertToLlm(messages) {
	return messages.flatMap((message) => {
		if (message.role === "custom") return [{ role: "user", content: message.content, timestamp: message.timestamp }];
		return ["user", "assistant", "toolResult", "system"].includes(message.role) ? [message] : [];
	});
}

export function serializeConversation(messages) {
	return messages.map((message) => `[${message.role}]: ${typeof message.content === "string" ? message.content : JSON.stringify(message.content)}`).join("\n\n");
}

export function sessionEntryToContextMessages(entry) {
	if (entry.type !== "custom_message") return [];
	return [{ role: "custom", customType: entry.customType, content: entry.content, timestamp: Date.parse(entry.timestamp) }];
}

export function buildSessionProjection(entries) {
	return { entries: entries.filter((entry) => entry.type === "message").map((entry) => ({ sourceEntry: entry, messages: [entry.message] })) };
}

export function getLatestCompactionEntry(entries) {
	return entries.findLast((entry) => entry.type === "compaction");
}

let compactWith = async () => {
	throw new Error("no compact() set for this test");
};
export function setCompact(fn) {
	compactWith = fn;
}
export function compact(...args) {
	return compactWith(...args);
}
