# 0101: security.txt

- Status: accepted
- Date: 2026-12-18
- Evidence: `apps/server/src/security-txt.ts` and its test; `apps/server/src/config.ts` (`SECURITY_CONTACT`); `deploy/staging/Caddyfile` (`/.well-known/security.txt` goes to the server); both compose files and `deploy/staging/.env.example`.
- Plan: the partner documents' security address ([security-overview.md](../partners/security-overview.md)); [RFC 9116](https://www.rfc-editor.org/rfc/rfc9116).

## Context

- **Researchers look for where to report a problem at `/.well-known/security.txt`** (RFC 9116). The partner documents give our address, but nothing on the site did. A request for that path got the app's page, since the proxy answers any unknown path with it.
- **RFC 9116 requires `Contact` and `Expires`,** and asks that `Expires` be less than a year ahead. A file in the build would go stale: past its date, a reader is told to distrust it.
- **Deployments differ.** Staging and production report to us; a self-hosted server reports to whoever runs it. A contact baked into the build would be ours on every server.

## Decision

- **The API server serves it from a setting, `SECURITY_CONTACT`:** an email address (with or without `mailto:`) or an https URL. Anything else stops the server from starting, so a typo is never published. Empty serves none: a 404, never the app's page.
- **`Expires` is 180 days from the start of the current day (UTC),** worked out for each request. It is always ahead and under a year, and the same all day, so caches hold one version a day. The file is as current as the deployment's setting, which is the source of truth.
- **The fields:** `Contact`, `Expires`, `Preferred-Languages: en`, and `Canonical`, the file's address on `PUBLIC_URL`. Plain text, cached for a day. No PGP signature or key: none exists yet, and reports may come in plain email.
- **Caddy sends the one path to the server,** as it does the OAuth metadata; Vite's development server does the same.

## Consequences

- Each deployment sets `SECURITY_CONTACT`; staging and production use `security@decklepad.com`, the partner documents' address.
- A rolling `Expires` says the contact is current as long as the server runs with it. Whoever changes the address changes the setting, and the file follows at the next deploy.
- Adding an `Encryption` key or a `Policy` page later is a field in `securityTxt` and its test.
