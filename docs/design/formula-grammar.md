# Formula grammar: design

Task (docs/tasks.md): write the formula grammar from the OASIS OpenFormula spec (ODF 1.3 Part 4), with 60 test formulas covering math, text, dates, logic and property references.

Requirements (proposal v3):

- Our own spreadsheet-style language, following OpenFormula for function names and behavior, and adding references to database properties.
- No formula language derived from a competitor's. The design comes from the OpenFormula text and general spreadsheet convention only.
- Our own parser and evaluator, in `packages/formula`, with no UI imports. HyperFormula is excluded (GPL-3.0 or paid).

Status: **approved and built** in `packages/formula`, after five design review rounds and an independent code review (section 12). The evaluator is not built; see the semantics design.

**Design rule:** where a meaning is doubtful and hard to change once stored, version 1 **rejects** the input with a quick fix. A rejection can be relaxed later without touching stored formulas. A permitted meaning cannot be changed.

## 1. Scope and delivery

This document covers what a formula **is**: its syntax, stored form and identity. What a formula **computes** is in [formula-semantics.md](formula-semantics.md), which must be approved before the evaluator is built. No formula can be saved by a product surface until then, so no stored data depends on it yet.

Four small pull requests, each leaving the repo buildable and tested:

0. **Name rules and importer:** add `isForbiddenNameChar` and `isValidPropertyName` to `packages/schema` as additive exports with full tests. The importer emits `p_<24 hex>` property ids and names that pass them, and bumps `READER_VERSION`. Still valid under the current schema. The fidelity baseline must not drop. Importer ids are **provisional** (96-bit hashes): stable for previews and re-runs, and always replaced with fresh ids when an import is committed.
1. **Schema:** `PropertyId`; `Property.name` becomes the lenient read schema `PropertyName` (well-formed, 1 to 256 UTF-16 units; the old non-space rule is dropped); a strict `PropertyNameInput` that refines it with `isValidPropertyName`, for write paths; `FormulaDefinition`, `deletedAt` from one shared base, and rewritten schema tests. Remove `expression`, with a test that it doesn't survive parsing. Set `deletedAt: null` in the importer's `propertyFor` and bump `READER_VERSION`. Add decision record 0009 (stored ids, tombstones, `FormulaDefinition`) and amend 0006 for formula writes.
2. **Parser:** lexer, parser, constraints, limits, diagnostics and printer.
3. **Forms and corpus:** `toStored`, `toDisplay`, `rewriteRefs`, `validateStored`, the function registry and the 60-formula corpus.

**Importer name sanitizer (PR 0), in this order:** apply the existing `clean`; map tab, CR, LF, U+0085, U+2028 and U+2029 to a space; delete other forbidden characters; apply NFC and trim; cut to 256 units on a code-point boundary, then trim again; if no visible character remains, use `Column N`; de-duplicate on the final name, reserving room for the suffix by cutting and trimming the base the same way. Report a change only when the result differs from `clean(header).trim()`, so existing labels are unaffected.

**Out:** the evaluator, relation traversal inside formulas, inline arrays, user-defined functions, lambdas, cell references, named expressions, importing formulas from other products, the formula editor UI.

## 2. Relationship to OpenFormula

We implement a **profile**: a subset of the standard's syntax and functions, plus property references and three prefixed functions. We do not claim conformance to the Small, Medium or Large group, because each requires cell references and functions we exclude.

| Area | OpenFormula (section) | Ours | Why |
| --- | --- | --- | --- |
| Intro | `=` begins a formula; `==` forces recalculation (5.2) | `=` optional; `==` rejected | Deliberate difference |
| Numbers | `.` decimal, digits required after it, optional exponent; `.5` readable (5.3) | Same. The source spelling is kept | Locale-independent |
| Strings | `"..."`, `""` escapes, no NUL (5.4) | Same | |
| Argument separator | `;` (5.6) | `;` stored; `,` accepted when typing and rewritten to `;`. Mixing them in one call is an error | Most spreadsheet users type commas |
| Precedence | Prefix minus above `^`, `^` left-associative (5.5) | Same order, but **`-x^y` and `a^b^c` are rejected** until parenthesized | `-2^2` is 4 in the standard and -4 in mathematics |
| Comparison chains | Left-associative (5.5) | **`a=b=c` rejected** until parenthesized | It almost never means what it looks like |
| Function names | Case-insensitive (5.6) | Same | |
| Empty arguments | Syntactically allowed (5.6) | Same; each function decides | |
| Whitespace | Space, tab, LF, CR; none between function name and `(` (5.14) | Same | |
| Errors | `#N/A` required, others optional (5.12) | `#N/A #DIV/0! #VALUE! #REF! #NAME? #NUM!` | `#NULL!` needs reference intersection |
| References | `[.A1]`, ranges, sheets, external sources (5.8) | **Replaced** by property references | Databases have no cells |
| `:` `!` `~` `!!` `$$`, quoted labels, inline arrays | 5.5, 5.10, 5.11, 5.13 | Rejected with a specific diagnostic; reserved | |
| Bare `TRUE`, `FALSE` | Functions (6.15) | Both forms accepted | People type the bare form |

