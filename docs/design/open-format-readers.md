# Open-format readers: design

Task (docs/tasks.md): Markdown folders with YAML front matter, CSV with type inference, HTML. Print a first fidelity report on in-house golden files in `/fixtures/open-formats`.

Requirements (proposal v3, "Import from open formats"):

- Every CommonMark and GFM construct is mapped, CSV column types are inferred correctly in 95% of test files, and **nothing is dropped silently**.
- One generic reader per format turns files into an intermediate form of pages, blocks, databases and attachments.
- The report lists what mapped exactly, approximately or not at all, with reasons.
- Re-runs are idempotent.
- Fidelity is scored per construct and per format, weighted 1 for blocks and 5 for database columns. CI fails if any construct's score drops.
- Clean room: generic readers only, nothing specific to any product's export.

Status: **built** in `packages/import`. Design reviewed twice (section 12); the code review is recorded in section 13.

## 1. Scope

**In:** `packages/import`: bytes in, an intermediate form and a report out. It covers the three readers, the folder-to-page tree, relative-link resolution inside one import, CSV type inference, fidelity scoring, golden files and a report command.

**Out, for later M4 work:** ZIP extraction, the preview UI, the user confirming column types, writing through the sync path, uploading attachments, our own round-trip format (it needs the exporter), merging or comparing a re-import against earlier state (this task only emits the hashes), stable block ids across edits, grouped numbers, currency, slash and dot dates and null tokens (these stay **text with the type in `candidates`** until the confirmation UI exists; nothing is lost), and any network request. **The importer never makes a network request.**

## 2. Dependencies

| Package | Version | License | Use |
| --- | --- | --- | --- |
| unified, remark-parse, remark-gfm, remark-frontmatter | 11, 11, 4, 5 | MIT | Markdown to mdast |
| yaml | 2.9 | ISC | Front matter |
| parse5 | 8 | MIT | HTML |

**Two changes from the proposal,** to be recorded in a decision record:

- **parse5 instead of cheerio.** cheerio is a query API over parse5 and installs an HTTP client (undici). We only walk a tree, and need parse5's tree-adapter hook to budget nodes.
- **An in-house RFC 4180 scanner instead of papaparse.** papaparse silently misreads valid files: with mixed line endings, `a,b\r\n1,2\n3,4\r\n` yields the cell `2\n3` and zero errors, and auto-detection reads clean tab files as comma. Fixing this needs a quote-aware scan of the whole file, which is already most of a CSV parser. The scanner is about 100 lines, runs in linear time, reports exact error positions, and drops a dependency that contains a download path.

## 3. Architecture: two phases, with parsing isolated

Parsers can overflow the stack (remark on 16 KB of `>`), take quadratic time (`*a**b` repeated: 6.3 s at 100 KB) or exhaust memory (parse5 on 32 KB of nested formatting elements: an uncatchable out-of-memory crash). In-process `try/catch` can't contain the last two.

**Phase 1, parse (isolated, per file).** `readers/*` are pure functions from one file to a `ParsedFile`: blocks with **unresolved link placeholders**, the page's title, and report items. They run in a **pool of 1–2 `worker_threads` workers** with `resourceLimits` (512 MB old generation, 8 MB stack) and a 10 s deadline. A worker that fails is terminated and replaced; only that file is affected. Pooling matters: a fresh worker costs about 41 ms per file, a pooled one about 0.3 ms. The worker entry is a two-line `src/worker/bin.ts`; its handler is an ordinary module tested in-process, so coverage is real.

**Phase 2, resolve (in the parent, bounded).** With every file's title and path known, one pass chooses link mappings (`pageLink`, mention or text), assigns ids, sorts, runs `parseDoc`, and computes hashes.

**Fallback.** On any phase 1 failure, the source is decoded and kept as a single plain `code` block on a page of that name, reported as `failed` with the reason, so the text survives. If it exceeds the fallback size (section 8), the file is skipped with a report item.

