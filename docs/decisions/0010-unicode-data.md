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
- Language version 1 pins Unicode 18.0.0, from `https://www.unicode.org/Public/18.0.0/ucd/`. The raw files stay out of the repository, and `packages/formula/tools/generate-unicode.ts` refuses any file whose SHA-256 differs:

| File | SHA-256 |
| --- | --- |
| `UnicodeData.txt` | `0736451de439ae7baf1425136617da495e09ee5afbe6e394374db7009ea08950` |
| `CaseFolding.txt` | `a004797658a457bec4dc11683e39f69249ea3b595b752dbea6721c4c9f587b0d` |
| `CompositionExclusions.txt` | `c759b100e9ae8960ae6b50fc5765950a7581fd9f30d4ef95f68f25a6d97e818e` |
| `NormalizationTest.txt` | `25a50d816764b04abfb4a646d3eb2b2a803284c3873d9a06757b94fe4513dde3` |
| `license.txt` (`https://www.unicode.org/license.txt`) | `e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96` |

- The Unicode license notice sits beside the generated tables as `unicode-v1.LICENSE.txt`, and must also appear in the product's third-party notices when those exist.
- Changing the Unicode version requires a new language version.

## Consequences

The evaluator's Unicode gate can be removed once the tables, conformance vectors and license notice are in place. A package that uses Unicode-3.0 still needs its own decision record.

Revisit if counsel raises a concern about the license terms or the notice.