## 3. Grammar

Notation: EBNF. Whitespace `WS = (" " | "\t" | "\n" | "\r")*` may appear between tokens, except between a function name and `(`.

```ebnf
Formula     = WS, [ "=" ], Expression, WS ;
Expression  = Comparison ;
Comparison  = Concat, { CompareOp, Concat } ;              (* C1: at most one CompareOp *)
CompareOp   = "=" | "<>" | "<=" | ">=" | "<" | ">" ;
Concat      = Additive, { "&", Additive } ;                (* left *)
Additive    = Multiply, { ("+" | "-"), Multiply } ;        (* left *)
Multiply    = Power, { ("*" | "/"), Power } ;              (* left *)
Power       = Postfix, { "^", Postfix } ;                  (* C2, C3 *)
Postfix     = Prefix, { "%" } ;                            (* at most 8 *)
Prefix      = { "+" | "-" }, Primary ;                     (* at most 8 *)
Primary     = Number | String | Logical | ErrorLit | PropertyRef | Call | "(", Expression, ")" ;

Call        = FunctionName, "(", [ Arguments ], ")" ;      (* no whitespace before "(" *)
Arguments   = Expression, { Sep, [ Expression ] }
            | Sep, [ Expression ], { Sep, [ Expression ] } ;
Sep         = ";" | "," ;                                  (* C4: one kind per call *)
FunctionName = Letter, { NameChar }, { ".", NameChar, { NameChar } } ;
NameChar    = Letter | Digit | "_" ;
Letter      = "A".."Z" | "a".."z" ;
Digit       = "0".."9" ;
Logical     = "TRUE" | "FALSE" ;                           (* any case; a complete name token not followed by "(" *)

Number      = Digits, [ ".", Digits ], [ Exponent ] | ".", Digits, [ Exponent ] ;
Digits      = Digit, { Digit } ;
Exponent    = ("E" | "e"), [ "+" | "-" ], Digits ;
String      = '"', { ? Unicode scalar except '"' and NUL ? | '""' }, '"' ;
ErrorLit    = "#N/A" | "#DIV/0!" | "#VALUE!" | "#REF!" | "#NAME?" | "#NUM!" ;

PropertyRef = "[", ( IdRef | NameBody ), "]" ;
IdRef       = "#p_", IdChar × 22..61 ;
IdChar      = Letter | Digit | "_" | "-" ;
NameBody    = NameStart, { NameUnit } ;
NameStart   = "##" | "]]" | "[[" | ? NameText except "#" ? ;
NameUnit    = "]]" | "[[" | NameText ;
NameText    = ? Unicode scalar except "[", "]" and the forbidden characters ? ;
```

**Forbidden name characters:** categories Cc and Cs, U+2028, U+2029, the bidi controls U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069, and every Default_Ignorable_Code_Point **except** the joiners U+200C and U+200D and code points with the Variation_Selector property, which emoji and several scripts need. The list is written once as data in `packages/schema`, which exports `isForbiddenNameChar` and `isValidPropertyName`. `packages/formula` imports them, and the schema never imports formula. `NameText` additionally excludes `[` and `]`, which a `PropertyName` may contain and the printer escapes.

Constraints, each with a stable diagnostic and a quick fix:

- **C1.** `a=b=c` and `a=b<c` are errors. `(a=b)=c` is fine.
- **C2.** The left operand of `^` may not start with an unparenthesized prefix operator. `-2^2` is an error, with fixes `(-2)^2` and `-(2^2)`. `2^-1`, `2%^2` and `(-2)^2` are fine.
- **C3.** A second `^` in a chain is an error. `(2^3)^2` is fine.
- **C4.** One call may not mix `;` and `,`. Nested calls are independent.

