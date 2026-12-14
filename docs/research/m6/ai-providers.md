# M6 research: AI providers, local endpoints, pricing precedent, data handling, security, SDK licenses

Researched 2026-12-13. Primary sources where reachable; items marked (search summary) were taken from a search engine's summary of the cited page because the page refused automated fetches (403/404) — verify before quoting externally. No Notion sources consulted.

---

## 1. OpenAI-compatible endpoints

### Ollama
- Endpoints: `/v1/chat/completions`, `/v1/completions`, `/v1/responses` (non-stateful only), `/v1/embeddings`, `/v1/models`, audio. https://docs.ollama.com/api/openai-compatibility
- Chat fields: `stream` yes; `stream_options` incl. `include_usage` yes; `tools` yes; `response_format` yes; **`tool_choice` not supported**. https://docs.ollama.com/api/openai-compatibility
- Auth: local server needs an api_key value but ignores it (`api_key='ollama'`, "required but ignored"); cloud uses `OLLAMA_API_KEY`. https://docs.ollama.com/api/openai-compatibility
- Base URL: `http://localhost:11434/v1/` (cloud `https://ollama.com/v1`). Binds 127.0.0.1:11434 by default; `OLLAMA_HOST` changes it. No auth for the local server is described. https://docs.ollama.com/faq
- Tool calling: supported (single, parallel, agent loop); streaming requires accumulating `tool_calls` fragments; behavior is model-dependent. https://docs.ollama.com/capabilities/tool-calling

### LM Studio
- Endpoints under `/v1`: models, `responses`, `chat/completions`, `embeddings`, `completions` (legacy). Base `http://localhost:1234/v1`. https://lmstudio.ai/docs/developer/openai-compat
- Auth off by default; when enabled, Bearer API tokens created in Server Settings. https://lmstudio.ai/docs/developer/core/authentication
- `stream_options.include_usage` added in 0.3.18. https://www.lmstudio.ai/docs/developer/api-changelog (search summary)
- Tool calling: "native" for models with tool-aware templates, otherwise a "default" fallback that injects a system prompt; small/untrained models produce malformed calls that land in `message.content` instead of `tool_calls` — clients must handle text fallback; streamed tool calls arrive in fragments to accumulate. https://lmstudio.ai/docs/developer/openai-compat/tools
- CORS: off unless `lms server start --cors` / "Enable CORS"; binding beyond 127.0.0.1 exposes server, enable auth. https://lmstudio.ai/docs/cli/server-start

### vLLM
- Endpoints: `/v1/completions`, `/v1/chat/completions`, `/v1/responses` (+ retrieve/cancel), embeddings, audio, plus Anthropic-compatible API. https://docs.vllm.ai/en/latest/serving/online_serving/
- Base URL in examples `http://localhost:8000/v1`; `--api-key` only protects `/v1`, `/v2`, `/inference`, `/cohere` prefixes, so don't rely on it alone. `user` param ignored. https://docs.vllm.ai/en/latest/serving/online_serving/openai_compatible_server/
- Usage in streams: metrics chunk only when `stream_options.include_usage: true` or server flag `--enable-force-include-usage`. https://docs.vllm.ai/en/latest/features/per_request_metrics/
- Tool calling: requires server flags `--enable-auto-tool-choice` and `--tool-call-parser <model-family>`; named/required tool_choice → 400 without a parser. With `auto`, "arguments may occasionally be malformed or violate the function's parameter schema"; named/required guarantee parseable, "not a high-quality one"; small Llama models often fail the format; Llama 3 parser has no parallel calls. https://docs.vllm.ai/en/latest/features/tool_calling/

### LiteLLM proxy
- OpenAI-compatible gateway, examples on `http://localhost:4000`; virtual keys per user/team with models, budgets, rate limits; records cost per request. https://docs.litellm.ai/docs/simple_proxy
- `/v1/responses` supported for all providers: native for OpenAI/Azure, bridged to `/chat/completions` for Anthropic, Gemini, `openai_like/` etc. https://docs.litellm.ai/docs/response_api