**Deterministic pre-checks fail first**, so outcomes don't depend on machine load: Markdown container-prefix depth over 200, more than 20,000 emphasis or bracket delimiters in one block, and the size, node and cell limits in section 8. The wall-clock deadline and worker memory limit are a backstop only.

## 4. Intermediate form

```ts
type ImportInput = { path: string; bytes: Uint8Array }[];

type ImportBundle = {
  readerVersion: string;
  pages: ImportPage[];           // parents before children: by depth, then path in code-unit order
  databases: ImportDatabase[];
  attachments: ImportAttachment[];
  report: ImportReport;          // items aggregated by (file, construct, outcome, reason)
};

type ImportPage = {
  id: string;                    // from the normalized path
  path: string;
  parentId: string | null;
  title: string;
  properties: Record<string, FrontMatterValue>; // null-prototype
  doc: ProseMirrorJson;          // always passes parseDoc
  sourceHash: string | null;     // sha-256 of source bytes; null for a folder with no index file
  outputHash: string;            // sha-256 of the canonical doc: changes if a link target appears
};

type FrontMatterValue = { value: JsonValue; raw: string | null }; // raw: the scalar's source text

type ImportDatabase = {
  id: string; path: string; parentId: string | null; name: string; sourceHash: string; outputHash: string;
  columns: { property: Property; confidence: "certain" | "needs-confirmation"; candidates: PropertyType[]; note?: string }[];
  rows: { id: string; raw: string[]; values: (JsonValue | null)[] }[];
};

type ImportAttachment = { id: string; path: string; bytes: number; contentHash: string };

type ReportItem = {
  file: string; construct: string;
  outcome: "exact" | "approximate" | "skipped" | "failed";
  count: number; sampleLines: number[]; // at most 5
  reason?: string;
  preserved?: string[];          // source text that has no place in the doc; at most 20 entries, 200 characters each
};
```

**Determinism and idempotency.**