Other rules:

- The empty string is the one special case: `parseFormula("")` returns `{ ok: true, tree: null }`, meaning no formula yet. Whitespace-only source and a lone `=` are errors. `print(null)` is `""`, `references(null)` is `[]` and `toDisplay("")` is `[]`. `toStored` of no segments, or of text that is only whitespace, succeeds with source `""`, so clearing the field works. `rewriteRefs("")` succeeds with source `""`.
- `f()` has zero arguments. `f(;)` has two empty arguments. `f(1;)` has two arguments, the second empty.
- `TRUE()` and `FALSE()` with no arguments parse to the logical node. `TRUE(1)` stays a call and fails the arity check.
- Lexing is longest-match. `1 2`, `a b` and a bare identifier are errors, and a bare identifier gets a hint suggesting `[name]`. `1.`, `1e`, `1e+`, `==` and `=>` have specific diagnostics.
- A number that overflows to infinity, or a non-zero literal that underflows to zero, is an error.
- Source must be well-formed Unicode. Non-breaking spaces and curly quotes **outside strings and references** are errors with a hint naming the character.
- Error literals are recognized in any case and must be uppercase, with a quick fix. `#NULL!` has its own diagnostic.
- A warning flags a comma call whose arguments are all bare numbers, such as `SUM(1,5)`, because a decimal-comma user may have meant 1.5.

**Total lexer.** Every input produces a token stream in one linear pass, and scanning never restarts earlier in the input.

- An unterminated string runs to the end of input. A string containing NUL is one error token spanning the string.
- After `[`, the scanner reads by name rules to the first unescaped `]`, unescaped `[`, line break (LF, CR, U+0085, U+2028, U+2029) or end of input. If the body is neither a valid `IdRef` nor a valid `NameBody`, the token is an error. So `[Qty + [Price]` is an error at the first bracket, and `[#1]` is an error with the fix `[##1]`.
- Each other invalid character is its own token. A parse reports at most 32 diagnostics.

## 4. Property references and storage

A formula must survive renaming a column.

- **Display form**, what people read and type: `[Unit price] * [Quantity]`.
- **Stored form**: `[#p_V1StGXR8Z5jdHi6BkQ2mYx] * [#p_3JqkP0aYtN7mWc2LxR9dTe]`.

**Schema changes (no data exists yet):**

```ts
// Generated by clients with at least 128 random bits (22+ base64url characters), so offline creation works. Never reused.
const PropertyId = z.string().regex(/^p_[A-Za-z0-9_-]{22,61}$/);

// READ schema, used by `Property`: well-formed, 1 to 256 UTF-16 units. The Unicode tables behind the strict
// check vary by engine, and an older client must not fail on a name a newer server accepted.
const PropertyName = /* ... */;

// WRITE schema: PropertyName refined with isValidPropertyName, rejected rather than normalized.
// Already NFC, no forbidden characters, no leading or trailing whitespace, and at least one visible
// character: category L, N, P or S, not a blank-rendering character
// (U+115F, U+1160, U+3164, U+FFA0, U+2800, U+FFFC, U+1D159).
const PropertyNameInput = /* ... */;

// A formula property holds no source. Its definition is a separate synced record, so it can be scoped to members.
const FormulaDefinition = z.object({
  propertyId: PropertyId,
  databaseId: Id,                                 // immutable; scopes the sync stream
  languageVersion: z.number().int().positive(),   // no default; validateStored requires 1 for ""; the server enforces the upper bound
  source: z.string().max(40_000),                 // UTF-16 units; "" means no formula yet
  rev: z.number().int().nonnegative(),            // assigned only by the server, starting at 0; separate from Property.version
  disabled: z.boolean(),                          // an admin turned it off; it isn't evaluated
  updatedBy: Id.nullable(),                       // member id; the writing client's id stays server-side
  updatedAt: z.string().datetime(),               // ISO 8601 UTC
});

// on every Property variant, from one shared base: deletedAt: z.string().datetime().nullable().default(null)
```