### Jan (bonus)
- `http://127.0.0.1:1337/v1`, optional API key, CORS toggle **on by default**, trusted-hosts list. https://docs.jan.ai/desktop/api-server ; Responses "coming soon" per https://www.jan.ai/docs/api-server (search summary). A CORS misconfiguration CVE affected Jan ≤0.8.4. https://www.rapid7.com/db/vulnerabilities/cve-2026-66005/ (search summary)

### OpenAI reference behavior
- `stream_options.include_usage: true` → one extra chunk before `data: [DONE]` with `usage` and **empty `choices`**; other chunks `usage: null`; interrupted stream may lose the usage chunk. OpenAI recommends Responses for new projects but Chat Completions remains supported. https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create

### Minimal common subset (recommendation)
- `GET /v1/models` (probe + model picker) and `POST /v1/chat/completions` with `model`, `messages` (system/user/assistant text), `stream: true`, `max_tokens`, `temperature`, `stream_options: {include_usage: true}`.
- Parse SSE `data:` lines until `[DONE]`; tolerate chunks with empty `choices`; tolerate missing usage (fallback: estimate tokens, mark "estimated"). Ollama/LM Studio/vLLM/LiteLLM all support include_usage (sources above).
- Treat tools as optional capability: no `tool_choice` (Ollama lacks it), accumulate streamed fragments, validate JSON args against schema, fall back to text when `tool_calls` absent (LM Studio/vLLM caveats above). Design inline assist (rewrite/summarize/continue/translate) to need **no tools**; workspace chat should work with retrieval done server-side and stuffed into context, with tool use as an enhancement for capable endpoints.
- Don't depend on Responses API: Ollama (non-stateful only), LM Studio, vLLM, LiteLLM have it, Jan doesn't yet; Chat Completions is the universal floor.
- Auth: always send `Authorization: Bearer <key>` (Ollama ignores; LM Studio/vLLM/Jan/LiteLLM check when enabled).

---

## 2. Reaching an endpoint on the customer's own network

Patterns found:
- **Server-side only, admin-configured (self-hosted)**: Outline sets `OPENAI_API_KEY` (and Azure `OPENAI_URL`) in server env; enterprise/licensed editions; no documented custom/local endpoint. https://docs.getoutline.com/s/hosting/doc/openai-iiTYCN9Nct ; https://www.getoutline.com/pricing
- **Server-side BYOK with SSRF switches**: AFFiNE self-host enables `copilot.byok`; keys added per workspace; custom endpoints need `allowCustomEndpoint: true`; `allowPrivateEndpoint` "should stay false unless every workspace administrator is trusted to reach private-network services"; key storage "Server" (web, multi-device) or "Local" (desktop app only). https://docs.affine.pro/self-host-affine/administer/ai — this is the closest precedent to our SSRF rule.
- **Desktop app talks to localhost**: AppFlowy Local AI uses Ollama on the user's machine (macOS/Windows/Linux), free, "Your data is not sent to AI service providers." https://appflowy.com/blog/appflowy_local_ai_ollama
- **Browser/desktop client calls the endpoint directly**: Open WebUI "Direct Connections" (admin-enabled, `ENABLE_DIRECT_CONNECTIONS`) lets each user's browser call an OpenAI-compatible URL, bypassing the backend; keys kept in browser local storage; warns many providers block browser CORS. https://docs.openwebui.com/features/chat-conversations/direct-connections (search summary; page 404'd on fetch)
- Obsidian plugins (Electron, origin `app://obsidian.md`) need `OLLAMA_ORIGINS=app://obsidian.md*`; Obsidian Copilot offers a CORS toggle / falls back to `requestUrl` (no streaming). Community guides only: https://github.com/logancyang/obsidian-copilot/issues/1684 , https://bestllmfor.com/guide/obsidian-llm-local-ollama/ (search summary)

