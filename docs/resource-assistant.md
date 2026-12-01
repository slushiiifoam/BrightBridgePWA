# Resource assistant

The Find Resources page sends a user's question to `netlify/functions/assistant.mjs`, which answers with up to three BrightBridge resources and up to three peer-reviewed articles, each with a one-sentence reason.

## How a request is answered

1. **Crisis check.** Crisis language returns the hotlines right away. No model call, no quota used.
2. **Daily quota.** 5 requests per user per day (`ASSISTANT_DAILY_LIMIT`), stored in Netlify Blobs.
3. **Candidates.** Topics are matched from the question; stored resources come from `src/content/resourceCatalog.js`. Articles come from Europe PMC (MEDLINE, peer-reviewed) and OpenAlex, searched with curated topic strings only, never the user's text. Results are cached for 24 hours per topic pair.
4. **Ranking.** One model call picks and explains candidates. Only ids from our own lists are kept, so every link and phone number comes from our data.
5. **Time limits.** Literature 2.5 s, model 6 s, whole request 9 s. If the model fails or runs out of time, the user gets a plain ranking instead and the request is refunded.

Code: `netlify/lib/assistant/` (`retrieval.mjs`, `scholarly.mjs`, `recommend.mjs`, `quota.mjs`).

## Model

| Setting | Default | Notes |
|---|---|---|
| `ASSISTANT_MODEL` | `gemini-3.1-flash-lite` | Any `gemini-*` model uses `GEMINI_API_KEY`; any `claude-*` model uses `ANTHROPIC_API_KEY`. |
| `GEMINI_API_KEY` | none | Free key: https://aistudio.google.com/apikey |
| `ANTHROPIC_API_KEY` | none | Needed only for Claude models. |
| `ASSISTANT_THINKING_LEVEL` | `minimal` for Flash-Lite, `low` otherwise | Gemini only. |

**Before launch, pick a provider.** Google's [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms_preview) do not allow the API in apps likely to be used by people under 18, paid tier included, and free-tier prompts may be read by human reviewers. Anthropic allows apps used by minors when the organization adds safeguards ([guidelines](https://support.claude.com/en/articles/9307344-responsible-use-of-anthropic-s-models-guidelines-for-organizations-serving-minors)). The free Gemini tier is fine for development and for measuring with sample questions.

## Tests and measurement

```sh
npm test                                     # fake APIs, no key needed
npm run measure                              # 20 sample questions, real APIs, needs .env
npm run measure -- gemini-3.1-flash-lite     # one model only
npm run measure -- claude-haiku-5-5          # needs ANTHROPIC_API_KEY
```

`npm run measure` prints a latency table, the reasons requests fell back, and which literature index failed. It writes every answer to `assistant-latency-results.md` (not committed).

## Measurement, 2026-12-01 (free Gemini tier, from a laptop in Arizona)

Two runs, about 8 AM and 10 AM local time.

| | gemini-3.1-flash-lite (40 requests) | gemini-3.5-flash (20 requests) |
|---|---|---|
| Answered by the model | 10 (25%) | 3 (15%) |
| Fell back: overloaded (503) | 11 | 3 |
| Fell back: 6 s timeout | 19 | 13 |
| Fell back: daily limit (429) | 0 | 1 (free limit is 20 requests per day) |
| Model time when it answered | 1.4 to 4.3 s, average 2.3 s | 1.7 to 2.3 s |
| Total time when it answered | 1.4 to 6.8 s, average 4.4 s | 3.3 to 4.8 s |
| Worst total | 8.5 s | 8.5 s |

What it shows:

- The time limits work: none of the 60 requests took more than 10 s, and every user got an answer.
- When the model answers, the 5 s average target looks reachable.
- The free Gemini tier is not reliable enough to measure the real average or to run the app.
- One literature index missed the 2.5 s limit on most questions, and Europe PMC returned 503 three times.
- Answer quality was good, but once Flash-Lite wrote a hotline phone number into its note.

## Changes after the measurement

- **Contact details.** The prompt forbids phone numbers, text codes, links, and emails, and `recommend.mjs` replaces any note or reason that still contains one with our own text.
- **One retry on 503/500.** Gemini's "overloaded" answers came back within about a second, so the request is retried once if at least 2 s of the model window are left. Timeouts and 429s are not retried.
- **Slow literature index.** Once one index has returned papers, the other gets 0.7 s more instead of the full 2.5 s. Failures now log which index failed.
- **Measurement report.** `npm run measure` now counts fallback reasons, retries, and literature failures per index.

## Open items

- Get a paid key and re-run `npm run measure` (Claude Haiku 5.5 costs a few cents for 20 questions).
- Decide the provider for launch (see the terms note above).
- Measure a Netlify deploy preview once someone on the team has Developer access.