`PropertyId` applies to property ids and every field that references a property: relation backlink, rollup, filter, sort and group-by. It does not apply to option, view or database ids. The schema checks shape only. `validateStored` and the server check that source parses.

**One formula property, one definition.** Zod can't see across records, so this is enforced in M2 by Postgres and the write endpoint:

- `property_id` is the definition's primary key, with a composite foreign key on `(property_id, database_id, type)` and a check that `type = 'formula'`, so a definition can't carry another database's id.
- Creating a formula property and its definition is one atomic operation.
- Changing a property's type to formula creates source `""`, `languageVersion` 1 and `rev` 0 in the same transaction. Changing it away deletes the definition.
- A client that has synced a formula property but not yet its definition uses that placeholder only for the editor. An edit from it sends `baseRev: 0`, so the server's revision check protects a real definition the client hasn't received. Evaluation yields `calculating`, never Empty.

**Only valid formulas are stored.** The value in `source` is `""`, or all of these hold: it parses, it contains no comma separator, every reference is by id, every function exists at its language version and passes `checkArity`, and every id satisfies the **id rule** below.

Drafts are editor state, held as **segments** rather than a string, so a reference already bound to an id stays bound through a concurrent rename:

```ts
type Segment =
  | { t: "text"; text: string }                     // typed text; any [name] in it resolves on save
  | { t: "ref"; id: string; label: string; status: "bound" | "deleted" | "missing" };

type PropertyContext = readonly { id: string; name: string | null; state: "live" | "deleted" | "tombstone" }[];  // this database only
```

**From segments to tokens.** Adjacent text segments are merged first. Each merged text run is lexed on its own, a `ref` segment is always exactly one reference token, and the parser runs over the combined token stream. So a reference chip inside an unterminated string is an error, and text can never combine with a chip to form a different token. Limits apply to the sum of text units plus one unit per `ref`. On segment input a diagnostic carries `start` and `end`, each `{ segment, offset }`: `segment` indexes the caller's array before merging, `offset` is in UTF-16 units of that segment's text, and a `ref` segment spans offsets 0 to 1.

**The id rule, used by both `toStored` and `validateStored`.** An id is allowed if it is `bound` or `deleted` in this database, or if it is a **reference token in the parsed `previousSource`**. This applies to typed ids and to `ref` segments. `previousSource` is a string, `""` when there is none, and if it doesn't parse it contributes no ids. A segment's `status` and `label` are recomputed from `properties` and never trusted. Duplicate, template and import flows pass the pre-rewrite source as `previousSource`, so a copy keeps references to deleted or missing columns as `missing`.

Rules:

- Conversion rewrites **only reference and separator tokens**, so the user's whitespace and layout are preserved.
- Inside brackets, `]]` is `]` and `[[` is `[`. A name starting with `#` begins with `##`, which decodes to one `#`. Whitespace is significant.
- Names in typed text resolve **among live properties of this database**, by exact match of NFC(typed name) against NFC(property name), then by a unique case-insensitive match using a per-code-point lower-case mapping. Two live properties with the same name after NFC are ambiguous. Resolution happens once, at save, and the result is an id, so engine differences can't change a stored formula. An ambiguous name is an error listing candidates.
- The printer writes `[#id]` when a name isn't unique among live properties compared after NFC, including after a restored property collides with a live name, or when the name can't be written under `NameBody`.
- **Reference status.** `bound` is a live property of this database, labeled with its current name. `deleted` is a soft-deleted property or a tombstone of this database, and `missing` is any other id. Both are labeled `[#id]`.
- `toStored` checks syntax and the id rule. `validateStored` also checks functions and arity at the definition's language version. A formula with a missing reference can still be edited elsewhere, and a bad id can't be added by hand.
- `displayText(segments, properties)` renders current labels with the printer's rules, so pasted text can't bind to a different property because a label went stale.
- The editor converts a typed reference to a `ref` segment when its bracket closes. Text not yet converted resolves at save.
- Stored to display to stored is the identity for all three statuses, when `previousSource` is that stored source. Display to stored is idempotent, but need not keep the typed spelling: `[unit price]` displays as `[Unit price]`.
- A deleted property stays as `[#id]`. Properties are soft-deleted with a retention period so undo restores the formula. At purge the name and options go, and a **permanent tombstone** `(id, databaseId, deletedAt)` remains, so a stored reference never changes meaning and an id is never reused.
- Other fields that point at a deleted property (backlink, rollup, filter, sort, group-by) stay in place and are ignored by the server at read time.

