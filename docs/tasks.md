# Week 0–2 tasks

From the Claude Code handoff in [research/proposal-v3.md](research/proposal-v3.md). Each task ends with tests passing, a clean license audit and clean-room check, and a decision record where a choice was made.

## Done

- [x] Scaffold the monorepo with pnpm, Turborepo, TypeScript and Vitest; CI workflow in `.github/workflows/ci.yml` (Playwright arrives with `apps/web`)
- [x] License audit: `pnpm license-audit` checks `pnpm licenses list --json` against the allowlist and fails CI on violations
- [x] Clean-room check: `pnpm clean-room` fails CI on Notion packages, the Notion API host or SDK, and Notion names in `apps/` or `packages/`
- [x] First block, property and view schemas in `packages/schema`

## To do

- [ ] **Spike A: editor.** TipTap 3 vs Lexical with Yjs on a 5,000-block page. Measure first paint from a cached render (target under 150 ms) and keystroke latency. Decision record. Remember TipTap's comments and history are paid Pro features; we build our own.
- [ ] **Spike B: row sync.** Zero vs PowerSync on a 10,000-row database with permission-scoped sync and offline edits. Filter and sort under 200 ms. Re-check PowerSync's license for the exact version. Decision record.
- [ ] **Spike C: page bodies.** Hocuspocus with our own update log and snapshot compaction in Postgres (the stock database extension writes full state with no log); multiplex 50 documents over one socket.
- [ ] **Open-format readers.** Markdown folders with YAML front matter (unified/remark), CSV with type inference (papaparse), HTML (cheerio). Print a first fidelity report on in-house golden files in `/fixtures/open-formats`.
- [ ] **Formula grammar.** From the OASIS OpenFormula spec (ODF 1.3 Part 4), with 60 test formulas covering math, text, dates, logic and property references.
- [ ] **iOS install test.** Home Screen install, `persist()` granted, IndexedDB survives 8 days without use.
- [ ] **Staging** with seeded demo data.
- [ ] **Non-code week-0 items:** counsel on the clean-room policy and trademark search; 10 design-partner interviews.

## After the beta

- [ ] **Spike D: desktop shell.** Tauri vs Electron (both MIT). Wrap the web app in each and run the offline-cache tests (cached pages and databases survive restarts; offline edits merge on reconnect) and the 5,000-block editor test on macOS, Windows and Linux. Tauri uses the system web engine (WebKit on macOS and Linux, where our storage risks are); Electron bundles Chromium and can use native SQLite through Node. Pick Tauri if WebKit storage proves reliable, Electron if not. Record installer size, memory use and auto-update support. Decision record.
