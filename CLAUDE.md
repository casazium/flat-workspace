# CLAUDE.md

A block-based team workspace with flat per-workspace pricing, open formats in and out, and AI at cost.
The full plan is in [docs/research/proposal-v3.md](docs/research/proposal-v3.md). Open week 0–2 work is in [docs/tasks.md](docs/tasks.md).

## Standing rules

- **Never use Notion technology.** No Notion API, SDK or packages; no code that handles Notion's file formats; no Notion workspaces, templates, assets, docs or UI copy; don't consult Notion's product when designing a feature. Importers handle open formats (Markdown, CSV, HTML) generically. `pnpm clean-room` must pass.
- Notion's name may appear in marketing and in `docs/research`, never in product code (`apps/`, `packages/`).
- Add a dependency only after checking its license against the allowlist and writing a decision record in `docs/decisions`. Never install from paid registries: `pnpm license-audit` blocks `@tiptap-pro/*` by name, and no exception can unblock it. Don't copy code from TipTap Pro docs or examples either; comments, history and DOCX export are ours to build.
- **The document format is ours, not the editor's.** Page bodies are stored as Yjs documents holding a ProseMirror schema we define in `packages/editor`. Only `packages/editor`, `apps/web` and `spikes/` may import `@tiptap/*` (`pnpm boundaries` enforces it); storage, sync, import, export and every other package work with our schema, `prosemirror-*` and `y-prosemirror`. Never store TipTap's JSON output or TipTap-only attributes. Replacing TipTap must mean rewriting the editor wrapper, not migrating data.
- Never add GPL, AGPL, SSPL, BUSL, FSL or source-available code, including transitive dependencies. `pnpm license-audit` must pass.
- Rich text goes in Yjs; anything with rows goes in Postgres and the relational sync engine. Never put database rows in Yjs documents.
- Permission checks happen on the server only. Every sync scope and document connection checks access, and revocation sends purge events.
- **Testing is not optional.** Every test file has three suites, and `pnpm test-policy` fails CI otherwise:
  - `describe("positive", …)`: valid inputs and expected behavior;
  - `describe("negative", …)`: invalid input, errors and rejected paths;
  - `describe("edge cases", …)`: boundaries (empty, one, maximum, just over), unusual but valid input (whitespace, Unicode, very long values), repeated or out-of-order calls, timing, and state left behind after a failure.

  Make sure a test can actually fail: a test that passes by accident (asserting on a property that doesn't exist, polling for a condition that is already true) is worse than none. Coverage is enforced per package in CI: 90% of lines, statements and functions, and 85% of branches. Never lower a threshold or exclude code to make a build pass; write the missing tests. Import changes must also not lower any construct's fidelity score.
- Keep the importer, formula engine, exporter and notifier in their own packages, with no UI imports.
- Fixtures are written in-house. Never commit files a partner uploaded.
- Prefer small pull requests that each leave the repo buildable and tested.
- Don't copy another product's name, branding or proprietary assets.

## Keep the option of cells

We are not building cells: separate copies of the system, each holding some workspaces ([decision 0192](docs/decisions/0192-keep-the-option-of-cells.md)). New work keeps them possible:

- A new table that holds workspace data has its own `workspace_id`, `NOT NULL` and never changed. Any other new table goes on the exception list in `packages/db/src/workspace-tables.test.ts`, with a reason.
- No query, job, constraint or foreign key needs rows from two workspaces. A feature that must gets a decision record and lives in the one place that record names. Server-wide totals can be added up from several databases.
- Workspace tables may reference `auth."user"(id)` and nothing else in `auth`, and say what happens when the account is deleted. Workspace queries don't join `auth`.

## License policy

- Allow: MIT, MIT-0, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, PostgreSQL, Unlicense, CC0-1.0, BlueOak-1.0.0.
- Review manually: MPL-2.0, LGPL (any version). Record the decision, then add the package to `tools/license-audit/exceptions.json`.
- Data exception: Unicode-3.0 is allowed only for Unicode Character Database files and tables generated from them, with the license notice kept ([decision 0010](docs/decisions/0010-unicode-data.md)). Packages and code under Unicode-3.0 stay denied unless they have their own decision record.
- Deny everything else, including GPL, AGPL, SSPL, BUSL, FSL, Elastic License and "commercial or GPL" dual licenses.

## Repository layout

```text
/apps/web               React + Vite client: the workspace, invite sign-in, offline shell and pricing calculator
/apps/server            Fastify API: accounts (Better Auth, sign-in codes, invites), M1's page list; later MCP and import jobs
/apps/sync              Hocuspocus service for page bodies, with the update gate
/apps/zero-cache        Relational sync service (Zero or PowerSync)     (not yet created)
/packages/schema        Block, property and view types; Zod schemas
/packages/db            Postgres migrations shared by the services; per-test databases
/packages/tokens        Signed session tokens (HS256), issued by apps/server, verified by apps/sync
/packages/access        Who can see and change what: roles, guest visibility, Private pages, links, the guest table
/packages/editor        Our document schema and Yjs encoding; the TipTap wrapper at @workspace/editor/tiptap
/packages/import        Open-format readers, intermediate form, fidelity score
/packages/export        Markdown + YAML exporter and re-importer        (not yet created)
/packages/formula       OpenFormula-based parser and stored forms; evaluator in M3
/packages/notify        Who is told of mentions, replies and new threads; excerpts; the email's text and HTML, and Slack's message
/deploy/staging         Docker Compose and Caddy for a staging VM (decision 0015)
/deploy/coolify         The same stack for a Coolify server (decision 0015)
/docs/decisions         One decision record per dependency or design choice
/docs/research          Market research and competitor notes
/tools/license-audit    pnpm licenses JSON + allowlist check
/tools/clean-room       No Notion packages or API domains; no Notion names in apps or packages
/tools/advisories       Better Auth's own advisories against the pinned versions (weekly in CI)
/fixtures/open-formats  Golden-file workspaces written in-house
```

## Commands

```bash
pnpm install
pnpm test            # vitest with coverage thresholds in every package
pnpm test-policy     # every test file has positive, negative and edge-case suites
pnpm boundaries      # only packages/editor, apps/web and spikes/ import the editor library
pnpm typecheck       # tsc --noEmit in every package
pnpm license-audit   # fails on licenses outside the allowlist and on @tiptap-pro packages
pnpm clean-room      # fails on Notion technology
docker compose -f spikes/row-sync/docker-compose.yml up -d --wait postgres powersync   # local Postgres (and the spike's PowerSync)
pnpm --filter @workspace/db migrate                                  # apply migrations to DATABASE_URL
docker compose -f spikes/row-sync/docker-compose.yml up -d --wait powersync-app   # the product's PowerSync on :8090, after migrating
pnpm --filter @workspace/sync dev                                    # page-body service on :4322 (development secret)
pnpm --filter @workspace/server dev                                  # API on :4323 (development secret)
pnpm --filter @workspace/server admin invite w_demo Demo --role owner  # create a workspace and print an invite link; sign-in codes go to a mail file in development
pnpm --filter @workspace/web dev                                     # the app on :4320, proxying /api and /sync
```

TypeScript runs directly on Node 24+ (type stripping), so tools have no build step. Use only erasable TypeScript syntax (no enums, namespaces or parameter properties) and `.ts` extensions in relative imports.

## Definition of done for each milestone

- acceptance criteria pass in CI
- the license audit and clean-room check are clean
- a short demo script exists
- decision records are up to date
- the fidelity score has not dropped

## Working mode

Plan each milestone first and get the plan reviewed, then build in small steps. Run the tests, the license audit and the clean-room check after every change.