**`rewriteRefs(source, idMap: ReadonlyMap<string, string>)`** takes valid stored source and returns `{ ok: true, source }` or `{ ok: false, errors }`. It performs simultaneous substitution, so a swap works in one pass. Every map value must be a valid `PropertyId`. Unparseable source, comma separators and name references are errors, and a failure returns no partial output. Unmapped ids are left alone. Duplicate, template and import flows use it, and the M2 remapping work covers the rest of the schema ([write contract](formula-write-contract.md)).

## 5. Syntax tree and diagnostics

```ts
type Node =
  | { k: "number"; value: number; raw: string; span: Span }
  | { k: "string"; value: string; span: Span }
  | { k: "logical"; value: boolean; span: Span }
  | { k: "error"; code: ErrorCode; span: Span }
  | { k: "ref"; by: "id" | "name"; key: string; span: Span }           // key is decoded; an id key has no leading "#"
  | { k: "call"; name: string; args: (Node | null)[]; span: Span }  // name uppercased; null is an empty argument
  | { k: "unary"; op: "+" | "-"; arg: Node; span: Span }
  | { k: "percent"; arg: Node; span: Span }
  | { k: "binary"; op: BinaryOp; left: Node; right: Node; span: Span }
  | { k: "paren"; arg: Node; span: Span };
```

The tree is plain JSON, owned by us, and never stored. The stored form is the source string.

`parseFormula(source)` never throws. It returns `{ ok: true, tree: Node | null, warnings }` or `{ ok: false, errors, warnings }`. A diagnostic has a stable `code`, a UTF-16 `span`, `params` and optional fixes. Message text belongs to the UI layer.

Public API:

- `parseFormula(source)`, `print(tree)`, `references(tree)`, `FUNCTIONS`, `checkArity`
- `toDisplay(stored, properties): Segment[]`, `displayText(segments, properties): string`
- `toStored(segments, properties, previousSource): { ok: true; source; warnings } | { ok: false; errors; warnings }`
- `validateStored(definition, properties, previousSource): { ok: true } | { ok: false; errors }`
- `rewriteRefs(source, idMap)`

The diagnostic codes are listed in PR 2's description and fixed by the negative corpus.

`print` emits each number's `raw` spelling and keeps `paren` nodes. For **parser-reachable** trees, `print` then `parseFormula` gives the same tree, ignoring spans.

## 6. Limits

Deterministic. A formula over a limit is a diagnostic, never a crash.

| Limit | Value | Standard's minimum (3.7) |
| --- | --- | --- |
| Raw input, checked **before lexing** | 150,000 UTF-16 units | |
| Source length, including whitespace and intro, each reference token counted as 1 unit | 16,384 UTF-16 units | 1,024 characters |
| One reference token, raw | 514 units | |
| Tokens, excluding whitespace and the intro `=` | 4,096 | |
| Property reference occurrences | 256 | |
| Nesting depth: each `(` and each call is one level, including zero-argument calls, checked **on entry** | 128 | 7 function levels |
| Prefix operators in a run; `%` in a run | 8 each | |
| Arguments per call | 255 | 30 |
| Diagnostics per parse | 32 | |

Counting each reference as one unit means a formula's length doesn't change when a column is renamed. The largest display form is 16,128 + 256 × 514 = 147,712 units. The largest stored form is 16,128 + 256 × 66 = 33,024 units, within the 40,000 schema limit.

The 514-unit reference limit fits any valid name with every character escaped. A long name typed in a decomposed form can exceed it before NFC and is rejected with a diagnostic; the editor normalizes names it inserts.

Left-associative chains are bounded by the token limit, so a 200-term sum is valid. **All tree walkers iterate along the left spine.** With run caps and the nesting limit, recursion depth is bounded by the nesting limit times a small constant.

The lexer is a hand-written scanner with no backtracking and no regular expressions on untrusted input. The function registry is a `Map`, so `constructor` and `__proto__` are ordinary unknown names.

## 7. Function set (80)

Unknown names parse but are rejected by `validateStored`.

