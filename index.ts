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
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";

type Model = NonNullable<ExtensionContext["model"]>;
type Settings = { minTokens: number; capTokens: number; label: string };

const DEFAULTS: Settings = { minTokens: 100_000, capTokens: 0, label: "" };
const SDK_LABEL = /(x-anthropic-billing-header: [^"]*?cc_entrypoint=)sdk-[^;"\\\s]*/g;
// Shared by every copy of this module in the process: a /reload loads a new copy, but fetch is wrapped once.
const GUARDED = Symbol.for("pi-cold-compact.label-guard");
const LABEL = Symbol.for("pi-cold-compact.label");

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
	return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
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

type LabelHolder = typeof globalThis & { [LABEL]?: string };

function setLabel(label: string): void {
	(globalThis as LabelHolder)[LABEL] = label;
	if (label) guardLabels();
}

function guardLabels(): void {
	const inner = globalThis.fetch as (typeof fetch & { [GUARDED]?: true }) | undefined;
	if (!inner || inner[GUARDED]) return;
	const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const label = (globalThis as LabelHolder)[LABEL];
		if (!label) return inner(input, init);
		const relabel = (body: string) => body.replace(SDK_LABEL, `$1${label}`);
		if (typeof init?.body === "string" && init.body.includes("cc_entrypoint=sdk-")) {
			const headers = new Headers(init.headers);
			headers.delete("content-length");
			init = { ...init, body: relabel(init.body), headers };
		} else if (init?.body == null && input instanceof Request && input.body) {
			const text = await input.clone().text();
			if (text.includes("cc_entrypoint=sdk-")) {
				const headers = new Headers(input.headers);
				headers.delete("content-length");
				input = new Request(input, { body: relabel(text), headers });
			}
		}
		return inner(input, init);
	};
	(guarded as typeof guarded & { [GUARDED]?: true })[GUARDED] = true;
	globalThis.fetch = guarded as typeof fetch;
}

export default function (pi: ExtensionAPI) {
	try {
		setLabel(readSettings(pi).label);
	} catch {
		// Settings not readable yet: session_start sets it before any request.
	}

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

		ctx.ui.notify(`The prompt cache has expired: compacting ${formatTokens(tokens)} tokens before sending.`, "info");
		const error = await new Promise<Error | undefined>((resolve) =>
			ctx.compact({ onComplete: () => resolve(undefined), onError: resolve }),
		);
		// Never hold the message back: without the compaction it still goes out, on the whole conversation.
		if (error) ctx.ui.notify(`Compaction failed, so this message goes out on the whole conversation: ${error.message}`, "warning");
		return { action: "continue" };
	});

	const syncCapAndReport = (ctx: ExtensionContext) => {
		const { capTokens } = readSettings(pi);
		if (capTokens <= 0) return;
		try {
			const changed = syncCap(ctx, capTokens);
			if (changed > 0 && ctx.hasUI) {
				ctx.ui.notify(`pi-cold-compact: ${changed} model(s) now compact at ${formatTokens(capTokens)} tokens, from the next session`, "info");
			}
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`pi-cold-compact couldn't update the compaction overrides: ${(error as Error).message}`, "error");
		}
	};
	pi.on("session_start", (_event, ctx) => {
		setLabel(readSettings(pi).label);
		syncCapAndReport(ctx);
	});
	pi.on("model_select", (_event, ctx) => syncCapAndReport(ctx));
}