- Page ids hash the normalized path. **Block ids** hash length-prefixed `(page id, tree path)`: unique and deterministic for a given file. They aren't stable across edits to the source; that needs the re-import merge, which is out of scope.
- The bundle emits `sourceHash`, `outputHash` (a page's output also depends on other files, because a link target may appear) and `readerVersion`, so a later re-import can compare them.
- Exact duplicate paths in the input are refused and reported, so order can't matter.

## 5. Invariants

Each has a test, usually a property test.

1. **Total:** no input crashes or hangs the import. A file that can't be read becomes a report item, and the rest continues.
2. **Valid:** every `doc` passes `parseDoc`; every `Property` passes the schema; no output string contains NUL or a lone surrogate.
3. **Text ledger:** every piece of source text has a defined destination (section 6). Nothing leaves without a report item.
4. **Every construct is accounted for:** a census of source nodes, computed from the parsed tree, must equal the constructs reported. A node type the reader doesn't know keeps its text and is reported.
5. **Deterministic:** same input in any order, with one or two workers, gives an identical bundle. This holds for every outcome except a **wall-clock or memory backstop**, whose files are marked `failed` with that reason and excluded from the guarantee.
6. **CSV lossless:** `raw` reproduces every scanned cell, and a typed value is set only under the canonical round-trip rule (section 9).
7. **No executable output:** no link or URL in the output fails `isSafeUrl`, and no attribute carries markup. Script source may survive only as **inert plain text** in a text node or code block, where it's data.
8. **Contained paths:** no output path escapes the import root.

## 6. Text ledger

"Visible" is defined per format, so the conservation test has a precise oracle.

| Source text | Destination | Outcome if not the doc text |
| --- | --- | --- |
| Body text, code, table cells | doc text | exact |
| Link label to a page, when it differs from the page title | text next to the mention, or a paragraph with the `pageLink` | approximate |
| Link URL (external) | `link` mark | exact |
| Link URL (unresolved) | visible `label (target)` | approximate |
| Link `title`, image `title` | visible text after the link or image | approximate |
| Link fragment (`a.md#part`) | not in the doc; `preserved` holds it | approximate |
| Label of a link to an attachment, when it differs from the file name | a paragraph next to the `file` block | approximate |
| Image `alt` | `image.alt` attribute | exact |
| Code fence meta after the language | not in the doc; `preserved` holds it | approximate |
| Front matter values | `properties`; non-JSON tagged values (`!!binary`) keep their source text | exact / approximate |
| YAML comments | reported with their text in `preserved` | approximate |
| Unused reference definitions | a paragraph at the end of the page | approximate |
| HTML `<title>` | page title | exact |
| HTML comments | reported as a count, not kept | skipped |
| `<![CDATA[…]]>` (parsed as a comment) | its text is kept in the doc | approximate |
| `<input value>`, `<textarea>`, `<option>` text | visible text | approximate |
| `script`, `style` source | reported as a count, not kept | skipped |
| Hidden HTML (`hidden`, `display:none`) | doc text | approximate |
| `<noscript>` content | parsed with `scriptingEnabled: false`, kept as doc text | approximate |
| Any document containing `<frameset>` (parse5 discards text silently) | file fallback: the source kept as a code block | failed |

**The oracle must be independent.** For golden files, the expected text is **written by hand** in `*.expected.json`. For generated documents, it comes from the **generator's own model**, not from a second extraction with the same parser.

## 7. Building documents

One builder is used by both Markdown and HTML, so every restriction is enforced in one place.

**Inline builder:** drops empty text, merges adjacent text with identical marks, de-duplicates marks, strips marks from `mention` and `hardBreak`, removes marks in code blocks, and percent-encodes URLs before `isSafeUrl` (`https://e.com/a b`). Schemes other than http, https and mailto (including `tel:`) stay as visible text and are reported.

**One generic rule:** a block found in an inline context closes the current inline run, is emitted as a block, and the run continues after it. Combined with the table below, this replaces per-tag repair rules.

**Blocks in restricted contexts:**

| Child | In list item, todo, toggle | In table cell | In heading | In `code` |
| --- | --- | --- | --- | --- |
| First child isn't a paragraph | Add an empty paragraph first (approximate) | same | n/a | n/a |
| Image | Allowed after the first paragraph | Visible text `[image: alt] (path)` (approximate) | Close the heading; emit after it (approximate) | Its alt as text (approximate) |
| `pageLink`, `file` | Allowed after the first paragraph | `mention` or visible text (approximate) | Close the heading; emit after it | Visible text |
| Any other block (list, quote, code, table, divider, heading, todo, toggle, callout) | Allowed after the first paragraph | Flattened to paragraphs, one per line (approximate) | Close the heading; emit after it (approximate) | Its text (approximate) |
| `br` | `hardBreak` | `hardBreak` | `hardBreak` | newline |

**Other rules:**

- List `start` outside 1 to 1,000,000 is clamped and reported, because the visible numbering changes.
- A list mixing tasks and plain items splits into runs (approximate).
- An empty table, row or file: a table with no rows is dropped and reported; an empty row gets a blank cell; an empty page gets one empty paragraph.
- A blank `file.name` falls back to the path's base name.
- **Depth:** past 90 levels, content is flattened into paragraphs, keeping the text (approximate). Walks are iterative or depth-limited.

## 8. Limits

| Limit | Value | On exceeding it |
| --- | --- | --- |
| Files / total bytes in one import | 5,000 / 500 MB | Excess files skipped and reported |
| Path length / segments / folders | 1,024 characters / 64 / 20,000 | Path refused and reported |
| Characters added by repeating a reference or YAML alias | 4 MB per file | Fallback (Markdown); kept as code (YAML) |
| Estimated parsed memory held | 128 MB per file, 300 MB per import, admitted in path order | Fallback (file); skipped and reported (import) |
| Markdown file | 1 MB | Fallback code block |
| HTML file | 10 MB | Fallback code block up to 1 MB, otherwise skipped |
| HTML elements | 400,000 | Fallback |
| CSV file | 50 MB | Skipped |
| CSV rows / columns / cells per file | 200,000 / 1,000 / 2,000,000 | Skipped |
| CSV cells across one import | 5,000,000 | Further databases skipped and reported |
| Table cells (after padding and spans) | 100,000 per table, 200,000 per page; spans clamped to 1,000 before allocation | That table's text as paragraphs; the page fallback past the page limit |
| Blocks per page | 100,000 | Fallback |
| Worker | 512 MB, 10 s; result size checked before posting to the parent | Fallback |

## 9. Format readers

### Shared

- **Paths:** backslash handling is explicit: a path containing `\` is treated as POSIX-legal only if it doesn't change meaning, otherwise reported. Validation happens **after** percent-decoding. Absolute paths, `..`, NUL, control and bidirectional-override characters (U+202A–202E, U+2066–2069) are refused and reported. Unicode is normalized to NFC; paths that then collide (including case-only) get distinct ids from the raw path and are reported.
- **Encoding:** UTF-8, BOM stripped. Invalid UTF-8 uses replacement characters and is `approximate`. UTF-16 with a BOM is decoded. Others aren't guessed.
- **Sanitizing strings:** NUL and lone surrogates are replaced at the bundle boundary and reported. Postgres text can't store NUL.

### Markdown

| mdast | Output | Outcome |
| --- | --- | --- |
| `yaml` | Page properties; `title` sets the title | exact |
| `heading` 1–3 / 4–6 | `heading` / level 3 | exact / approximate |
| `paragraph` | `paragraph` | exact |
| `text`, `strong`, `emphasis`, `delete`, `inlineCode` | text with marks | exact |
| `break` | `hardBreak` | exact |
| `link` http, https, mailto | `link` mark | exact |
| `link` to a page, alone in a paragraph, label = title | `pageLink` | exact |
| `link` to a page, label differs, alone | `pageLink` plus a paragraph with the label | approximate |
| `link` to a page, inside text | `mention` of kind `page`, plus the label | approximate |
| `link` to an attachment, alone | `file` | exact |
| `link` unresolved | visible `label (target)` | approximate |
| `linkReference`, `imageReference` | resolved as links or images | exact |
| `definition` | used, or a paragraph at the end | exact / approximate |
| `image` relative and found | `image`; splits the paragraph if inline | exact / approximate |
| `image` remote or missing | visible link; we don't fetch | approximate |
| `list`, `listItem` | `bulletList`, `orderedList`, `todo` | exact / see section 7 |
| `blockquote`, `code`, `thematicBreak` | `quote`, `code`, `divider` | exact |
| `table` | `table`; alignment reported | exact / approximate if aligned |
| `html` (block) | paragraph of literal text | approximate |
| `html` (inline) | literal text inline | approximate |
| `footnoteReference`, `footnoteDefinition` | `[^label]` text; definitions at the end | approximate |
| anything else | its text | approximate |

**Front matter.** Parsed to a yaml `Document` (core schema, default alias limits), so each scalar keeps its source text:

- A number is kept as a number **only if it round-trips**. `01234`, `1.10` and `12345678901234567890` stay strings. `.inf` and `.nan` stay strings.
- Key collisions after string conversion (`1:` and `"1":`) are refused for that key and reported.
- **Non-mapping front matter is body content.** `---\nprose\n---` keeps the text, as a paragraph with an approximate report.
- Invalid YAML is kept as a code block at the top of the page.

**Page tree.** Each `.md` or `.markdown` file is a page. A folder is a page: `index.md`, `index.markdown`, `index.html`, `index.htm`, `README.md` or `README.markdown` (case-insensitive, in that order) supplies its content; otherwise it's an empty page named after the folder. **Title:** front matter `title`, then a first-line level-1 heading (kept in the body), then the file name.

**Links.** Relative targets are resolved after the whole file set is known, using the same path validation, without the fragment. A target outside the import root is unresolved.

### HTML

Parsed with parse5's `parse`, `scriptingEnabled: false`, and a counting tree adapter.

- **Blocks:** `p`, `h1`–`h6`, `ul`, `ol`, `li`, `blockquote`, `pre`, `hr`, `table`, `details`/`summary` → `toggle`, `img`, `aside` → `callout`. `li` beginning with a checkbox → `todo`.
- **Inline:** `strong`/`b`, `em`/`i`, `u`, `s`/`del`/`strike`, `code`, `a`, `br`.
- **Containers:** `div`, `section`, `article`, `main`, `header`, `footer`, `nav`, `figure`, `span`, and unknown elements keep their children; unknown tags are `approximate`.
- **Structure repair:** the generic rule in section 7, plus: an orphan `li` gets a list; `caption` becomes a paragraph before the table; `<pre>` follows the `code` column in section 7.
- **Dropped and reported `skipped`:** `script`, `style`, `template`, `iframe`, `object`, `embed`, `svg`, `canvas`, head metadata. `data:` images are skipped with a report; they aren't extracted.
- Attributes other than `href`, `src`, `alt`, `start`, `checked`, `open` are ignored; styling is reported once per file.
- **Whitespace** follows HTML collapsing, except in `pre`.
- Any `frameset` uses the file fallback. `<title>`, then the first `h1`, then the file name, sets the title.
- `colspan`/`rowspan` are clamped, then expanded into blank cells, reported `approximate`.

### CSV

**Scanner.** RFC 4180, linear time. Line endings `\r\n`, `\n` and `\r` are all row ends outside quotes. A quote in an unquoted field is literal. Text after a closing quote keeps both parts (`"x"y` has the value `xy`, as Python's `csv` does), and the row is reported, so it can't swallow later rows. For a malformed cell, `raw` holds the exact source slice. An unterminated quote is reported with its start row, and that field ends at end of file.

- **Delimiter:** for comma, semicolon, tab and pipe, a candidate qualifies if it splits the header into more than one field and at least 60% of the first 100 rows fit it (the same field count, or at least two fields with trailing ones omitted). A reading with no quote errors beats one with them. A doubtful choice (under 90% of rows match, or a rejected reading splits some rows) is still made but reported `approximate`, naming the alternative. `.tsv` files are always tab-separated. No candidate: **one column**, reported. Several: the one whose cells aren't all numeric after splitting (so `1,5;2,5` is semicolon), otherwise comma, marked for confirmation.
- **Header:** first row. Blank names become `Column N`; duplicates get a suffix; both reported.
- **Rows:** a trailing newline adds no row. A real blank line is reported and kept as an empty row. Short rows are padded and long rows add columns; both reported.
- **Formula-like text** (`=`, or `+`, `-`, `@` not parsing as a number), in any column type, is flagged, so an exporter can defuse it.

**Inference.** Cells are trimmed for inference; `raw` is untouched. Whitespace-only cells are empty. A column with any cell that doesn't parse stays text.

**The canonical round-trip rule.** A typed value is set only if a canonical formatter reproduces the trimmed cell. For numbers, the comparison is on decimal strings after removing trailing fractional zeros (`5.50` = `5.5`), and `raw` keeps the display form. `-0` isn't a number here.

| Type | Accepted | Confidence |
| --- | --- | --- |
| checkbox | Both of a pair appear: true/false, yes/no, on/off, y/n (one case per column). `1`/`0` only with a boolean-looking header (`is_*`, `has_*`, `active`, `enabled`, `done`). A single-value column is **never** checkbox (`NO` may be a country code) | certain for true/false; otherwise needs confirmation |
| number | `-?(0\|[1-9]\d*)(\.\d+)?`, at most 15 significant digits. **Excluded:** leading zeros, leading `+`, exponents, `NaN`, `Infinity`, multiple dots | certain, **unless** the column could be something else: every decimal value having exactly 3 places after a 1–3 digit integer (European thousands), one-decimal values or a version-like name (versions), equal-length integers of 5+ digits, or an id-like name (ZIP, phone, id, SKU). Those need confirmation |
| number, percent | Every non-empty cell ends in `%` over a valid number. Stored as a share of one, as the app stores and shows percentages: `45%` is 0.45 | certain |
| date | ISO 8601 date or datetime with an **explicit calendar check** (`2026-02-30` fails, because `new Date` would roll it over); **kept as the source string**, so timezones survive | certain |
| url | Every cell http(s) and `isSafeUrl` | certain |
| select | At most 20 distinct non-blank values, at least 4 non-empty rows, distinct ≤ half of non-empty | needs confirmation |
| text | Everything else, including grouped numbers, currency, slash and dot dates, and columns with null tokens like `N/A`; `candidates` names the type they resemble | certain |

Order: checkbox, number, percent, date, url, select, text. `candidates` lists every type that fit.

## 10. Fidelity

The score must not depend on the reader's own opinion of itself:

- **Golden match is a hard test.** A fixture's `*.expected.json` holds the whole expected output and the expected report labels, written by hand and reviewed. Any difference fails, so a reader can't claim `exact` for a loss.
- **Completeness:** the node census (invariant 4) must match the report, so a reader can't raise its score by omitting items.
- **Score**, from the labels that test has verified: for each `(format, construct)`: `exact` = 1, `approximate` = 0.5, `skipped`/`failed` = 0, averaged over occurrences. A format's score is the weighted mean over its constructs: weight 1 for blocks and inline constructs, 5 for database columns.
- **CSV:** a column scores only if its inferred type equals the expected one. The headline metric is the share of **files** with every column correct (target: at least 95% over at least 40 files).
- **Ratchet per fixture and construct.** `fixtures/open-formats/fidelity-baseline.json` records each pair, so adding a harder fixture can't lower an existing construct's score, and removing one fails. A change to an `expected.json` shows up in code review.

`pnpm --filter @workspace/import fidelity` prints the report.

**Fixtures are written in-house.** The CommonMark spec's test suite is CC-BY-SA-4.0, which our allowlist denies, so we neither commit it nor depend on it. Coverage comes from in-house fixtures per construct.

## 11. Test plan

Every test file has positive, negative and edge-case suites; coverage floor 90/90/90/85.

- **Property tests** (seeded), for each invariant, over generated documents whose expected text comes from the generator's model, and over random and mutated bytes.
- **Restricted contexts:** every cell of the table in section 7, each passing `parseDoc`.
- **Inline builder:** nested identical marks, marks on atoms, empty links, adjacent merges, URL encoding.
- **Markdown:** every row of the table; lazy continuation, nested lists and quotes, tight and loose lists, setext headings, entities, escapes, reference links, Unicode, CRLF, empty files, and `0.`/huge list starts.
- **Front matter:** zip codes, `1.10`, big integers, `.inf`, colliding keys, scalar front matter, YAML aliases and bombs, `__proto__`, custom tags, NUL and surrogate escapes.
- **HTML:** every mapped tag and repair rule; malformed nesting; XSS vectors (`javascript:` with whitespace and entities, `data:`, event handlers, `srcdoc`, SVG); `colspan=999999`; the formatting-element amplification file.
- **CSV scanner:** RFC 4180 quoting, embedded newlines and delimiters, all line endings including mixed, BOM, each delimiter, `"x"y`, unterminated quotes, ragged rows, blank lines, empty file, header only, one cell. Linear-time check on adversarial quoting.
- **Inference:** a boundary test for every rule in the table, including ZIP codes with and without leading zeros, phone numbers, `1.2.3`, `1.1`/`1.2`, `1.234`, `5.50`, `-0`, `1E5`, `2026-02-30`, slash dates, `N/A`, single-value columns, 15 and 16 significant digits, mixed `5`/`5%`.
- **Delimiters:** one-column `Smith, John`; `id;note` with quoted multi-line commas; `1,5;2,5`.
- **HTML shapes:** `<h1>` and `<pre>` containing blocks; `frameset`; CDATA.
- **Runner:** real out-of-memory, stack overflow and timeout files each isolate to one worker, keep the source as fallback, and leave the rest of the import intact.
- **Paths and tree:** traversal (including `%2e%2e%2f` and backslashes), bidi characters, collisions, index precedence, deep folders, links with fragments, encoded links, links to self and cycles.
- **Limits:** one byte under and over each limit.
- **Idempotency:** same input twice; reordered input; a new link target changes only the linking page's `outputHash`; an edit doesn't renumber other blocks' ids.
- **Two-phase links:** title from another file, a failed target, cycles.
- **Resources:** a realistic file at each size limit through the real worker; pool recovery after out-of-memory with the next file correct; parent memory under many large results; identical output with 1 or 2 workers and shuffled completion order.
- **Mutation checks** on the URL, depth and inference rules, confirming a test fails for each.

## 12. Review

An independent reviewer read the first draft and ran the parsers and our real `parseDoc`. I reproduced the mixed-line-ending misread, the tab misdetection, the remark stack overflow, the quadratic Markdown timing, cheerio's dependency on undici, and the CommonMark license.

| # | Finding | Severity | Change |
| --- | --- | --- | --- |
| 1 | Parsers overflow, go quadratic, or crash with an uncatchable out-of-memory | Blocker | Isolated worker runner, node budgets, lower limits, source kept on failure (3, 8) |
| 2 | Several mappings produce docs `parseDoc` rejects | Blocker | One inline builder and one restricted-context table (7) |
| 3 | Text conservation undefined; mappings lose text while claiming exact | Blocker | Text ledger; hand-written and model-based oracles (6) |
| 4 | Front matter corrupts zip codes, versions and big numbers; drops prose | Blocker | yaml `Document`, round-trip rule, non-mapping stays as body (9) |
| 5 | papaparse silently misreads valid CSV | Blocker | In-house scanner (2, 9) |
| 6 | CommonMark suite is CC-BY-SA-4.0 | Blocker | In-house fixtures only (10) |
| 7 | Tables and spans amplify | Should fix | Cell budget, spans clamped first (8) |
| 8 | "No script survives" contradicts keeping raw HTML as text | Should fix | Invariant is "no executable output" (5) |
| 9 | Number rules give wrong answers marked certain | Should fix | Canonical round-trip rule, explicit exclusions (9) |
| 10 | Inference gaps: single values, null tokens, whitespace, years, timezones | Should fix | Defined (9) |
| 11 | Fidelity score is self-reported and gameable | Should fix | Compare against expected, census, per-fixture ratchet (10) |
| 12 | Path + hash isn't enough for idempotency | Should fix | `outputHash`, `readerVersion`, content-anchored block ids (4) |
| 13 | Path and Unicode gaps | Should fix | Validate after decoding, bidi refused, strings sanitized (9) |
| 14 | HTML structure rules missing | Should fix | Repair rules (9) |
| 15 | Valid URLs with spaces refused | Should fix | Percent-encode first; other schemes stay as text (7) |
| 16, 17 | `noscript` parsing; papaparse's download path | Nit | `scriptingEnabled: false`; papaparse removed |

### Second review

The same reviewer checked the revision with runs. Worker containment, the parse5 node budget, and yaml source preservation held. Its new findings and the changes:

| # | Finding | Severity | Change |
| --- | --- | --- | --- |
| 1 | Per-file workers can't know another page's title | Blocker | Two phases: parse, then resolve links (3) |
| 2 | Round-trip rule rejected `5.50` | Blocker | Compare decimals without trailing zeros (9) |
| 3 | Limits contradicted worker memory; parent heap unbounded | Blocker | 512 MB, 1 MB Markdown, cell and import-wide caps (8) |
| 4 | Delimiter scoring misread common files | Blocker | Header-consistency rule, one-column fallback (9) |
| 5 | A wall-clock deadline breaks determinism | Blocker | Deterministic pre-checks first; backstop outcomes excluded (3, 5) |
| 6 | Per-file workers cost 41 ms each | Should fix | Pool of 1–2 (3) |
| 7 | Worker code reported 0% coverage | Should fix | Two-line `bin.ts` entry; handler tested in-process (3) |
| 8 | Restricted-context holes (`h1`, `pre`, cells) | Should fix | Completed table and one generic rule (7) |
| 9 | Frameset detection not implementable; CDATA lost | Should fix | Frameset uses the fallback; CDATA kept (6) |
| 10 | Ledger gaps | Should fix | Fragments, attachment labels, tagged YAML (6) |
| 11 | ZIPs, phones and versions could be `certain` numbers | Should fix | Those shapes need confirmation; explicit calendar check (9) |
| 12 | Content-hash block ids moved between blocks | Should fix | Tree-path ids; stability claim dropped (4) |
| 13 | Fidelity partly uncomputable | Should fix | Whole-fixture golden match; aggregated report (4, 10) |
| 14 | `"x"y` underspecified | Should fix | Value `xy`; source slice in `raw` (9) |

**Cut, on the reviewer's advice:** grouped numbers, currency, slash and dot dates and null tokens (kept as text with candidates), re-import comparison, content-anchored ids, and per-tag HTML repair rules.

## 13. Code review

The same reviewer then tried to break the running code through `importFiles`. Every finding has a regression test in `packages/import/src/regressions.test.ts`.

| # | Finding | Severity | Fix |
| --- | --- | --- | --- |
| 1 | A 44 KB Markdown file of wide tables crashed the process | Blocker | Per-page cell budget, counted before allocating |
| 2 | One long reference or YAML alias, repeated, crashed the process | Blocker | Expanded-character budgets; all output sized |
| 3 | Very deep or wide paths crashed the process | Blocker | Path, segment and folder limits; iterative depth |
| 4 | A crafted file name could take another page's id | Blocker | Ids hash a typed tuple |
| 5 | Duplicate reference definitions picked the wrong URL and lost one | Blocker | Document order; duplicates kept as text |
| 6 | Flattening dropped link URLs, image sources and task state | Should fix | Flatten through the inline builder |
| 7 | `<pre>` lost nested content while reporting exact | Should fix | All descendants counted; alt text kept |
| 8–9 | Numbering, formatted labels, queries, repeated titles and UTF-16 losses reported as exact | Should fix | Reported, with the text preserved |
| 10 | URL encoding double-encoded `%XX` | Should fix | Encode only forbidden characters |
| 11 | A report excerpt could cut an emoji in half | Should fix | Cut on a character boundary |
| 12 | A link could point at a skipped database | Should fix | Databases admitted before links resolve |
| 13 | Formula payloads went unflagged | Should fix | Flagged in every column type |
| 14 | ZIPs, versions and European thousands could be certain numbers | Should fix | Wider doubt rules, including column names |
| 15 | Ragged files collapsed to one column; a limit hit during scoring failed the file; `.tsv` split on commas | Should fix | Looser fit rule; limit disqualifies one reading; `.tsv` forces tab |
| 16 | Report census missed linked images, deep content and some comments | Should fix | Counted |

A verification round confirmed these fixes and found six more, also fixed with regression tests: output cost now counts objects and is admitted strictly in path order (ordinary large imports could exhaust memory, and the budget depended on worker timing); URLs are never encoded in the host; doubtful delimiters are reported; number doubts no longer over-flag ordinary decimals; and a colliding file no longer changes an existing page's id.
