# 0010: Unicode data for formula text

- Status: accepted
- Date: 2026-11-23
- Evidence: [docs/design/formula-semantics.md](../design/formula-semantics.md), section 3 and product decision 4

## Context

Formula text must compare, search and change case identically on every engine and for the life of a stored formula. Platform functions such as `toLowerCase`, `normalize` and `localeCompare` follow each engine's Unicode version, so the evaluator needs its own pinned tables. Those tables derive from the Unicode Character Database, licensed under Unicode-3.0, which is outside the repository's general license allowlist.

## Options

| Option | License | For | Against |
| --- | --- | --- | --- |
| Platform string functions | n/a | No data to ship | Results vary by engine and version |
| ASCII-only folding | n/a | No third-party data | Wrong for most of the world's text |
| **Tables generated from pinned Unicode data** | Unicode-3.0 | Deterministic and complete | Adds a license outside the general allowlist |

## Decision

- The product owner approved Unicode-3.0 for this data on 2026-11-23.
- The approval covers only Unicode Character Database files and tables generated from them, for CaseFolding (C and S), simple case mappings and NFC. It does not add Unicode-3.0 to the allowlist for packages or code.
- Language version 1 pins one Unicode version. The pull request that imports the data records the version, source URLs and file hashes here.
- The Unicode license notice ships with the generated tables and in the product's third-party notices.
- Changing the Unicode version requires a new language version.

## Consequences

The evaluator's Unicode gate can be removed once the tables, conformance vectors and license notice are in place. A package that uses Unicode-3.0 still needs its own decision record.

Revisit if counsel raises a concern about the license terms or the notice.