- **Math (17):** ABS, CEILING, EXP, FLOOR, INT, LN, LOG, LOG10, MOD, PI, POWER, ROUND, ROUNDDOWN, ROUNDUP, SIGN, SQRT, TRUNC.
- **Aggregates (9):** AVERAGE, COUNT, COUNTA, COUNTBLANK, MAX, MEDIAN, MIN, PRODUCT, SUM.
- **Text (17):** CONCATENATE, EXACT, FIND, LEFT, LEN, LOWER, MID, PROPER, REPLACE, REPT, RIGHT, SEARCH, SUBSTITUTE, T, TRIM, UPPER, VALUE.
- **Logic (10, our grouping):** AND, CHOOSE, FALSE, IF, IFERROR, IFNA, NOT, OR, TRUE, XOR.
- **Information (9):** ISBLANK, ISERR, ISERROR, ISLOGICAL, ISNA, ISNONTEXT, ISNUMBER, ISTEXT, NA.
- **Dates (15):** DATE, DATEVALUE, DAY, DAYS, EDATE, EOMONTH, HOUR, ISOWEEKNUM, MINUTE, MONTH, NOW, SECOND, TODAY, WEEKDAY, YEAR.
- **Ours (3):** DB.DATEONLY, DB.DATETIME, DB.HAS.

The standard requires a definer's prefix on non-standard names and forbids top-level-domain and country-code prefixes (5.7). `DB.` is neither, and doesn't depend on the product's final name.

**Arities** (minimum to maximum; `n` is the 255-argument limit). PR 3 checks each standard function against its entry in section 6 of the spec before committing the table.

| Arity | Functions |
| --- | --- |
| 0 | FALSE, NA, NOW, PI, TODAY, TRUE |
| 1 | ABS, COUNTBLANK, DATEVALUE, DAY, DB.DATEONLY, EXP, HOUR, INT, ISBLANK, ISERR, ISERROR, ISLOGICAL, ISNA, ISNONTEXT, ISNUMBER, ISOWEEKNUM, ISTEXT, LEN, LN, LOG10, LOWER, MINUTE, MONTH, NOT, PROPER, SECOND, SIGN, SQRT, T, TRIM, UPPER, VALUE, YEAR |
| 2 | DAYS, DB.HAS, EDATE, EOMONTH, EXACT, IFERROR, IFNA, MOD, POWER, REPT |
| 3 | DATE, MID |
| 4 | REPLACE |
| 1 to 2 | LEFT, LOG, RIGHT, ROUND, ROUNDDOWN, ROUNDUP, TRUNC, WEEKDAY |
| 1 to 3 | CEILING, FLOOR, IF |
| 2 to 3 | FIND, SEARCH |
| 3 to 4 | SUBSTITUTE |
| 3 to 6 | DB.DATETIME |
| 2 to n | CHOOSE |
| 1 to n | AND, AVERAGE, CONCATENATE, COUNT, COUNTA, MAX, MEDIAN, MIN, OR, PRODUCT, SUM, XOR |

## 8. Test plan

Every test file has positive, negative and edge-case suites. Coverage is the repo floor: 90% lines, statements and functions, 85% branches.

- **Importer (PR 0):** ids in the new shape; names sanitized and reported, including headers with newlines, bidi marks and over-long names after de-duplication; fidelity baseline unchanged.
- **Schema:** rewrite the existing id and expression tests to the new rules rather than deleting them. The "known limitation" zero-width id test becomes a rejection test. Cover 256 and 257 units, a surrogate pair counting as two, and an id ending in `-`. Non-NFC, blank-only and forbidden-character names are rejected by `PropertyNameInput` and accepted by `Property`. A parity test compares `PropertyNameInput` with the lexer on every forbidden code point.
- **Corpus:** 60 valid formulas in `packages/formula/fixtures/corpus.json`, 12 each for math, text, dates, logic and property references, with unique sources. Expected trees are **S-expressions written by hand**, never pasted from parser output. A separate **negative corpus** records the expected diagnostic code and span. Expected values are added once the semantics design is approved, and are not claimed as verified before that.
- **Precedence table:** every operator pair, both orders, against fully parenthesized forms after removing `paren` nodes. Every rejected shape in C1 to C4.
- **Registry:** the exact 80 names, per-category counts and every arity.
- **Property tests (seeded, with stated counts):**
  - a tree generator **independent of the parser** produces valid trees that print and reparse to the same tree;
  - stored to display to stored is the identity, including bound, deleted and missing ids, colliding names and names with `]]`, `##` and emoji;
  - display to stored is idempotent, and a rename swap during an open draft keeps each reference on its original id;
  - `rewriteRefs` is checked on swaps, chains and invalid map values, and an injective map followed by its inverse restores the source when its range is disjoint from the other ids;
  - token soup never throws, with assertions on the accept/reject ratio and that every node kind occurs.
