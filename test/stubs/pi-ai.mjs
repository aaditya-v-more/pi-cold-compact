// The two runtime imports the extension takes from pi-ai.
export function contentText(content) {
	return typeof content === "string" ? content : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

export function clampThinkingLevel(_model, level) {
	return level;
}
