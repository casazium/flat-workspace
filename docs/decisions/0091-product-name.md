# 0091: The product's name, Decklepad

- Status: accepted (trademark clearance pending)
- Date: 2026-12-16
- Evidence: `apps/server/src/product.ts` (`PRODUCT_NAME`, `PRODUCT_ID`); `apps/web/src/install/manifest.ts` (`APP_NAME`); `apps/web/index.html`; `apps/server/src/mail.ts` (the sign-in email), `oauth/route.ts` (the MCP resource's name), `mcp/tools.ts` (the MCP server's name), `stripe/api.ts` (Stripe's app info and portal label), `admin/admin.ts` (`stripe-setup`'s product names)
- Plan: [proposal v3](../research/proposal-v3.md): "Pick the brand after a trademark search, then file the mark and register the domain."

## Context

The product has run under a working name: "flat-workspace" in the repository and "Workspace" in the browser tab and the installed app. Partners are using it on staging, and billing (decisions 0089 and 0090) puts a name on invoices.

## Decision

- **The product is called Decklepad, a casazium product** with its own domain, decklepad.com, as casazium's other products have theirs. A deckle edge is the soft, untrimmed edge of handmade paper, the mark of a real notebook page; a pad is the notebook itself. The name says what the product is without echoing another note-taking product's name.
- **How it was chosen:** about 400 candidates checked for (a) an unregistered `.com` for the exact name, (b) software or companies using the name, and (c) software products or marks using each part of it, since a competitor's name inside ours (as "Lark" in one candidate) is as much a problem as the whole. For Decklepad:
  - decklepad.com was unregistered and is now ours (registered 2026-12-16); decklepad.io, .co, .ai, .net and .org looked unregistered too, as did the npm name.
  - No product or company is called Decklepad.
  - The marks with "deckle" found: an application for DECKLE (serial 50085299, filed 2026-09-02) covering household storage containers (class 21), and DUTCH & DECKLE for paper goods (class 16). Neither covers software.
  - Software named Deckle: an event-engagement app (deckle.app), in a different market.
- **Not done yet:** a lawyer's clearance search (other countries and unregistered use included) and filing the mark. Until then the name is used, not registered.
- **Where the product says its name:** the browser tab and link previews, the installed app, the sign-in email's subject and text, the MCP server's name and its OAuth resource, Stripe's app info (sent with each request), and the products `stripe-setup` makes ("Decklepad Starter", "Decklepad Team", "Decklepad Business"). The server keeps it in one place, `apps/server/src/product.ts`; the web app in `APP_NAME`.
- **What keeps the working name:** the repository, casazium/flat-workspace (the code stays under the casazium organization), the `@workspace/*` package scope, Better Auth's `appName` (seen by nobody: no passkey or two-step sign-in uses it), the link token audience (`flat-workspace-link`: changing it would close every open shared link), the offline caches' names (changing them would drop every device's offline copy), Stripe metadata keys, and the database. They are internal, and renaming them would cost users something for no gain they can see.
- **"Workspace" stays as a word** for a team's space (the workspace switcher, "Move to workspace", "your workspace"): it is the thing, not the product.

## Consequences

- Stripe keeps a product's name once made: products `stripe-setup` made before this change keep their plan-only names until renamed in Stripe's dashboard. On staging there are none yet (billing is off until it has keys). The billing portal's configuration takes the new label (`decklepad`, seen only in Stripe's dashboard) when it is made; one made earlier keeps its old label, and is still found by its metadata.
- The mail sender's display name is configuration: `MAIL_FROM` should read `Decklepad <address>`.
- Moving the app to decklepad.com is separate work: links in mail, sign-in cookies, the mail service's sender domain, the Stripe webhook endpoint, connected apps' redirect addresses and the Slack app all depend on the address.
- If clearance turns the name down, the change is these few places and this record.
