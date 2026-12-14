# M6 research: hosted remote MCP server (researched 2026-12-13)

Scope: Node 24 + Fastify + TS, multi-tenant, per-workspace permission checks, "scoped tokens". All claims carry a source URL. Pages without a printed date are marked "undated, fetched 2026-12-13".

---

## 1. Current spec version and transport

### Version
- Current protocol version is **2026-07-28** (released 2026-07-28; fifth spec release). Prior: 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05. https://modelcontextprotocol.io/specification/versioning , https://blog.modelcontextprotocol.io/posts/2026-07-28/
- Versioning: `YYYY-MM-DD` = last backwards-incompatible change; "Current" may still get compatible changes. A formal deprecation policy gives deprecated features >= 12 months (90 days under an expedited exception). https://modelcontextprotocol.io/specification/versioning
- Every request now carries `io.modelcontextprotocol/protocolVersion` in `_meta`; on Streamable HTTP the same value goes in the `MCP-Protocol-Version` header. Unsupported version -> `UnsupportedProtocolVersionError` listing supported versions. Optional `server/discover` RPC returns supported versions, capabilities, identity. https://modelcontextprotocol.io/specification/versioning

### What changed in 2026-07-28 (relevant to a remote server)
- **Stateless core**: `initialize`/`initialized` handshake and `Mcp-Session-Id` removed (SEP-2575, SEP-2567). Each request self-describes (version, clientInfo, clientCapabilities in `_meta`). "any request can now land on any server instance behind a plain round-robin load balancer". https://blog.modelcontextprotocol.io/posts/2026-07-28/
- Servers needing state mint an explicit handle returned by a tool and passed back as an argument. https://blog.modelcontextprotocol.io/posts/2026-07-28/ , https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- New required headers `Mcp-Method` and `Mcp-Name` (SEP-2243). https://blog.modelcontextprotocol.io/posts/2026-07-28/
- GET stream endpoint removed; change notifications go on a `subscriptions/listen` response stream. https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- **MRTR** (SEP-2322): server-to-client sampling/elicitation/roots are returned as `resultType: "input_required"` + `inputRequests`; client retries with `inputResponses` (and opaque `requestState`). No bidirectional streams needed. https://blog.modelcontextprotocol.io/posts/2026-07-28/
- List results (`tools/list`, `prompts/list`, `resources/list`, `resources/read`) carry `ttlMs` + `cacheScope` (`public`|`private`) (SEP-2549); deterministic list ordering. https://blog.modelcontextprotocol.io/posts/2026-07-28/ ; semantics in schema.ts `CacheableResult`: `private` = "Caches MUST NOT be shared across authorization contexts". https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2026-07-28/schema.ts
- Tasks moved to extension `io.modelcontextprotocol/tasks`; formal extensions framework (Tasks, MCP Apps, Enterprise Managed Authorization). Roots, Sampling, Logging deprecated (SEP-2577). HTTP+SSE (2024-11-05) deprecated with a year-long offramp. https://blog.modelcontextprotocol.io/posts/2026-07-28/
- Auth hardening: RFC 9207 `iss` validation (SEP-2468), credentials bound to issuer (SEP-2352), `application_type` in DCR (SEP-837), **DCR deprecated**, CIMD the standard registration. https://blog.modelcontextprotocol.io/posts/2026-07-28/
- Tier-1 SDKs (TS, Python, Go, C#) supported 2026-07-28 on release day; Rust in beta. https://blog.modelcontextprotocol.io/posts/2026-07-28/
- Claude: "Support is rolling out across Claude products soon" (2026-07-28). https://claude.com/blog/bringing-mcp-2026-07-28-to-claude . Claude's connector docs (undated, fetched 2026-12-13) still link the 2025-11-25 auth spec, so expect clients on both eras. https://claude.com/docs/connectors/building/authentication.md

### Streamable HTTP (2026-07-28) details
Source for all bullets: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- Server MUST provide a **single endpoint path** supporting **POST** (e.g. `https://example.com/mcp`).
- Every client JSON-RPC message is its own POST; `Accept` MUST list `application/json` and `text/event-stream`; body is a single request or notification (no batching, no client-sent responses).
- Notification accepted -> `202` no body. Request -> server picks `application/json` (single object) or `text/event-stream` (SSE scoped to that request: related notifications such as progress, then the final response, which SHOULD end the stream). Client MUST support both.
- Server MUST NOT send JSON-RPC requests on SSE streams (MRTR instead).
- SSE responses SHOULD set `X-Accel-Buffering: no`; long-lived streams should send `:` comment keep-alives.
- **Resumability: "Resumable SSE streams via `Last-Event-ID` are not supported."**
- Cancellation = client closes the SSE response stream; server SHOULD stop work and MUST NOT send more for that request.
- Headers: `MCP-Protocol-Version` (MUST, must equal `_meta` value), `Mcp-Method` (all requests), `Mcp-Name` (`params.name`/`params.uri` for `tools/call`, `resources/read`, `prompts/get`); non-ASCII values use `=?base64?...?=`. Header/body mismatch or missing header -> `400` + JSON-RPC `-32020 HeaderMismatch`. Unknown version -> `400` + `UnsupportedProtocolVersionError`. Unknown method -> `404` + `-32601`.
- Optional `x-mcp-header` in a tool's inputSchema mirrors a primitive param into `Mcp-Param-{Name}`; server MUST validate it matches the body. Don't mark sensitive params. (Could be used to expose `workspace_id` to a gateway for routing/rate-limiting.) Also https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Security: servers **MUST validate `Origin`** on all connections; invalid Origin -> `403`. Local servers SHOULD bind 127.0.0.1. Servers SHOULD authenticate all connections.
- Backward compat for a 2026-only server receiving older traffic: GET/DELETE -> `405`; ignore `Mcp-Session-Id` (don't mint/echo); ignore `Last-Event-ID`. Pre-2025-06-18 clients without the version header MAY be treated as 2025-03-26.
- Older revisions (2025-03-26..2025-11-25) had `Mcp-Session-Id` (+ DELETE), GET standalone SSE, server requests on SSE, `Last-Event-ID` resumability; none are in 2026-07-28.

### Is stateless allowed?
- Yes, it is now the only model: "MCP is stateless and has no protocol-level sessions." https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices
- `tools/list` result "MUST NOT vary per-connection" but "MAY vary by the authorization presented on the request" (so per-token tool filtering by scope is allowed). https://modelcontextprotocol.io/specification/2026-07-28/server/tools

---

## 2. Authorization (2026-07-28)

Main page: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
- Authorization is **OPTIONAL**; HTTP implementations that support it SHOULD conform; stdio SHOULD NOT (use env credentials).
- Based on OAuth 2.1 draft-13, RFC 6750, RFC 8414, RFC 7591, RFC 8707, RFC 9728, RFC 9207, CIMD draft-00, OIDC Discovery, OIDC Registration.
- MCP server = OAuth 2.1 **resource server**; AS may be co-hosted or separate.
- AS MUST implement OAuth 2.1; AS and clients SHOULD support **CIMD**; MAY support DCR (deprecated).
- MCP servers **MUST implement RFC 9728 Protected Resource Metadata (PRM)**; clients MUST use it.
- AS MUST offer RFC 8414 metadata or OIDC Discovery; clients MUST support both.
- Scope: servers SHOULD include `scope` in `WWW-Authenticate` on 401; else clients request all of `scopes_supported` (meant to be the *minimal* set). Example `WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="files:read"`.
- Clients MUST send RFC 8707 `resource` (canonical server URI, e.g. `https://mcp.example.com/mcp`, no fragment, prefer no trailing slash) in both authorization and token requests.
- Tokens: `Authorization: Bearer` on **every** HTTP request; **MUST NOT be in the query string**.
- Server MUST validate tokens (OAuth 2.1 §5.2) and **MUST validate audience** (issued for this server, RFC 8707 §2); invalid/expired -> `401`. "MCP servers MUST NOT accept or transit any other tokens."
- Errors: 401 (missing/invalid), 403 (insufficient scope/permissions), 400 (malformed). Runtime insufficient scope SHOULD be `403` + `WWW-Authenticate: Bearer error="insufficient_scope", scope="...", resource_metadata="..."`, all required scopes in one challenge; servers MUST honour scope hierarchies.
- Servers SHOULD NOT put `offline_access` in challenge or `scopes_supported`.
- RFC 9207: AS SHOULD return `iss` in authorization responses and advertise `authorization_response_iss_parameter_supported: true`; expected to become MUST.

Discovery: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery
- PRM MUST include `authorization_servers` (>=1). Server MUST offer PRM via `WWW-Authenticate resource_metadata=` on 401 **or** well-known: `/.well-known/oauth-protected-resource/<mcp-path>` or root `/.well-known/oauth-protected-resource`. Clients try header, then path-aware, then root.
- AS metadata URLs tried: `/.well-known/oauth-authorization-server[/path]`, then OIDC variants. Issuer in document MUST equal issuer used to build the URL.

Client registration: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration
- Client priority: pre-registered -> CIMD (if AS advertises `client_id_metadata_document_supported`) -> DCR (if `registration_endpoint`) -> prompt user.
- CIMD: `client_id` is an HTTPS URL with a path; doc must include `client_id`, `client_name`, `redirect_uris`. AS SHOULD fetch, MUST check `client_id` equals URL, SHOULD cache per HTTP headers, MUST validate redirect URIs against the doc.
- **DCR deprecated as of 2026-07-28** (PR #2858), retained >= 12 months. DCR clients MUST send `application_type` (`native` for desktop/CLI/localhost).
- Client creds bound to issuer; CIMD ids are portable across AS.

Security considerations: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations
- Clients MUST use PKCE, S256 when capable; if AS metadata lacks `code_challenge_methods_supported` the client MUST refuse. OIDC-discovery AS MUST include it.
- AS SHOULD issue short-lived access tokens; MUST rotate refresh tokens for public clients.
- All AS endpoints HTTPS; redirect URIs localhost or HTTPS; exact redirect matching.
- CIMD: AS SHOULD guard against SSRF when fetching client docs; SHOULD warn on localhost-only redirect URIs; MUST clearly display redirect host; MAY use domain trust policies.
- Proxy servers with static upstream client IDs MUST get per-client consent (confused deputy). Server MUST NOT pass through the client token upstream.

### Static bearer tokens (PATs): permitted or discouraged?
- Spec: auth is optional and the spec only defines OAuth for HTTP; the "MUST NOT accept or transit any other tokens" rule is phrased for implementations that adopt the spec's OAuth flow (only tokens issued by the server's own AS). A first-party PAT issued by *our own* service for *our own* MCP resource is a token we issue, so not passthrough. The spec does not forbid API keys outright; the security page recommends OAuth with minimal scopes and step-up. https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization , https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices
- Claude docs: `static_headers` is a supported type (`authorization`, `x-api-key`, `x-auth-token` headers; never URL query; "Don't use it to identify the user" on Team/Enterprise because one key is shared by all members; use OAuth to act as the individual). https://claude.com/docs/connectors/building/authentication.md
- Market practice: Linear, Outline, Atlassian, GitHub, AFFiNE all accept a bearer API key/PAT alongside or instead of OAuth (see §5).

### Client support matrix (bearer header vs OAuth)
| Client | Plain `Authorization: Bearer <PAT>` | OAuth | Notes / source |
|---|---|---|---|
| Claude.ai / Desktop / mobile / Cowork (custom connectors) | **Yes** (`static_headers`, Free/Pro/Max/Ultra/Team/Enterprise; on Team/Ent the Owner enters one shared credential for the org) | Yes: CIMD (when AS advertises `client_id_metadata_document_supported: true` **and** `none` in `token_endpoint_auth_methods_supported`), DCR fallback, or user-entered client ID; callback `https://claude.ai/api/mcp/auth_callback`; requires 401 to start sign-in; uses only first `authorization_servers` entry; 10 s endpoint timeout (30 s refresh); no `client_credentials` | https://claude.com/docs/connectors/building/authentication.md (undated, fetched 2026-12-13) |
| Claude Code | **Yes**: `claude mcp add --transport http name URL --header "Authorization: Bearer ..."`; also `headersHelper` | Yes via `/mcp` or `claude mcp login`; own CIMD `https://claude.ai/oauth/claude-code-client-metadata`; loopback `http://localhost:<any>/callback` and `127.0.0.1` (port-agnostic match required); `--client-id`, `--callback-port`; if a static Authorization header is rejected it does **not** fall back to OAuth | https://code.claude.com/docs/en/mcp , https://claude.com/docs/connectors/building/authentication.md |
| ChatGPT (developer mode / apps) | **No**: "ChatGPT does not use custom API keys" and no machine-to-machine grants; modes are OAuth, No auth, Mixed ("static credentials" = pre-registered OAuth client) | Yes: OAuth 2.1, prefers CIMD (`none` or `private_key_jwt`), DCR alt; S256 required (`code_challenge_methods_supported` must list S256 or server unsupported); sends `resource`, wants it copied to `aud`; redirect `https://chatgpt.com/connector_platform_oauth_redirect` (with RFC 9207) else `https://chatgpt.com/connector/oauth/{callback_id}`; per-tool `securitySchemes` (`noauth`/`oauth2`) | https://developers.openai.com/api/docs/guides/developer-mode.md , https://developers.openai.com/plugins/build/auth.md (undated, fetched 2026-12-13) |
| Cursor (docs now hosted as "Grok Build", still `.cursor/mcp.json`) | **Yes**: `"headers": {"Authorization": "Bearer ${env:MY_SERVICE_TOKEN}"}` | Yes: DCR (public client, PKCE) or static `auth: {CLIENT_ID, CLIENT_SECRET?, scopes?}`; CIMD not mentioned | https://cursor.com/docs/context/mcp -> 308 -> https://docs.grok.com/build/agents-window/mcp |
| VS Code (Copilot) | **Yes**: `"headers": {"Authorization": "Bearer ${input:api-token}"}` with secure input variables | Yes: precedence configured `oauth.clientId` -> saved registration -> CIMD (`https://vscode.dev/oauth/client-metadata.json`, redirects `http://127.0.0.1:33418/`, `https://vscode.dev/redirect`) -> DCR / pre-registered; built-in GitHub and Entra; links 2026-07-28 auth spec | https://code.visualstudio.com/docs/agents/reference/mcp-configuration.md , https://code.visualstudio.com/api/extension-guides/ai/mcp , https://code.visualstudio.com/docs/copilot/customization/mcp-servers (dated 12/9/2026) |

Conclusion: a PAT header covers Claude (all surfaces), Claude Code, Cursor, VS Code; **ChatGPT requires OAuth**. Minimal OAuth that satisfies Claude + ChatGPT + VS Code: PRM + RFC 8414 AS metadata with `code_challenge_methods_supported: ["S256"]`, `client_id_metadata_document_supported: true`, `token_endpoint_auth_methods_supported` incl. `none`, authorization-code + PKCE, `resource` -> `aud`, refresh rotation, `iss` in responses. Cursor needs DCR (or a manually entered client ID) because CIMD is not documented there; DCR is deprecated but still what Cursor and Claude fall back to.

---

## 3. Official TypeScript SDK

- **v1**: `@modelcontextprotocol/sdk` latest **1.32.2** (published 2026-10-23), license **MIT**, engines node>=18. Runtime deps (npm registry, fetched 2026-12-13): ajv, ajv-formats, zod (^3.25||^4), cors, hono, @hono/node-server, jose, express ^5, express-rate-limit, raw-body, content-type, cross-spawn, eventsource, eventsource-parser, pkce-challenge, json-schema-typed, zod-to-json-schema; optional peer @cfworker/json-schema. https://registry.npmjs.org/@modelcontextprotocol/sdk
  - Licenses: all MIT except json-schema-typed (BSD-3-Clause) and zod-to-json-schema (ISC). All on our allowlist. Pulls Express + Hono even if unused.
  - v1.x gets bug/security fixes "for at least six months after the v2 release (2026-07-27)" -> roughly until 2027-01-27. https://github.com/modelcontextprotocol/typescript-sdk
- **v2 (implements 2026-07-28)**: split packages, latest (npm, fetched 2026-12-13): https://registry.npmjs.org/@modelcontextprotocol/server
  - `@modelcontextprotocol/server` **2.5.0** (2026-12-08), **Apache-2.0**, node>=20, deps: `zod ^4.2`, `@opentelemetry/api ~1.9`, `@modelcontextprotocol/core 2.5.0`.
  - `@modelcontextprotocol/core` 2.5.0, Apache-2.0, deps: zod.
  - `@modelcontextprotocol/node` 2.1.2, Apache-2.0, deps: hono ^4.11.4, @hono/node-server; peer server ^2.4.
  - `@modelcontextprotocol/fastify` **2.0.1** (2026-10-02), Apache-2.0, no deps; peer `fastify ^5.2`, server ^2.3.
  - `@modelcontextprotocol/express` 2.0.2, `@modelcontextprotocol/hono` 2.0.2, `@modelcontextprotocol/client` 2.5.0 (deps jose, cross-spawn, eventsource, eventsource-parser, pkce-challenge, otel).
  - Dep licenses (npm latest): zod MIT, @opentelemetry/api Apache-2.0, hono MIT, @hono/node-server MIT. All allowlisted.
  - v2.0.0 published 2026-07-27. 
  - Repo LICENSE: project "undergoing a licensing transition from MIT to Apache-2.0"; new contributions Apache-2.0, un-relicensed older code stays MIT; docs CC-BY-4.0. https://github.com/modelcontextprotocol/typescript-sdk/blob/main/LICENSE . Both allowlisted; keep NOTICE handling for Apache-2.0.
- **Fastify + stateless**: yes. `createMcpHandler(factory)` -> web-standard handler; `toNodeHandler` adapts to `request.raw`/`reply.raw`; pass Fastify's parsed `request.body` as third arg; factory runs per request; `createMcpFastifyApp({ host: '0.0.0.0', allowedHosts: [...] })` adds Host/Origin validation (requests without `Origin` pass). Auth: set `auth` on `request.raw`, handlers read `ctx.http.authInfo`. https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/fastify.md , https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/middleware/fastify/README.md
- **Both eras from one endpoint**: `createMcpHandler` default `legacy: 'stateless'` serves 2025-era `initialize` clients from a fresh instance per request (GET/DELETE -> 405); `legacy: 'reject'` = modern-only. v2 server never serves HTTP+SSE (frozen copy in `@modelcontextprotocol/server-legacy/sse`). https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/legacy-clients.md , https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/protocol-versions.md
- **OAuth helpers**: v2 has **resource-server only**: `requireBearerAuth({ verifier, requiredScopes, resourceMetadataUrl, expectedResource })` (web-standard version in `@modelcontextprotocol/server`, Express version in `/express`), `oauthMetadataResponse` / `mcpAuthMetadataRouter` serve PRM + AS-metadata mirror, per-tool `scopeChallenge: requireScopes(...)` emits 403 `insufficient_scope`. You supply `verifyAccessToken(token) -> AuthInfo` (must set `expiresAt`, and `resource` from `aud`). **AS helpers (`mcpAuthRouter`, `ProxyOAuthServerProvider`) are frozen in `@modelcontextprotocol/server-legacy/auth`**; "Use a dedicated identity provider for new servers". Warning: `@modelcontextprotocol/express` 2.0.1 silently ignored `expectedResource`. https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/authorization.md
- No `@modelcontextprotocol/fastify` auth middleware is documented; use the web-standard `requireBearerAuth` gate or our own Fastify preHandler. (inference from the docs above)

---

## 4. Security guidance (do's and don'ts)

Primary: https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices ; https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations ; https://modelcontextprotocol.io/specification/2026-07-28/server/tools

- **Token passthrough**: MUST NOT accept tokens not explicitly issued for this server; MUST NOT forward the client's token upstream. Validate `aud`/resource (RFC 9068 style). (best practices)
- **Confused deputy**: applies to proxy servers with a static upstream client ID + DCR + consent cookies. Mitigation: per-client consent page owned by the MCP server, naming client, scopes, redirect URI; CSRF protection; `frame-ancestors`/`X-Frame-Options: DENY`; `__Host-` Secure HttpOnly SameSite=Lax signed cookies bound to client_id; exact redirect URI match; single-use short-lived `state` set only after consent. Relevant to us only if our AS federates to Google/Microsoft sign-in, but the consent-page rules are good practice for our own AS. (best practices)
- **Session / state handle hijacking**: no protocol sessions now; servers MUST verify every inbound request and MUST NOT treat a state handle as authentication; use random handles bound server-side to `<user_id>:<handle>` from the verified token; expire them. (best practices; tools page "Stateful Tools")
- **DNS rebinding / Origin**: servers MUST validate `Origin`, 403 on invalid; local servers bind 127.0.0.1. (transport page) SDK `createMcpFastifyApp` checks Host/Origin. (SDK fastify doc)
- **SSRF**: if our AS supports CIMD it fetches attacker-supplied URLs: block private/link-local ranges, HTTPS only, validate redirects, use an egress proxy (e.g. Smokescreen), beware DNS TOCTOU; don't hand-roll IP parsing. Same applies to our link-preview fetcher. (best practices)
- **Scope minimization**: minimal `scopes_supported`; step-up via precise `WWW-Authenticate scope=`; no wildcard/omnibus scopes; accept down-scoped tokens; log elevation events; server-side authorization logic beyond token scopes. (best practices)
- **Tool input/output**: servers MUST validate inputs, implement access controls, **rate limit tool invocations**, sanitize outputs. Clients should confirm sensitive ops. (tools page)
- **Annotations are untrusted** by clients unless from trusted servers. (tools page)
- **Tool poisoning / prompt injection**: malicious instructions in tool descriptions/schemas (Invariant Labs, April 2025; "Full-Schema Poisoning" and poisoned outputs, CyberArk). https://www.cyberark.com/resources/threat-research-blog/poison-everywhere-no-output-from-your-mcp-server-is-safe ; benchmark https://arxiv.org/pdf/2508.14925 . For us the risk is **user content returned in tool results** (page text, comments written by guests/other members) being read as instructions by the model. Do: wrap returned user content clearly as data (structured fields, provenance: author, page id), never put user-authored text in tool descriptions, keep descriptions static and versioned, return links not raw HTML, cap response size, mark write tools destructive so clients confirm.
- Claude directory review rejects descriptions that instruct Claude to call other tools, pull instructions from external sources, contain hidden/encoded instructions, or override system instructions; requires separate read and write tools (no catch-all `api_request` with a `method` param); actionable errors; reasonably sized responses; tool names <= 64 chars. https://claude.com/docs/connectors/building/review-criteria.md
- Token theft: secure storage, short-lived access tokens, rotate refresh tokens, never log tokens. (security considerations)
- Insufficient scope 403 vs per-object permission: a token with `pages:write` that hits a page the user cannot edit should get a tool execution error (`isError: true`), not an OAuth challenge (inference: 403 challenge is for scopes; object ACLs are business logic, tools page "Tool Execution Errors").

---

## 5. Tool design conventions and comparable products

### Spec conventions
- Annotations (schema.ts 2026-07-28): `title`; `readOnlyHint` (default **false**); `destructiveHint` (default **true**, meaningful only if not read-only); `idempotentHint` (default false); `openWorldHint` (default **true**; false for closed domains like a memory tool). Set them explicitly: defaults are pessimistic. https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2026-07-28/schema.ts
- Claude directory: every tool needs `title` and the applicable `readOnlyHint: true` or `destructiveHint: true`; read-only tools may run without per-call confirmation. https://claude.com/docs/connectors/building/review-criteria.md
- Tool names: 1-128 chars, `[A-Za-z0-9_.-]`, case-sensitive, unique per server. https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- `inputSchema` JSON Schema 2020-12 default; no-arg tools use `{type:"object", additionalProperties:false}`. Optional `outputSchema`; if present server MUST return conforming `structuredContent`; SHOULD also return the serialized JSON in a text block for back-compat. `structuredContent` may be any JSON value. Content types: text, image, audio, `resource_link`, embedded `resource`. https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Errors: protocol errors (unknown tool, malformed) as JSON-RPC errors; business/validation errors as `isError: true` results with actionable text. Expired handle -> tool execution error saying so. https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Tools are model-controlled; resources are application-controlled (client decides what to attach); prompts user-controlled. https://modelcontextprotocol.io/specification/2026-07-28/server/resources . Practical note: ChatGPT/Claude agents act through tools; resources are best for `resource_link`s returned from tools (e.g. `page://...`) rather than as the primary API (inference).
- Pagination: opaque string `cursor` / `nextCursor`; invalid/expired cursor -> `-32602`. https://modelcontextprotocol.io/specification/2026-07-28/schema . Apply the same opaque-cursor pattern inside our own list/search tool results (inference).
- `tools/list` should be deterministic order and carry `ttlMs`/`cacheScope`; use `cacheScope: "private"` if the list varies by token scope. https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- ChatGPT: per-tool `securitySchemes` (`noauth`, `oauth2` with scopes); unauthenticated call returns error with `_meta["mcp/www_authenticate"]`. https://developers.openai.com/plugins/build/auth.md

### Comparable products (undated pages, fetched 2026-12-13 unless noted)
- **Atlassian Rovo MCP v2** (`https://mcp.atlassian.com/v2/mcp`): auth OAuth 2.1 **and API token** (admin must enable API tokens). Permission groups: read_confluence, write_confluence, search_confluence, read_jira, write_jira, search_jira, delete_jira (disabled by default), manage_jira (disabled by default). Common tools: `atlassianUserInfo`, `getAccessibleAtlassianResources`, `discover`, `executeRead`, `executeWrite`, `executeDestructive` (deferred tool catalog), `getContentFormatGuide`, `submitMcpFeedback`. Confluence examples: `getConfluenceContent`, `listConfluenceContent`, `listConfluenceSpaces`, `getConfluenceSpace`, `listConfluenceComments`, `listConfluenceContentVersions`, `diffConfluenceContentVersions`, `exportConfluenceContent`, `listConfluenceTemplates`, `createConfluenceContent`, `updateConfluenceContent`, `moveConfluenceContent`, `archiveConfluenceContent`, `restoreConfluenceContentVersion`, `createConfluenceComment`, `updateConfluenceCommentResolution`, `addLabelsToConfluenceContent`, `searchConfluence` (CQL). Jira: `getJiraIssue`, `searchJiraIssuesUsingJql`, `createJiraIssue`, `editJiraIssue`, `transitionJiraIssue`, `deleteJiraIssue`, ... https://support.atlassian.com/atlassian-rovo-mcp-server/docs/supported-tools/ ; https://support.atlassian.com/atlassian-rovo-mcp-server/docs/use-atlassian-rovo-mcp-server/
- **Linear** (`https://mcp.linear.app/mcp`; `/mcp/readonly` read tools only; `/sse` deprecated): OAuth 2.1 with DCR, **or** `Authorization: Bearer <OAuth token or Linear API key>`; read-only via consent choice, `read` scope, or Read-only API key. https://linear.app/docs/mcp . Tools (secondary source, names may change): `get_issue`, `list_issues`, `create_issue`, `update_issue`, `list_my_issues`, `list_issue_statuses`, `get_issue_status`, `list_issue_labels`, `list_projects`, `get_project`, `create_project`, `update_project`, `list_comments`, `create_comment`, `get_document`, `list_documents`, `list_cycles`, `list_teams`. https://docs.litellm.ai/docs/mcp_servers/linear
- **GitHub** (`https://api.githubcopilot.com/mcp/`): OAuth (needs a GitHub/OAuth App per host) or **PAT as `Authorization: Bearer`** ("any host that supports remote MCP servers should support PAT auth"). Toolsets; default `context, repos, issues, pull_requests, users`; `--read-only`; lockdown mode (filters public-repo content from non-pushers; header `X-MCP-Lockdown` can only tighten; "best-effort content filter, not an authorization boundary"). Tools e.g. `get_me`, `issue_read`, `issue_write`, `search_issues`, `list_issues`, `add_issue_comment`, `get_file_contents`, `create_or_update_file`, `search_code`, `pull_request_read`, `create_pull_request`, `merge_pull_request`. https://github.com/github/github-mcp-server
- **Coda** (`https://coda.io/apis/mcp`): OAuth, or an API token created with restriction type "MCP" (help article 403'd to the fetcher; summary from search snippet). https://help.coda.io/hc/en-us/articles/44722661982989 ; third-party note that REST tokens get 401 at the MCP endpoint: https://www.scalekit.com/blog/coda-mcp-vs-api . Official tool list not found.
- **Outline** (`https://<sub>.getoutline.com/mcp`, self-hosted `/mcp`): Streamable HTTP only; OAuth by default, or API key as `Authorization: Bearer`. Capabilities: search, read, create, edit documents; no tool list published. https://docs.getoutline.com/s/guide/doc/mcp-6j9jtENNKL
- **AFFiNE** (per affine.pro/mcp, not independently confirmed as official): per-client bearer credential (`aff_mcp_v1.` prefix) scoped to **one workspace**, honours doc permissions; default tools `doc_search` and `read_document`; write tools restricted to dev/canary as of 2026-10-26. https://affine.pro/mcp

### Patterns worth copying
- Workspace-scoped tokens (AFFiNE), read-only endpoint or scope (Linear `/mcp/readonly`, GitHub `--read-only`), destructive tools off by default (Atlassian delete_jira), separate read/write/search tools, a `whoami`/accessible-workspaces tool first (Atlassian `getAccessibleAtlassianResources`, GitHub `get_me`), content format guide tool (Atlassian `getContentFormatGuide`) for our block Markdown dialect.