Browser constraints:
- Ollama CORS default allows only 127.0.0.1/0.0.0.0 origins; others via `OLLAMA_ORIGINS`. https://docs.ollama.com/faq
- LM Studio needs `--cors`; Jan CORS on by default (above).
- Chrome **Local Network Access**: a public origin reaching loopback needs `loopback-network` permission, LAN needs `local-network`; denied automatically in insecure contexts (serve app over https); `fetch(url, {targetAddressSpace: 'loopback'|'local'})` exempts `http://` local targets from mixed-content blocking after permission; CORS still required; don't fire on page load while permission is `prompt`. https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access ; prompt launching in Chrome 142 https://developer.chrome.com/blog/local-network-access
- Anthropic: call the API from a back end, not the browser; browser CORS needs `anthropic-dangerous-direct-browser-access: true`; ZDR orgs and CMEK workspaces reject browser CORS. https://platform.claude.com/docs/en/manage-claude/authentication#browser-based-applications

Recommendation:
- Option (c) "workspace endpoint" = **server-side call to a public HTTPS URL** the admin supplies (their LiteLLM/vLLM behind a reverse proxy or tunnel); apply SSRF rules (resolve DNS, block private/link-local/loopback, re-check after redirects, pin resolved IP). Self-hosted deployments of our product may set an operator flag (like AFFiNE's `allowPrivateEndpoint`) to allow private addresses.
- Optional "browser-direct local model" mode (later): client calls `http://localhost:11434/v1` with `targetAddressSpace: 'loopback'`, requires user to set `OLLAMA_ORIGINS=https://our.app` (or LM Studio `--cors`). Caveats: the content then leaves via the client, so our server can't meter/cap it (usage reported by client is untrusted → no billing, only display); server-side chat retrieval must send only what the person may read; Chrome-only prompt behavior; mixed-content in other browsers. Never let the browser hold managed-AI or BYOK provider keys.

---

## 3. Pricing, metering, caps, BYOK in comparable products

| Product | Model | Caps / admin view | BYOK |
|---|---|---|---|
| Zed | Pro $10/mo incl. $5 credit; hosted usage at "API list price +10%"; 10% framed as covering infra/support/higher rate limits | Monthly spend limit (Pro default $10, can be $0); Business org-wide limit; billing page shows usage (Orb-metered) | Yes, on Free | https://zed.dev/pricing ; https://zed.dev/blog/pricing-change-llm-usage-is-now-token-based ; https://zed.dev/docs/ai/plans-and-usage |
| Cursor | Plans include $ of usage at model API rates; overage "at API rates with no markup" once on-demand is enabled; Teams/Enterprise add $0.25/MTok "Cursor Token Rate" for third-party models | Per-cycle on-demand spend limit, team admin dashboard; enforcement not instant | — | https://cursor.com/docs/models-and-pricing ; https://cursor.com/help/account-and-billing/overages (search summary) |
| OpenRouter | No inference markup; 5.5% fee on card credit purchases (min $0.80); BYOK fee 5% after first $25k/mo | — | Yes | https://openrouter.ai/docs/faq |
| Vercel AI Gateway | "no markup and no platform fee on tokens"; payment processing fees on customer; add-on surcharges | Budgets per team/project/key/member; BYOK spend excluded from budgets | Yes (paid tier; fallback to Vercel keys default; $0.20/1k requests without fallback) | https://vercel.com/docs/ai-gateway/pricing |
| Linear | Most AI in seat price; agent features from prepaid workspace $ balance; coding agent tokens "at provider rates, with no markup" + sandbox runtime | Settings → Usage & limits; per-session token breakdown | Yes (provider bills tokens directly) | https://linear.app/docs/ai-credits |
| Atlassian Rovo | Credits pooled per org: Standard 25 / Premium 70 / Enterprise 150 per user/mo (collections 10×); overage $0.01/credit; PAYG billing from 2026-12-03 | Spend cap, PAYG off switch, per-actor limits; Usage → Meters dashboard by app/user/feature, CSV export; alerts 80%/100% | No | https://support.atlassian.com/rovo/docs/rovo-usage-limits/ ; https://support.atlassian.com/organization-administration/docs/what-are-usage-limits-for-rovo-credits/ |
| Coda | Credits per Doc Maker: Pro 2,000 / Team 6,000 / Enterprise 12,000/mo, pooled; add-ons $2/$6/unlimited $12 per Doc Maker | Workspace pool | No | https://help.superhuman.com/hc/en-us/articles/46210133832461-Coda-AI-credits (search summary) |
| ClickUp Brain | Per-member add-on / bundled in new plans; AI credits (e.g. 1,500 or 5,000/user/mo), $0.001/credit, buy in $10 blocks; fair use | — | No | https://help.clickup.com/hc/en-us/articles/37837088720151 ; https://help.clickup.com/hc/en-us/articles/42972527662359-New-plans-and-pricing-options (search summary) |
| Craft | Craft AI credits by default; fair-use limits; on-device models free on Apple | — | Yes: OpenAI/Anthropic key (no Craft credits spent); "Local Models" option | https://support.craft.do/en/ai-assistant/bring-your-own-key ; https://support.craft.do/en/ai-assistant/usage (search summary) |
| AFFiNE | AI add-on $8.9/mo billed annually; no published quota | — | Self-host BYOK per workspace | https://affine.pro/pricing ; https://docs.affine.pro/self-host-affine/administer/ai |
| AppFlowy | AI responses "limited trial" free; paid AI add-on (~$8/user, third-party figure); Local AI free | — | Self-host with own OpenAI key (2024 forum) | https://appflowy.com/pricing ; https://forum.appflowy.com/t/but-ai-features-are-available-in-self-hosted-you-just-have-to-provide-an-own-api-key/1263 |
| Outline | AI answers in Business (cloud) / Business+Enterprise (on-prem); no separate AI charge listed | — | On-prem: operator's OpenAI key in env | https://www.getoutline.com/pricing |
| Slab | AI Ask/Predict on Business+; no usage pricing found | — | No | https://slab.com/pricing (search summary) |

Takeaways:
- "At cost" precedents: Zed (list +10%, explicitly published), Cursor/Linear/Vercel (no markup, profit elsewhere), OpenRouter (fee on credit purchase). Our "provider cost +10%" sits exactly on Zed's public precedent.
- Credit systems (Rovo, Coda, ClickUp) hide token costs; a dollar-denominated meter is more transparent and matches "AI at cost".
- Admin views that recur: current period spend vs cap, by user and feature, alerts at 80%/100%, CSV export, hard cap that pauses AI (Rovo, Zed, Vercel). Note Cursor/Rovo admit cap enforcement lags — design for pre-request reservation.
- BYOK is common on free/low plans in dev tools (Zed Free) and newer in workspaces (Craft 2026, AFFiNE self-host, Linear).

---

## 4. Data handling

Anthropic
- Commercial Terms: "Anthropic may not train models on Customer Content from Services" (Inputs+Outputs); outputs assigned to customer; DPA incorporated by reference. https://www.anthropic.com/legal/commercial-terms
- Retention: API inputs/outputs deleted within 30 days of receipt/generation; flagged Usage Policy violations up to 2 years; trust & safety classification scores up to 7 years; Files API retained under customer control; ZDR overrides. https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data
- ZDR ("Legacy ZDR"): no prompts/responses stored at rest after response; by request to sales, per organization; Messages + token counting eligible; prompt caching eligible (KV cache in memory for TTL); structured outputs "qualified" (schema cached up to 24h); Batch (29-day), Files, code execution, MCP connector not eligible; Covered Models (Fable/Mythos 5.x) require 30-day retention; flagged content may be kept up to 2 years regardless. https://platform.claude.com/docs/en/manage-claude/api-and-data-retention
- DPA (eff. 2025-02-24): general authorization for listed subprocessors, notice of new ones with 15-day objection window (C.3), SCCs Modules 2/3 (I.1), delete customer data within 30 days of termination (H.1). https://www.anthropic.com/legal/data-processing-addendum
- Subprocessor list published on Trust Center. https://trust.anthropic.com/subprocessors

OpenAI
- API data not used for training unless opted in; abuse-monitoring logs up to 30 days; ZDR / Modified Abuse Monitoring require approval; Responses API stores application state ≥30 days by default (`store`), forced false under ZDR; Chat Completions and Responses ZDR-eligible. https://developers.openai.com/api/docs/guides/your-data

What we should disclose
- Subprocessor list naming Anthropic (managed AI) with purpose/location, and that BYOK/own-endpoint traffic goes to a processor the customer chose (we are not responsible for its terms). Model our DPA on the same mechanics as Anthropic's (notice + objection window for new subprocessors, SCCs, deletion on termination). https://www.anthropic.com/legal/data-processing-addendum
- Per-mode data flow page: managed (Anthropic, no training, 30-day retention, ZDR if we obtain it), BYOK (customer's provider account terms), own endpoint (data leaves to customer's infrastructure). OWASP LLM02 asks for "clear policies on data retention, usage, and deletion" and training opt-out. https://genai.owasp.org/llmrisk/llm022025-sensitive-information-disclosure/
- Avoid stateful features (Batch, Files, OpenAI `store`) on the managed path so ZDR remains possible; set `store: false` when we call OpenAI-shaped Responses endpoints.
- If ZDR is obtained, our server must be the only caller (browser CORS is blocked for ZDR orgs). https://platform.claude.com/docs/en/manage-claude/authentication#browser-based-applications

---

## 5. Security (OWASP Top 10 for LLM Applications 2025)

List: LLM01 Prompt Injection … LLM10 Unbounded Consumption. https://genai.owasp.org/llm-top-10/

- **LLM01 Prompt injection**: constrain behavior, validate output formats deterministically, filter input/output, least privilege with privileged functions in code, human approval for high-risk actions, segregate and label external content, adversarial testing; Scenario 2 = hidden instructions in summarized content make the model insert an image URL that exfiltrates the conversation. https://genai.owasp.org/llmrisk/llm01-prompt-injection/
- **LLM02 Sensitive info disclosure**: access limited to data necessary for the specific user; system-prompt restrictions can be bypassed by injection, so not a control. https://genai.owasp.org/llmrisk/llm022025-sensitive-information-disclosure/
- **LLM05 Improper output handling**: treat model as untrusted user, encode output to prevent JavaScript/Markdown execution, strict CSP, parameterized queries. https://genai.owasp.org/llmrisk/llm052025-improper-output-handling/
- **LLM06 Excessive agency**: minimize extensions, functionality, permissions; execute in the user's context; require user approval for high-impact actions. https://genai.owasp.org/llmrisk/llm062025-excessive-agency/
- **LLM10 Unbounded consumption**: input size limits, rate limits and per-user quotas, timeouts, resource allocation; "denial of wallet". https://genai.owasp.org/llmrisk/llm102025-unbounded-consumption/

Vendor guidance
- Anthropic: put untrusted content only in `tool_result` blocks, label its source, state an untrusted-content policy in the system prompt, JSON-encode untrusted strings, keep own instructions out of tool results, least privilege, optionally screen tool outputs with Haiku + structured output, red-team, monitor. https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/mitigate-jailbreaks
- Anthropic research: even with defenses, ~1% attack success against browser agents "still represents meaningful risk". https://www.anthropic.com/research/prompt-injection-defenses
- OpenAI: design so the impact of manipulation is constrained even when attacks succeed. https://openai.com/index/designing-agents-to-resist-prompt-injection/ ; limit input size, be careful with access granted, use approvals. https://developers.openai.com/api/docs/guides/safety-best-practices ; https://developers.openai.com/api/docs/guides/agent-builder-safety
- Real exfiltration case: EchoLeak (M365 Copilot, CVE-2025-32711) bypassed link redaction with reference-style Markdown and a CSP-allowlisted proxy domain; image auto-fetch leaked data. https://arxiv.org/html/2509.10540v1 ; pattern summary https://simonwillison.net/2025/Jun/11/echoleak/

Concrete mitigations for us
1. Page content = untrusted data: pass retrieved pages as tool results / JSON-encoded blocks labeled with page id + author; system prompt policy; never put page text in system prompt.
2. Exfiltration: AI output rendered through our schema, not raw HTML/Markdown; **no auto-loading external images** from AI output (allow only our attachment host); links from AI output shown with full URL and `rel=noopener noreferrer nofollow`, strip query strings to unknown hosts or require click-through; CSP `img-src`/`connect-src` limited to our origins (EchoLeak shows allowlists must not include open proxies).
3. Edits: AI produces a proposed change (diff/suggestion) the person accepts; applied as their Yjs transaction under their access; no autonomous multi-page edits; undoable.
4. Least privilege: retrieval and tools run with the requesting person's permissions on the server (same access checks as sync); revoked access excluded; guests see only what they may see; no cross-workspace retrieval.
5. Consumption: per-request input cap, max_tokens, timeouts, per-user rate limits, workspace monthly cap enforced by pre-request reservation of worst-case cost then settle on actual usage (cache read/write tokens priced separately), alerts at 80/100%.
6. Endpoint SSRF (option c) as in §2; BYOK keys encrypted at rest, never returned to the client, redacted in logs.

---

## 6. SDK licenses (npm registry, latest as of 2026-12-13)

Fetched from https://registry.npmjs.org/<pkg>/latest
- `@anthropic-ai/sdk` 1.20.0 — Apache-2.0. Deps: `standardwebhooks` (>=1.0.0 <1.4.0; MIT; → `fast-sha256` Unlicense, `@stablelib/base64` MIT), `json-schema-to-ts` (MIT; → `ts-algebra` MIT, `@babel/runtime` MIT), `@opentelemetry/api` (Apache-2.0). Optional peer `zod`.
- `openai` 7.74.0 — Apache-2.0. **No runtime dependencies**; all peers optional (`ws`, `zod`, `undici`, AWS/Google auth libs).
- `ai` (Vercel AI SDK) 7.1.5 — Apache-2.0. Deps: `@ai-sdk/gateway` (Apache-2.0; → `@vercel/oidc` 3.2.0 Apache-2.0), `@ai-sdk/provider` (Apache-2.0; → `json-schema` 0.4.0 **"AFL-2.1 OR BSD-3-Clause"** — elect BSD-3; check license-audit parses OR), `@ai-sdk/provider-utils` (Apache-2.0; → `@workflow/serde` Apache-2.0, `eventsource-parser` MIT, `@standard-schema/spec` MIT). Peer `zod`.
- Providers `@ai-sdk/anthropic` 4.0.120, `@ai-sdk/openai` 4.0.134, `@ai-sdk/openai-compatible` 3.0.105 — all Apache-2.0, deps only provider + provider-utils.
- All within the allowlist. Recommendation: `@anthropic-ai/sdk` for managed/BYOK Anthropic (first-class usage incl. cache tokens) + `openai` (zero deps) with `baseURL` for OpenAI BYOK and option (c); or `@ai-sdk/provider-utils`-level packages if one abstraction is wanted, noting `ai` pulls Vercel gateway/OIDC packages even if unused. Each needs a decision record. Server-side only (packages/ai or apps/server), never in apps/web.
