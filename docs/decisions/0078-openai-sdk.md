# 0078: OpenAI keys and compatible endpoints through the `openai` SDK

- Status: accepted
- Date: 2026-12-13
- Evidence: `packages/ai/src/openai.ts`, `packages/ai/package.json`; `apps/server/src/ai/endpoint.ts`, `route.ts`
- Plan: [M6](../design/m6-ai-mcp.md), PR 1 ("Foundations and inline assist"), questions 2 and 11

## Context

Admins may send AI requests with the workspace's own OpenAI key, or to an OpenAI-compatible endpoint they run (Ollama, LM Studio, vLLM, LiteLLM). Both speak the same API, so one SDK serves both.

## Decision: the official SDK, pinned, with nothing optional

- **`openai` 7.74.0, Apache-2.0, pinned exactly.** It has no required runtime dependencies. Its optional peers (`ws`, `undici`, `zod`, and the AWS and Google credential packages) aren't installed for it or used; `ws`, `undici` and `zod` are in the tree for other packages, all MIT. `pnpm license-audit` passes.
- **Only the server imports it,** through `packages/ai`.
- **Two calls only:** `GET /v1/models` to check a key or endpoint and list its models, and streamed `POST /v1/chat/completions`. Those are what compatible servers have in common. OpenAI itself is sent `max_completion_tokens`; an endpoint is sent `max_tokens`, which compatible servers understand.
- **Nothing comes from the server's environment.** The SDK reads several variables when an option is missing, so every one is given: the key (an endpoint without one is sent `none`), the address (`https://api.openai.com/v1` or the endpoint's, never `OPENAI_BASE_URL`), `organization`, `project` and `adminAPIKey` as `null` (never `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` or `OPENAI_ADMIN_KEY`, which would tie a workspace's key to our account) and `logLevel: "warn"` (never `OPENAI_LOG=debug`, which would log page text). `OPENAI_CUSTOM_HEADERS` has no option, so the server refuses to start with it set.

## Decision: an endpoint's requests go through our fetcher

The SDK is given the server's own `fetch` for endpoints (decision 0079): it checks the address, connects to the address it checked, follows no redirect and stops a reply at its size limit. The SDK has no way round it. OpenAI's own requests use the SDK's ordinary fetch to `api.openai.com`.

## Decision: no prices

There is no price table for OpenAI or endpoints: their prices aren't ours to keep current, and an endpoint's are whatever its owner pays. Usage is recorded in tokens with no cost, so the admins' caps don't count these requests, and the AI screen says so. The limit of 30 requests a minute for each person still holds.

## Consequences

- An endpoint that needs another API (a different path, or non-streamed replies only) isn't supported; the check says what failed.
- A provider that bills by a scheme of its own (OpenAI's) can't be capped from here; admins set limits at the provider.
