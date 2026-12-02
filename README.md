# pi-cold-compact

Compacts a large [Pi](https://pi.dev) conversation when you come back to it after its prompt cache has expired.

<p align="center"><img src="media/how-it-works.png" width="520" alt="How it works: you come back to a 122k-token conversation after its cache expired, Haiku summarizes the older part for under 1 cent, and your message goes out on 47k tokens. The first message back costs $0.20 instead of $0.49."></p>

Once the cache is gone, your next message pays to write the whole conversation to the cache again. If the conversation holds more than `minTokens` (100k by default), pi-cold-compact compacts it first, so that message writes a summary instead. A session you never come back to costs nothing.

## What happens when

| Situation | What happens |
|---|---|
| You send a message after the cache has expired, and the conversation holds more than `minTokens` | It compacts, then sends |
| The same, with `minTokens` or less | The message goes out as usual |
| The cache is still alive | Nothing |
| A session sits open, or you never come back to it | Nothing: it waits for your next message |
| You send a message while Pi is still working | It's never held: it goes out with the run |
| The compaction fails | The message still goes out, on the whole conversation, with a warning |
| `pi -p`, JSON mode, subagents | Nothing. Only interactive sessions compact first: the terminal UI, and RPC clients such as T3 Code |

## What you see

Everything it does is shown where you're working.

While it compacts, a notice:

```text
❄ The prompt cache expired 12 min ago: compacting 122k tokens before your message goes out…
```

Once the summary is written, a card in the transcript, just above your message:

```text
❄ Cold compact · the prompt cache expired 12 min ago
122k → 47k tokens · summary by anthropic/claude-haiku-5-5 · 77k in, 776 out, $0.0081 · 3.1 s
```

The card is kept in the session as a custom entry, which never reaches the model, so it's still there when you reopen the session. RPC clients don't draw extension cards, so there the same two lines arrive as a second notice. T3 Code shows both notices in the thread.

If the compaction fails, the card says so, and the message goes out on the whole conversation.

The two smaller jobs also tell you when they act:

```text
pi-cold-compact: 2 models now auto-compact at 350k tokens, from the next session
pi-cold-compact: a request was labelled sdk-cli; it went out as claude-desktop. Shown once per session.
```

Pi's own `notices.compactionCosts` setting adds the cost of every compaction to the transcript, including the ones Pi starts itself.

## Install

```sh
pi install git:github.com/aaditya-v-more/pi-cold-compact
```

Tested with Pi 1.7.0 (and 1.6.0), next to `@gotgenes/pi-anthropic-auth` and `pi-cache-keeper`.

## Settings

In `~/.pi/agent/settings.json`, under `coldCompact`. Every field is optional.

```json
{
  "coldCompact": {
    "minTokens": 100000,
    "capTokens": 350000,
    "label": "claude-desktop"
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `minTokens` | `100000` | Compact on return only above this many tokens of context. `0` turns it off. |
| `capTokens` | `0` (off) | Compact every model at this size. Pi's threshold is relative (the model's window minus `compaction.reserveTokens`), so this writes a per-model `reserveTokens` into `compaction.modelOverrides` for each model with a larger window. New models are picked up at the next session start or model switch. |
| `label` | `""` (off) | The client label for the billing header that `@gotgenes/pi-anthropic-auth` adds to each Anthropic request. Just before a request is sent, any other label there is rewritten to this one. It's plain text, outside the header's hashes, so the request stays valid. Only the header is read, where pi-anthropic-auth puts it (at the start of a thread follow-up, after the messages otherwise), so a long conversation adds nothing to the check. |

Why 100k: after a compaction, a typical session keeps about 40k tokens (the system prompt and tools, the summary, and the last 20k tokens, which Pi keeps as they are). Below 100k the saving is small, and the summary loses detail.

## Which model writes the summary

It runs Pi's own compaction, the same as `/compact`, so other extensions' compaction hooks apply. On its own, Pi uses the session's model. With [pi-cache-keeper](https://github.com/ngvoicu/pi-cache-keeper), `fallbackCompactionModel` picks a cheaper model for every summary the cache can't serve, which is always the case here:

```json
{
  "cacheKeeper": {
    "compactBeforeExpiry": false,
    "fallbackCompactionModel": "anthropic/claude-haiku-5-5"
  }
}
```

`compactBeforeExpiry: false` turns off pi-cache-keeper's own compaction just before the cache expires. That one reads the warm cache, but it pays for a summary in every idle session, including the ones you never reopen.

## When the cache counts as expired

The same rule as Pi's cache warming: the last request that used the cache, plus the model's cache lifetime for the retention in use. For Anthropic that is 5 minutes, or 1 hour with `PI_CACHE_RETENTION=long`, which pi-cache-keeper sets for interactive sessions. Models with no known lifetime are left alone.

## Tests

```sh
npm test
```

Runs every job against a stand-in Pi with plain Node 23.6 or later, with no dependencies to install: when it compacts and when it doesn't, the notices and the card, a failed compaction, the label rewrite, and the overrides.

## Credits

The return trigger and the expiry rule follow [pi-idle-compact](https://github.com/pandysp/pi-idle-compact) by pandysp (MIT). What's different: a size limit, no timer for sessions left open, and a message is never held back.

## License

MIT
