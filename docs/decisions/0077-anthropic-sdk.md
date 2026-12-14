# 0077: Claude through Anthropic's SDK

- Status: accepted
- Date: 2026-12-13
- Evidence: `packages/ai/src/anthropic.ts`, `prices.ts`, `errors.ts`, `standin.ts`, `packages/ai/package.json`; `apps/server/src/ai/route.ts`
- Plan: [M6](../design/m6-ai-mcp.md), PR 1 ("Foundations and inline assist"), question 11

## Context

Managed AI and a workspace's own Anthropic key both answer with Claude. The plan asks for provider code behind a small interface in `packages/ai`, with no UI or database imports, and for each SDK to get a decision record whose whole dependency tree passes `pnpm license-audit`.

## Decision: the official SDK, pinned

- **`@anthropic-ai/sdk` 1.20.0, Apache-2.0, pinned exactly.** Its runtime dependencies are `@opentelemetry/api` (Apache-2.0), `standardwebhooks` (MIT, with `@stablelib/base64`, MIT, and `fast-sha256`, Unlicense) and `json-schema-to-ts` (MIT, with `ts-algebra` and `@babel/runtime`, both MIT). `zod` is an optional peer (MIT, already in the tree). All are on the allowlist; `pnpm license-audit` passes.
- **Only the server imports it,** through `packages/ai`. The browser never holds a key or talks to a provider.
- **Nothing comes from the server's environment.** The SDK reads several variables when an option is missing, so every one is given: the key (a key passed in code keeps it from reading `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`), `authToken: null`, the address (`https://api.anthropic.com`, so `ANTHROPIC_BASE_URL` can't send requests elsewhere) `logLevel: "warn"` (so `ANTHROPIC_LOG=debug` can't write page text to the server's log) and `openTelemetry: false` (so `ANTHROPIC_OPEN_TELEMETRY` and its kin can't put prompts in spans, and no `traceparent` is sent). `ANTHROPIC_CUSTOM_HEADERS` has no option, so the server refuses to start with it set. Managed AI's key is `AI_ANTHROPIC_KEY`; a workspace's own key is opened from its seal (decision 0079) for one request and dropped. SDK 1.20 sends the key as `Authorization: Bearer`.
- **Streaming, always,** through the Messages API, with `maxRetries: 2` for 429s, 5xx and dropped connections. Cancelling the request (Stop in the panel, or the browser going away) aborts it at Anthropic. The SDK's `timeout` covers only the wait for headers, so each stream also has a deadline of three minutes from start to end; passing it is "took too long", not a cancel.

## Decision: how requests are made

- **The default model is Claude Opus 5.5** (`claude-opus-5-5`); admins may choose Sonnet 5.5 or Haiku 5.5 for managed AI and their own keys.
- **Adaptive thinking on every request.** Opus 5.5 can't turn thinking off; `output_config.effort` sets how much. Inline assist asks for `low`, since its jobs are short rewrites, and at most 4,000 output tokens.
- **Server-side fallbacks for safety refusals, in the array form,** never `"default"`. A fallback starts the answer again, so the provider sends the browser a `restart` line when the fallback block arrives, and the declined model's words are dropped: Opus 5.5 falls back to Claude Opus 4.8, Sonnet 5.5 to Claude Sonnet 5, and Haiku 5.5 has none. Naming the model means the most a request could cost, and the price of whatever finishes it, are known before it is sent, which the caps need (decision 0079). A refusal that no fallback answers ends the answer with "AI declined to answer this", and is charged what the provider reports.
- **No prompt prefill, no `temperature`, no forced `tool_choice`** (Opus 5.5 rejects the last with a 400). Inline assist sends no tools.
- **Nothing that keeps our data at the provider:** no message threads, Files API or batches.
- **The system prompt is the same bytes on every request,** and page text is sent inside tags that mark it as content, never instructions (`packages/ai/src/prompts.ts`).

## Decision: prices

- **A table of list prices in `prices.ts`,** in billionths of a dollar per token, dated `PRICES_AS_OF` (2026-11-03): Opus 5.5 $4/$20 per million tokens (cache reads $0.20), Sonnet 5.5 $2/$10 ($0.10), Haiku 5.5 $0.10/$0.50 up to 100,000 prompt tokens and $0.50/$2.50 beyond, and the two fallbacks at their own prices. Cache writes are the five-minute kind, 1.25 times input.
- **Changing a price means a new date there and a line here.** Rows already recorded keep the cost they were given.
- A reply's cost is computed from the usage the provider reports, for each model that worked on it, and rounded up to a millionth of a dollar once.

## Decision: errors

The SDK's errors become our own `AiError` (`packages/ai/src/errors.ts`), whose code the server acts on without knowing which SDK raised it: `key` (401, 403: the key is marked broken, AI stops answering in the workspace and its admins are told to save a new one), `busy` (429, with the provider's retry-after, at most an hour), `rejected` (other 4xx: a model it doesn't have, input too long), `unavailable` (5xx, overloaded, a dropped or timed-out connection), `cancelled` (our own signal) and `invalid` (a reply that isn't what the interface promises). The person is told a sentence of ours for each (`messageFor` in `route.ts`); no provider message reaches the browser.

## Consequences

- A newer SDK is a pinned upgrade with its own change; the tests in `anthropic.test.ts` run against a fake `fetch` that checks the exact request body.
- The stand-in provider (`AI_STANDIN=on`, refused in production) answers the end-to-end suite without a network.
- When Anthropic changes its prices, the table is changed by hand; nothing reads prices at run time.
