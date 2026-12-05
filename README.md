# pi-cold-compact

Keeps a long [Pi](https://pi.dev) conversation cheap around its prompt cache. While the cache is warm, compactions are written from it. Once it's gone, a cheaper model writes them. And when you come back to a large conversation after the cache expired, it's compacted before your message goes out.

<p align="center"><img src="media/how-it-works.png" width="520" alt="How it works: you come back to a 122k-token conversation after its cache expired, Haiku summarizes the older part for under 1 cent, and your message goes out on 47k tokens. The first message back costs $0.20 instead of $0.49."></p>

## What happens when

| Situation | What happens |
|---|---|
| Pi compacts (its threshold, or `/compact`) while the cache is warm | The session's model writes the summary from the cache: about 99% of the request is read from it, and the summary sees every tool result in full |
| Pi compacts and the cache can't be used | `fallbackModel` writes the summary with Pi's own compaction, or the session's model where none is set |
| You send a message after the cache expired, and the conversation holds more than `minTokens` | It compacts (by `fallbackModel`), then sends |
| The same, with `minTokens` or less | The message goes out as usual |
| A session sits open, or you never come back to it | Nothing: it waits for your next message |
| You send a message while Pi is still working | It's never held: it goes out with the run |
| A compaction on return fails | The message still goes out, on the whole conversation, and Pi shows the error |
| `pi -p`, JSON mode, subagents | No compaction on return, and the 5-minute cache. Only interactive sessions (the terminal UI, and RPC clients such as T3 Code) get both |

## Summaries from the warm cache

Pi's own compaction sends the older messages as plain text under its own system prompt. None of that matches what the provider has cached, so the whole summary request is billed as new input, and each tool result is cut to its first 2,000 characters before the summarizer sees it.

A warm summary sends the conversation exactly as the last request did, with one instruction appended as the next turn. Before it leaves, the request is checked to repeat the last one byte for byte up to the new part. If it can't be proved, nothing is sent and `fallbackModel` writes the summary instead. In a test on Opus 5.5 through T3 Code's extension, a 72k-token compaction read 71,716 of its 72,348 input tokens from the cache and cost $0.046.

The cache can't be used when it expired, when Pi has restarted since the last request (T3 Code stops Pi after 30 idle minutes), when the conversation or model changed since, or when the context overflowed. Warm summaries are for Anthropic's Messages API; other providers get `fallbackModel` or Pi's own compaction.

Pi records every active tool in the transcript, including the ones a tool hides from requests, such as T3 Code's `mcp__t3_code__*` aliases. A request rebuilt from the transcript would list those too and never match the cached one, so the declarations the last request didn't carry are left out, as Pi leaves them out.

## What you see

A compaction on return looks like any other compaction: Pi's status while it runs, then the summary in the transcript, or Pi's error if it fails. T3 Code shows its "Context compacted" item. Nothing else is added. Pi's `notices.compactionCosts` setting adds what each compaction cost.

The smaller jobs tell you when they act:

```text
pi-cold-compact: 1008 models now auto-compact at 400k tokens, 92 models back on Pi's own compaction threshold, from the next session
pi-cold-compact: a request was labelled sdk-cli; it went out as claude-desktop. Shown once per session.
```

Every compaction this extension handles adds a line to `~/.pi/agent/cold-compact.jsonl`: whether it was `warm`, `fallback` or left to Pi (`pi`), why the cache couldn't be used, and the summary's tokens and cost. A compaction on return also has `"cold": true` and `cacheExpiredSecondsAgo`, and one that failed `"outcome": "failed"` with the error.

Up to 0.4.1 a compaction on return also showed a notice and left a card in the transcript. Sessions keep those cards in their files, but nothing draws them anymore.

## Install

```sh
pi install git:github.com/aaditya-v-more/pi-cold-compact
```

Tested with Pi 1.7.0, next to `@gotgenes/pi-anthropic-auth` and T3 Code. It replaces pi-cache-keeper: don't run both, since both write the summary.

## Settings

In `~/.pi/agent/settings.json`, under `coldCompact`. Every field is optional.

```json
{
  "coldCompact": {
    "minTokens": 100000,
    "capTokens": 400000,
    "label": "claude-desktop",
    "fallbackModel": "anthropic/claude-haiku-5-5"
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `minTokens` | `100000` | Compact on return only above this many tokens of context. `0` turns it off. |
| `fallbackModel` | `""` (off) | The model that writes a summary the cache can't serve, as `provider/model`. It runs Pi's own compaction on that model, at its lowest thinking level, if Pi has credentials for it and its window holds the request. Otherwise, or when it's the session's own model, Pi's compaction runs on the session's model. |
| `warmSummary` | `true` | Write summaries from the warm cache. `false` sends every compaction to `fallbackModel`. |
| `longCache` | `true` | Ask for the 1-hour cache in interactive sessions (`PI_CACHE_RETENTION=long`). Headless runs keep 5 minutes, also when they inherit the variable from an interactive session. A `PI_CACHE_RETENTION` you set yourself is left alone. |
| `capTokens` | `0` (off) | Compact every model at this size. Pi's threshold is relative (the model's window minus `compaction.reserveTokens`), so this writes a per-model `reserveTokens` into `compaction.modelOverrides` for each model with a larger window. New models are picked up at the next session start or model switch. When the cap goes up past a model's window, or is turned off, the overrides it wrote for the earlier cap are taken back, so Pi's own threshold applies to those models again; other overrides are left alone. The cap they were written for is kept in `~/.pi/agent/cold-compact-cap.json`. For another size in one folder, see below. |
| `label` | `""` (off) | The client label for the billing header that `@gotgenes/pi-anthropic-auth` adds to each Anthropic request. Just before a request is sent, any other label there is rewritten to this one. It's plain text, outside the header's hashes, so the request stays valid. Only the header is read, so a long conversation adds nothing to the check. |

### A different size in one folder

Set `capTokens` in that folder's own `.pi/settings.json`, and sessions started there compact at that size instead:

```json
{
  "coldCompact": {
    "capTokens": 300000
  }
}
```

The overrides for it are written into the same file, which Pi merges over `~/.pi/agent/settings.json`, so sessions started anywhere else keep the size set there. The folder has to be trusted (`/trust`), or Pi skips its settings. Take the setting out and the folder's overrides are taken back at the next session start. Only the folder a session starts in is read: a subfolder or a worktree somewhere else needs its own file. Like the cap for every folder, it applies from the session after the one that wrote the overrides.

Why 100k: after a compaction, a typical session keeps about 40k tokens (the system prompt and tools, the summary, and the last 20k tokens, which Pi keeps as they are). Below 100k the saving is small, and the summary loses detail.

Why a cheaper fallback model: on return the cache is always gone. The fallback model reads the older part of the conversation uncached at its own price, a fraction of what the session's model would pay to write it to the cache again (2× its input price on the 1-hour cache). As with Pi's own compaction, it sees each tool result cut to its first 2,000 characters.

## When the cache counts as expired

The same rule as Pi's cache warming: the last request that used the cache, plus the model's cache lifetime for the retention in use. For Anthropic that is 5 minutes, or 1 hour with `PI_CACHE_RETENTION=long`. Models with no known lifetime never compact on return.

## Tests

```sh
npm test
```

Runs every job against a stand-in Pi with plain Node 23.6 or later, with no dependencies to install: when it compacts on return and when it doesn't, that it shows nothing of its own, what it records, the warm summary and each reason it falls back, the long cache, the label rewrite, and the overrides, for every folder and for one.

## Credits

The return trigger and the expiry rule follow [pi-idle-compact](https://github.com/pandysp/pi-idle-compact) by pandysp (MIT). What's different: a size limit, no timer for sessions left open, and a message is never held back.

The warm summary and the fallback model are ported from [pi-cache-keeper](https://github.com/ngvoicu/pi-cache-keeper) by Gabriel Voicu, which is based on [pi-cached-compaction](https://github.com/nicobailon/pi-cached-compaction) by Nico Bailon (both MIT). What's different: Anthropic only, the hidden tool declarations left out, and no footer, settings menu, keep-warm or compaction before expiry.

## License

MIT
