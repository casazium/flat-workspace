# 0008: Open-format import parsers

- Status: accepted
- Date: 2026-11-22
- Evidence: [docs/design/open-format-readers.md](../design/open-format-readers.md), `packages/import`, `fixtures/open-formats`

## Context

The importer reads untrusted Markdown, HTML and CSV and must drop nothing silently. The proposal named unified/remark, cheerio and papaparse. Testing them against that requirement changed two of the three.

## Options

| Need | Option | License (checked with `npm view` and `pnpm license-audit`) | For | Against |
| --- | --- | --- | --- | --- |
| Markdown | **unified 11, remark-parse 11, remark-gfm 4, remark-frontmatter 5** | MIT | Standard CommonMark and GFM tree | Overflows the stack on deep input, quadratic on delimiter runs; needs pre-checks and isolation |
| Front matter | **yaml 2.9** | ISC | Document API keeps each scalar's source text; alias limits | |
| HTML | cheerio 1.2 | MIT | Proposal's choice | A query layer over parse5 that also installs an HTTP client (undici) |
| HTML | **parse5 8** | MIT | The HTML standard's parsing; tree-adapter hook lets us cap nodes | We walk the tree ourselves, which is all we need |
| CSV | papaparse 5.7 | MIT | Popular | Silently misreads valid files: `a,b\r\n1,2\n3,4\r\n` gives the cell `2\n3` with zero errors; auto-detection reads clean tab files as comma; contains a download path |
| CSV | **In-house RFC 4180 scanner** | Ours | Linear time, exact error positions, no dependency | Code we own and must test |

The CommonMark spec's test suite is CC-BY-SA-4.0, which our license policy denies, so it is neither committed nor a dependency. Conformance comes from in-house fixtures.

## Decision

- **Markdown:** unified, remark-parse, remark-gfm, remark-frontmatter, with yaml for front matter.
- **HTML:** parse5 directly, instead of cheerio.
- **CSV:** an in-house scanner, instead of papaparse.
- **Isolation:** each file is parsed in a pooled worker thread with memory and time limits, because a parser can exhaust memory in a way `try/catch` can't contain. A file that fails keeps its source as a code block and is reported.
- **No network:** the importer never fetches anything. Remote images stay as visible links.

## Consequences

We own a small CSV parser and the mapping from each format to our schema. Upgrades to the parsers must rerun the golden files, whose committed baseline fails CI if any construct's fidelity drops.

Revisit if a maintained CSV parser handles mixed line endings and malformed quotes without silent misreads, or if worker isolation becomes a bottleneck for very large imports.
