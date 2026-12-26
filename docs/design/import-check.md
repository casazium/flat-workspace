# The import check: a self-serve page

Status: **accepted (2026-12-10), with the recommended answer to every question below.** Phase 2 of [the partner demo](partner-demo.md), due live by week 6 (3 January 2027) in [the re-plan](replan-week-2.md). Phase 1, the local `check` command, is built ([decision 0013](../decisions/0013-import-check-report.md)).

## Goal

A team drops the export of their current tool (a ZIP, a folder, or loose Markdown, CSV and HTML files) on a public page, and gets a report of what would come across exactly, approximately or not at all, with a plain reason for each. **Nothing leaves their browser.** It is the second lead magnet beside [the pricing calculator](/pricing), and the first thing a prospective partner can try without us on a call.

What it is for, in order:
1. Recruiting: a team sees, on their own data, that moving is realistic, and has a reason to talk to us.
2. Evidence: the reports partners choose to send us show which constructs matter in real exports (the proposal's "10 partner uploads" acceptance for M4).
3. Honesty: the page shows our published fidelity score per format next to their result.

Not in scope: importing into a workspace (M4, after this), export, accounts, storing anything on our servers.

## What exists

- `importFiles(input)` in `packages/import`: files in, an `ImportBundle` (intermediate form plus a report item per construct) out. Readers for Markdown (remark), HTML (parse5) and CSV (our own), with deterministic limits (`LIMITS`).
- `checkReport` and `toMarkdown` in `packages/import/src/check/`: a bundle to a readable report, with a plain sentence for every reason code.
- Only two pieces are tied to Node: the parse pool (`pool.ts`, `node:worker_threads`, with memory and stack limits per worker) and hashing (`text.ts`, `node:crypto`). The readers, the builder and the report already run anywhere.

## Design

### 1. Hosts: one core, two entry points

`importFiles` takes a required `host` with two things: how to run parse jobs, and how to hash.

- `@workspace/import/node` binds `ParsePool` and `node:crypto`. The CLI, the fidelity suite and later the server's import jobs use it, and their results don't change (the fidelity baseline is the test).
- `@workspace/import/browser` binds one Web Worker at a time and `@noble/hashes` (MIT, already in the lockfile through another package; it gets its own decision record as a direct dependency). Hashing is bound inside the worker bundle, because ids are computed there and a function can't cross `postMessage`.
- `text.ts` splits into pure text helpers and hashing. A CI step bundles the browser entry with Vite and fails on any `node:` import.

### 2. The same answer in every browser

The promise: **for the same files, the browser gives the same bundle as Node**, excluding outcomes from backstops (deadline, memory, stack), and for engines on the same Unicode version.

- A Playwright test runs every golden workspace in `fixtures/open-formats` through the browser host in **Chromium, WebKit and Firefox**, and compares a hash of each bundle with Node's.
- New fixtures, written in-house: NFD file names, ignorable characters in property names, named HTML entities, and deep nesting.
- `decode-named-character-reference` has a DOM-based browser build. Vite is told to use its table-based build, so entity decoding is the same code everywhere.
- Browser worker stacks are smaller than Node's 8 MB. `walkDepth` and `buildDepth` already bound recursion; the test above runs the deep-nesting fixtures to prove they fit the smallest stack, and a stack overflow becomes a "failed, too deeply nested" outcome rather than a crash.

### 3. A browser size profile

A browser can't contain a runaway parser the way a Node worker's memory limit can: running out of memory may take the tab down. So the browser runs inside tighter limits:

| | Node | Browser |
|---|---|---|
| Whole export | 500 MB | 200 MB |
| Parse workers | 2 | 1, recreated after each failure |
| Parsed output held | 300 MB | 100 MB |
| Attachments (images, PDFs) | read and hashed | counted by size, never read |

- Files are read one job at a time from their `File` handles, so the export is never all in memory.
- Before each file the page records "now checking X" in `sessionStorage`. After a tab crash, the reloaded page says which file it was and offers to check again without it.
- A Playwright test runs the importer's adversarial regression files (`regressions.test.ts`) through the browser host and expects a reported fallback, not a crash.

### 4. Reading ZIPs safely

Most tools export a ZIP. The reader trusts nothing the archive declares:

- The central directory is read once and capped at `LIMITS.files` entries.
- Each entry is inflated by a streaming inflater, with running per-entry and total byte counters checked against the size profile **as bytes are produced**, not against declared sizes. Tests include archives that under-declare sizes and use data descriptors.
- Encrypted entries, symbolic links, and compression methods other than store and deflate are refused with a reason.
- Names are decoded as UTF-8 if valid, otherwise as CP437, honouring the Info-ZIP Unicode path field. Raw names go to `importFiles`, whose path rules already report bad ones per file.
- Archive noise is ignored and listed: `__MACOSX/`, `._*`, `.DS_Store`, `Thumbs.db`, `desktop.ini` (the same filter as the CLI). So are folders whose name starts with a dot ([0167](../decisions/0167-hidden-folders-and-math-on-import.md)).
- **One root rule** for ZIP, folder and loose files: strip a leading `/`, and strip one top-level folder when every entry shares it. Dropped folders are walked by looping `readEntries` until it returns nothing.
- Library: **fflate** (MIT), if its streaming `Inflate` can be driven chunk by chunk with our counters rather than allocating from a declared size; checked in the first PR, with a decision record. If it can't, we write the ZIP container parsing ourselves (it is small) and use fflate only to inflate.

A ZIP inside the ZIP is counted as an attachment, not opened.

### 5. The page

`/check/` (`/check` redirects there), built from `apps/web` on its own, so it loads no workspace code: no sign-in, no socket. [Decision 0059](../decisions/0059-the-check-page.md) records how.

1. **Drop zone:** "Drop your export here: a ZIP, a folder or files. Nothing leaves your browser." With a short list of where to find the export in common tools, written generically ("Markdown and CSV export", "HTML export"), naming no product.
2. **Progress:** files checked of total, the current file, and a cancel button.
3. **The report** (from `checkReport`):
   - a headline: how many pages, databases and attachments, and the share of constructs that come across exactly;
   - three groups, **exact**, **approximate** and **not carried over**, each construct with its count and plain reason, expandable to the files it occurs in;
   - our published fidelity score for each format beside theirs, from the fidelity suite's baseline, built into the page at build time;
   - **Download the report** (Markdown, as the CLI writes it, with file names; a second button leaves file names out).
4. **Next step:** "Want help moving? Send us the report" (see question 2).

The page works offline once loaded, has no analytics, and uses no third-party fonts.

### 6. Privacy, enforced

- `/check/` gets its own Content-Security-Policy in Caddy: `default-src 'self'`, `connect-src 'none'`, `worker-src 'self'`, `form-action 'none'`, `frame-ancestors 'none'`. Scripts and the worker still load from our origin, but no script on the page can send a request (`fetch`, XHR, WebSocket, beacons), so a check can't send anything anywhere, even by mistake. The page's own service worker, which keeps its files for offline use, may fetch from our origin and nothing else.
- A Playwright test fails on any network request made between dropping files and showing the report, except the importer's own worker script from our origin, and on any request the policy blocks in that time.
- The page says so plainly, and says what the download contains.
- Partner exports we receive (question 2) are handled as decision 0013 says: with permission, never committed, deleted after use.

### 7. Where it runs

On the staging site for now, `https://staging.decklepad.com/check/`. Nothing is uploaded, so it is safe there despite "staging data is for trying the product". It moves to the marketing domain with the pricing page once there is one (question 3).

## Pull requests

Three, each leaving the repo buildable and tested:

1. **Hosts and parity.** The `host` parameter; the node and browser entries; `text.ts` split; `@noble/hashes` as a direct dependency (decision record); the bundling check for `node:` imports; the table-based entity decoder; the parity test in Chromium, WebKit and Firefox on the golden workspaces and the new fixtures; stack-overflow outcome. Firefox joins CI's browser install (decision 0042's cache covers it).
2. **Reading exports.** The ZIP reader (fflate or our own container code, decision record), the root rule, folder walking, the browser size profile, crash recovery, and the adversarial runs in the browser.
3. **The page.** `/check`, the report view, downloads, the published scores, the next-step link, Caddy's CSP for `/check`, the no-network test, a demo script, and the deploy notes.

