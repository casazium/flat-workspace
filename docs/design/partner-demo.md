# Partner demo: import check and flat-price calculator

Status: **draft 2, after two independent reviews (Opus, Fable); for the product owner.** The first things a design partner can use (proposal v3, "Go-to-market and design partners"). Both are public tools that connect to no other product.

## Goal

A team that pays per seat today should, in a few minutes, see two things:

1. **What it would pay with us** as it grows, next to what it pays now.
2. **What would happen to its content** if it moved: from an export of its current tool (Markdown, CSV or HTML), what carries over exactly, approximately, or not at all.

The second answers the proposal's largest risk, "moving without a direct importer is too much work". Success: the check has run on at least 3 partner exports by week 6, counted by reports produced in interviews and reports partners send us (there's no telemetry).

## What review changed

Draft 1 put the import check in the browser from the start. Both reviews found that this is the right end state but the wrong first step:

- **Identical results across hosts don't come free.** Paths and property names use each engine's Unicode version (`normalize`, `\p{…}`, `toLowerCase`), browser worker stacks are smaller than Node's 8 MB, and one remark dependency resolves to a DOM-only build in browser bundles. Proving parity needs runs in real Chromium, WebKit and Firefox.
- **A browser can't contain a runaway parser.** In Node a worker that runs out of memory fails one file; in a browser it can take the tab down. The importer's design treats the worker memory limit as a required backstop (parse5 exhausts memory on 32 KB of nested formatting).
- **ZIP limits can't trust declared sizes.** Headers can lie, so inflation must be bounded by bytes actually produced, and names, encodings and archive noise (`__MACOSX/`, `._*`, `.DS_Store`) need rules.

None of this blocks the browser version, but all of it sits between today and a first partner conversation. So the work is split in two phases.

## Phase 1: usable in interviews (small)

### 1a. The flat-price calculator, in `apps/web`

`apps/web` (React + Vite, as planned) starts with one public route, `/pricing`. No importer, no server.

**Inputs:** members (1 to 500), guests or contractors who need a paid seat on the team's current tool (0 to 5,000; agencies are the first channel and pay most for these), and the current price per seat per month. Our plans include unlimited guests, so guests add to their current cost only.

**Output:**

- what the team pays now, and on the plan that fits it (proposal pricing: Free up to 3 members, Starter $39 up to 10, Team $99 with fair use to 100, Business $249), per month and per year (×12; we publish no separate annual price);
- for each paid plan, **"cheaper from N seats"**, as in the proposal's break-even table: the smallest N with N × seat price > plan price, computed in integer cents (exact division is a tie, not a saving: at $33 a seat Team ties at 3 and is cheaper from 4);
- the **ranges** where the fitted plan is cheaper or dearer than today, because the fitted cost is a step function and can cross more than once (at $5 a seat: cheaper at 8–10, dearer at 11–19, cheaper from 20), including "always cheaper" and "not cheaper within 500";
- a chart of both costs from 1 to max(120, 2 × team), capped at 500, so the Business step shows, with the team marked.

The wording never claims "the gap widens with every hire": at plan boundaries it doesn't.

Prices are one data file, marked as proposals with a date. The calculator accepts `?members=`, `?guests=` and `?seat=` (numbers only, validated), so a marketing page can link to it with any figures.

**Clean room.** Product code names no other product (CLAUDE.md), so the comparison is with "your current per-seat price". The proposal's side-by-side with a named competitor's published prices is deliberately left to a marketing page outside `apps/` and `packages/`, not part of this work.

### 1b. The report model, in `packages/import`

Everything about turning an `ImportBundle` into a report a person can read lives in `packages/import` (no UI imports), so the CLI now and the browser page later share it:

- **Typed reasons.** Today `construct` and `reason` are free strings, several built from run-time text (`importer.ts:365`, `pool.ts:39`, `handler.ts:61`, readers). Each becomes a stable code plus parameters, with the English generated from the code by a table typed `satisfies Record<ReasonCode, …>`, so a missing sentence is a compile error. Raw error messages go into a parameter shown only in "details". The fidelity score and baseline must not move; a test checks it.
- **`checkReport(bundle)`:** pages and folders, databases with row counts, attachments, counts by outcome, and the share that carried over exactly (rounded down, and never 100% while anything changed); approximate, skipped and failed items in plain words, merged where they read the same, with counts, files, sample lines, technical details and excerpts; each CSV's columns with inferred type, confidence and candidates.
- **`toMarkdown(report, { details })`:** the saveable report. File, table and column names and excerpts are partner content, so they are left out unless asked for (tables and columns show as "Table 1", "Column 1"); when included, each is fenced with a backtick run longer than any inside it. The report carries the reader version and date, so reports from different weeks compare.

Tool-specific naming in partners' exports (id suffixes on file names, repeated CSV views) is reported as it is. Nothing special-cases another product's format; the interview script tells partners titles may look raw.

### 1c. A local command: `pnpm --filter @workspace/import check <folder>`

A small Node command runs the existing importer (Node host, unchanged, with its memory and stack limits) on an export folder and prints the report, or writes the Markdown with `--out`. Folder input only: we unzip a partner's export with the operating system's tools first, so phase 1 has no ZIP code. It ignores `__MACOSX/`, `._*`, `.DS_Store`, `Thumbs.db` and `desktop.ini` and lists them as "ignored system files". This filter sits in the input layer, not the importer, so bundles and the fidelity baseline don't change.

Partner exports are handled only on our machine, only with the partner's permission, never committed (CLAUDE.md fixtures rule), and deleted after the interview.