- **Linearity:** assert scanner and parser step counts at 1×, 2× and 4× sizes, never wall-clock time, and include a deliberately quadratic mutant to prove the test can fail.
- **Boundaries:** each limit at maximum and just over; empty, whitespace-only, Unicode, surrogates; invalid and foreign ids; deleted and renamed properties.
- **Stack safety:** a 2,048-term chain and the deepest valid nested formula run in a worker with a pinned small stack, calibrated so a named naive-recursive-walker mutant fails there.
- **Failure state:** with `properties` and `idMap` deep-frozen, a failed `toStored`, `rewriteRefs` or validation throws nothing, returns no partial output and leaves them equal to a prior copy.
- **Mutation checks:** named mutant tests for precedence levels, associativity, constraints and escapes, so they can be rerun.

## 9. Dependencies

None at runtime. A hand-written recursive-descent parser fits: the grammar is small, diagnostics matter and it has to run on client and server.

## 10. What this design commits us to

- Bracket syntax with stored ids, `;` as the stored separator, and the rejected shapes.
- The `FormulaDefinition` fields, soft-deleted properties and permanent id tombstones.
- The 80 function names, but **not** yet their computed behavior.

## 11. Decisions for the product owner

1. **`-2^2` and `a=b=c` are rejected until parenthesized.** Recommendation: keep.
2. **Commas are accepted when typing and stored as semicolons.** Recommendation: keep.

The evaluator decisions are in the semantics design.

## 12. Review

**Round 1 (draft 1), four models with separate focuses, each blind to the others.** 11 blockers: undefined reference syntax, depth limit rejecting ordinary sums, length limits breaking after renames, unsafe ids, torn version and source, permission leaks, no id remapping, and four in date, sort and number semantics. The spec fact-check found `1.` is not a valid number and corrected several "same as the standard" claims.

**Round 2 (draft 2), three models.**

- Grammar (with a throwaway parser, 2.6M exhaustive strings and 629K derivation counts): **no blockers**, zero ambiguous sequences. Gaps fixed here: unbounded `%` and prefix runs, a length check that needed lexing first, `[#x]` typed by hand, `rewriteRefs` preconditions, unusable `$` names, undefined malformed references, the empty formula.
- Storage and contract: 4 blockers. Those affecting stored shape are fixed here (separate definition record, its own revision). The rest are M2 and M3 work in the semantics design.
- Semantics: 7 blockers, all carried into the semantics design with their fixes.

**Round 3 (draft 3), two models.** The syntax core passed: about 22M exhaustive strings with no parser disagreement, and the limit arithmetic is a true upper bound. Six blockers, fixed here: the stricter ids broke the CSV importer (now PR 0); nothing enforced one definition per formula; fields the sync contract needs were missing; a stored unknown id couldn't be re-saved; a rename swap could silently rebind an open draft; and a name with a lone surrogate had no display form.

**Round 4 (draft 4), two models, each building the design in throwaway code.** The parser (PR 2) was declared buildable as written. Four blockers, all fixed here without a redesign: how draft segments become tokens was undefined, the id rule was vacuous, PR 0 depended on a predicate from PR 1, and PR 1 failed typecheck in the importer.

**Round 5 (draft 5), closure check by one model.** All earlier blockers confirmed closed, and the 80-name arity table matches the function list. One new blocker (sections disagreed on strict versus lenient `Property.name`) and three gaps (sanitizer trim, NFC on both sides of name matching, diagnostic shape on segments) are fixed in this draft. 

**Code review (built code), three models.** The lexer, forms and schema/importer reviews each ran adversarial inputs against the code. Fixed: a large paste crashed `toStored` (spread onto the stack); a stack overflow could escape `parseFormula` when the caller had little room; end-of-input diagnostics fell outside their segment; invalid language versions were accepted; quick fixes were missing for C4 and on segments (fixes are now insertions and replacements that work around chips); a resolved id with a bad shape could split into two references. These fixes have regression tests but no further outside review.