About a week of building, so it fits before 3 January with the holidays in it.

## Tests

Each test file keeps the positive, negative and edge-case suites, and coverage stays at the thresholds.

- **Parity:** every golden workspace and the new fixtures give the same bundle hash in Node, Chromium, WebKit and Firefox.
- **ZIP:** stored and deflated entries; data descriptors; under-declared sizes stopped at the real byte count; a bomb (small archive, huge output) stopped at the limit; encrypted, symlink and unknown-method entries refused; CP437 and Info-ZIP Unicode names; noise files ignored; a nested ZIP counted as an attachment; an empty archive; one entry; `LIMITS.files` entries and one more.
- **Root rule:** one shared top folder stripped; two top folders kept; a leading slash; a single loose file.
- **Size profile:** an export just under and just over 200 MB; attachments never read (a test `File` that throws on read).
- **Crash recovery:** a recorded "now checking X" after reload offers to skip X.
- **Page:** a dropped ZIP, folder and loose files each give the report; cancel mid-check; a second check after the first; the downloads with and without file names; keyboard-only use; no network request during a check.

## Acceptance

- A team can check a real export of several hundred files in a current Chrome, Safari or Firefox without anything leaving the browser.
- Same bundle as the CLI on every golden workspace in all three engines.
- No crash on any adversarial file; every refusal has a plain reason.
- Clean-room, license audit, boundaries and the fidelity baseline unchanged.

## Decisions (2026-12-10)

The product owner took the recommended answer to each question:
1. **Browser-only.** Nothing is uploaded.
2. **A mailto link** after the report, subject filled in, asking the team to attach the downloaded report. The address is a build setting (`VITE_CONTACT_EMAIL`), not in the repository; with none set, the page shows no contact link.
3. **On the staging site** for now, at `/check`, moving with the pricing page to the marketing domain later.
4. **Our fidelity score is shown** beside the team's result.
5. **Firefox joins CI** for the parity test.

## The questions, as asked

1. **Browser-only, as phase 1 planned?** Recommended. The alternative, uploading to our server, is less work (no browser parity, no ZIP safety in the browser) but makes "nothing leaves your browser" impossible, and puts partners' data on our servers. The privacy claim is the pitch.
2. **How does a team reach us after a check?**
   - **(Recommended) A mailto link** with the subject filled in, and a note to attach the downloaded report. Nothing is collected by the page, no privacy policy is needed for it yet, and the replies come to you.
   - A short form (email, team size, optional report) posted to our server. Better tracking, but it is personal data collection: it needs a privacy notice and storage, and breaks the "no network" rule for that one step.
   - A scheduling link to your calendar tool.
3. **Where does it live?** On the staging site now (recommended), moved with the pricing page to the marketing domain when there is one. Which address should the mailto use?
4. **Show our published fidelity score on the page?** Recommended: honest, and the proposal plans to publish it anyway. The current numbers are ours to choose to show before launch.
5. **Firefox in CI?** Recommended: some partners will use it, and parity is the promise. It adds about a minute and one more browser install to the end-to-end job.