**Phase 1 is done when** the calculator runs locally with the dev server, `check` produces a correct report on an in-house sample workspace written for the demo, and all checks pass.

## Phase 2: the self-serve browser check (larger, after phase 1 is in use)

The `/check` page, where a partner drops a ZIP or folder and nothing leaves their browser. It needs, from the reviews:

- **Entry points, not defaults.** `importFiles` core takes a required host; `@workspace/import/node` binds `ParsePool` and `node:crypto`, `@workspace/import/browser` binds Web Workers and `@noble/hashes`. Hashing is bound inside each worker bundle, because ids are computed there (`readers/csv.ts`) and a function can't cross `postMessage`. `text.ts` splits into pure text helpers and hashing. CI builds the browser entry, so any `node:` import fails the build.
- **Parity, proven in real engines.** A Playwright test runs every golden workspace through the browser host in Chromium, WebKit and Firefox and compares a hash of each bundle with Node's. New fixtures add NFD file names, ignorable characters in property names, named entities and deep nesting. The guarantee is stated as "identical for the same Unicode version, excluding backstop outcomes" (deadline, stack overflow, memory). Stack overflow becomes a backstop outcome, or a deterministic depth limit is sized to the smallest browser stack. The remark dependency that has a DOM-only browser build is resolved to its table-based build.
- **A browser size profile.** Lower `totalBytes` and held-output limits, one parse worker, `File` handles read one job at a time, and attachments counted by size without being read. The page writes "now checking X" before each file, so after a tab crash it can say which file did it and offer to retry without it. A Playwright test runs the importer's adversarial regression files through the browser host and expects a fallback, not a crash.
- **ZIP reading** bounded by bytes actually inflated: the central directory read once and capped at `LIMITS.files` entries; each entry inflated by a streaming inflater with running per-entry and total counters; encrypted entries, symlinks and methods other than store or deflate refused with a reason; names decoded as UTF-8 if valid, otherwise CP437, with the Info-ZIP Unicode path field honoured. Raw names go to `importFiles`, whose path rules already report bad ones per file. Tests include ZIPs that under-declare sizes and use data descriptors.
- **One root rule** for ZIP, folder and loose files: strip a leading `/`, and strip one top-level folder when every entry shares it. Folder enumeration loops `readEntries` until it returns empty.
- **Enforced privacy.** A CSP with `connect-src 'self'`, no analytics or third-party fonts, and a Playwright test that fails on any network request during a check.
- **Its own decision records:** the browser-only choice and host split, `fflate` or another ZIP reader (after checking it can inflate by stream with a counter, not from a preallocated declared size), and `@noble/hashes`.

Phase 2 gets its own design pass and review before it's built.

## Dependencies (phase 1)

One decision record per dependency or choice, each after the license check:

| Package | Use | License |
| --- | --- | --- |
| `react`, `react-dom` | `apps/web` UI | MIT |
| `vite`, `@vitejs/plugin-react` | Build and dev server (Vite is already in the repo) | MIT |
| `@testing-library/react` | Component tests (`happy-dom` is already in the repo) | MIT |
| `@playwright/test` | End-to-end test of `/pricing` (already used by a spike) | Apache-2.0 |

No charting library: the chart is a small hand-written SVG.

## Tests (phase 1)

Every test file has positive, negative and edge-case suites. The shared Vitest config widens `include` to `.tsx` sources and tests, so UI code is run and counted toward coverage (today it would be neither). Calculator logic, report model and CLI input are pure modules with their own tests.

- **Calculator:** plan choice at 3/4, 10/11 and 100/101 members; "cheaper from N" for every plan at $10 and $20 (the proposal's table: 4/2, 10/5, 25/13) and at exact-division prices ($33, $13, $9.90); crossing ranges at $2, $5 and $9 a seat, checked against hand-written expected ranges; guests added; zero, negative, non-numeric, fractional-member and very large inputs refused with a message; URL parameters validated.
- **Report model:** typed reasons cover every code (compile time) and the fidelity baseline is unchanged; summary counts and the saved Markdown compared with hand-written golden output for one small fixture, not with the same function; excerpts left out by default; a backtick-heavy excerpt fenced correctly.
- **CLI:** system files ignored and listed; an empty folder and a folder of unsupported files explain themselves; a missing path and a file instead of a folder fail with a message.
- **End to end (Chromium):** `/pricing` shows the expected figures for three team sizes, waiting on values that are wrong before the inputs change. Run when timing work on this machine is clear.

## Demo script

`docs/demos/partner-demo.md`:

1. Start the dev server, open `/pricing?members=25&seat=20` (Team at $99 against $500 a month), then try an agency with 15 members and 60 contractors.
2. Run `check` on the in-house sample workspace (`fixtures/open-formats/demo-workspace`, written for this) and walk through the report and the saved Markdown.

## Build order

1. `apps/web` scaffold with the calculator, so interviews can use it first.
2. Typed report reasons in `packages/import`, with the fidelity baseline unchanged.
3. The report model and the `check` command, with the demo workspace.
4. Demo script, end-to-end test, decision records.

Each step is a small pull request that leaves the repo buildable and tested.

## Questions for the product owner

1. **Phases:** calculator and a local `check` command first, the self-serve browser page second, as recommended?
2. **Competitor comparison:** leave it to a marketing page later, as recommended, or have one now?
3. **Hosting:** is there a domain or static host for the calculator, or is local plus a shared screen enough for the first interviews?
