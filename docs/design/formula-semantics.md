# Formula evaluator semantics: design

Companion to [formula-grammar.md](formula-grammar.md). This covers what a formula computes, and the sync, permission and evaluation contract.

Status: **draft. Not approved, and must pass its own independent review before the evaluator is built in M3.** It incorporates every finding from two review rounds, but the fixes in this draft have not themselves been re-reviewed.

## 1. Types

Number (IEEE 754 double), Text, Logical, Date (calendar date), DateTime (UTC instant, millisecond resolution), Empty, Error, List (flat, of scalars).

| Property | Value | Empty when |
| --- | --- | --- |
| text, url | Text | `""` or unset |
| number | Number (a cell showing 50% stores 0.5) | unset |
| select | Text (option name) | unset |
| multi-select, person | List of Text | no items |
| relation | List of Text (titles of **readable** targets) | no readable items |
| date | Date when stored as `YYYY-MM-DD`, DateTime when stored as a UTC instant | unset |
| checkbox | Logical | never |
| formula, rollup | their result | their result |

## 2. Numbers

**`canon(x)`** is used wherever a number is compared, sorted, grouped, tested for wholeness, rounded or converted to Text:

- a safe integer is unchanged;
- for 1e15 ≤ |x| < 1e16, the nearest integer;
- otherwise `Number(x.toPrecision(15))`;
- if that isn't finite, `x`.

Tested in review: monotonic and idempotent across 2.98M values, including adjacent doubles at boundaries.

**Subtraction.** The result of `a-b`, or `a+b` with opposite signs, is 0 exactly when the canonical values cancel, otherwise the raw IEEE result. So `a=b` and `a-b=0` agree by construction, and `1000000000000002-1000000000000001` is 1. `SUM` is a left fold of the operator `+`.

Accumulated binary error is not hidden: `1000000.1-1000000=0.1` is FALSE. Money comparisons should use `ROUND`.

NaN or infinity becomes `#NUM!`. Division by zero is `#DIV/0!`. `0^0` is `#NUM!`, `0^-1` is `#DIV/0!`. `-0` becomes 0.

**Rounding.** `ROUND` works on canon's decimal digits, half away from zero, so `ROUND(1.005;2)` is 1.01. `INT`, `TRUNC`, `CEILING`, `FLOOR`, `ROUNDUP` and `ROUNDDOWN` operate on `canon(x)`. `MOD` returns 0 when `canon(a/b)` is whole.

**Determinism.** JavaScript engines disagree on `Math.exp`, `Math.log` and friends. In review, V8 and JavaScriptCore differed after `canon` on 1,209 of 200,000 `EXP` inputs. So:

- `exp`, `ln`, `log10` and non-integer `pow` are **our own pure TypeScript implementations**, versioned with the language;
- integer-exponent `^` uses one named algorithm (square-and-multiply), with negative exponents as `1/x^|n|`;
- `LOG` and `LOG10` return exact integers for exact powers.

**Number to Text.** `String(canon(x))` with `e` replaced by `E`: plain decimal for 1e-6 ≤ |x| < 1e21, otherwise an exponent. `VALUE` accepts that output, including exponents.

## 3. Operators

Error operands propagate first.

| Operator | Valid operands | Result |
| --- | --- | --- |
| `+` | Number/Logical/Empty pairs | Number |
| `+` | Date + whole Number, either order | Date |
| `+` | DateTime + Number, either order | DateTime |
| `-` | Number/Logical/Empty pairs | Number |
| `-` | Date − whole Number | Date |
| `-` | DateTime − Number | DateTime |
| `-` | Date − Date | Number of calendar days |
| `-` | DateTime − DateTime, or a mix | Number of days (elapsed time; a mix promotes the Date) |
| `+`, `-` | a Date or DateTime with Empty | **Empty** |
| `*` `/` `^` | Number/Logical/Empty | Number |
| unary `-`, `%` | Number/Logical/Empty | Number |
| unary `+` | anything | unchanged (6.4) |
| `&` | anything except Error | Text |
| anything else, including Logical + Date | | `#VALUE!` |

An Empty read from a **date property** keeps a date tag, so `[Due]+7` on a blank row stays Empty rather than becoming 7. The tag does not affect equality or sort.

## 4. Conversions

| From | To Number | To Text | To Logical |
| --- | --- | --- | --- |
| Number | | section 2 | non-zero |
| Text | `#VALUE!` | | `#VALUE!` |
| Logical | 0 or 1 | `TRUE`, `FALSE` | |
| Date | `#VALUE!` | `YYYY-MM-DD` | `#VALUE!` |
| DateTime | `#VALUE!` | ISO 8601 in the workspace zone, with offset | `#VALUE!` |
| Empty | 0 | `""` | FALSE |
| List | `#VALUE!` | items joined with `, `; an Error item propagates | `#VALUE!` |

## 5. Dates

- Range 0001-01-01 to 9999-12-31, proleptic Gregorian. Out of range is `#NUM!`.
- Date ± n is calendar arithmetic. DateTime ± n is exactly n × 86,400 seconds, rounded to the nearest millisecond. Use `EDATE` for calendar months.
- Field functions and DateTime to Text use the **workspace time zone**.
- A Date and a DateTime are **never `=`**. Compare days with `DB.DATEONLY`. This avoids a non-transitive equality in zones that skipped a whole day (Pacific/Apia, 2011-12-30).
- Ordered comparison and mixed subtraction promote the Date to the first valid instant of its day. Sort order is `(instant, Date before DateTime, calendar day)`.
- `DB.DATETIME(y;m;d;h;mi;s)` builds a DateTime in the workspace zone. A nonexistent local time moves forward to the next valid instant, and a repeated one uses the earlier.
- `TODAY` and `NOW` read **one clock value per evaluation pass**.
- **Time zone data is pinned.** The server sends the workspace zone's transition table with its tzdata version. The evaluator never calls `Intl`.

## 6. Comparison and sort

- Same type compares normally.
- In comparisons and sort keys, Text `""` **is** Empty. Arithmetic and `ISTEXT` are unaffected.
- Empty equals Empty and nothing else. Any ordered comparison involving Empty is FALSE, so a row with no due date is neither before nor after a date. `NOT(a<b)` differs from `a>=b` on blanks.
- Other mixed types: `=` is FALSE, `<>` is TRUE, ordered comparisons are `#VALUE!`.
- Lists are equal when they have the same items in the same order. Use `DB.HAS(list; value)` for membership.
- Any Error operand yields that Error.

**Text comparison.** NFC, then Unicode **simple case folding** from a table generated into `packages/formula` and pinned per language version, then NFC again. Comparison is by code point, never locale collation. `ß` does not equal `SS`. See decision 4.

**Text positions** count code points in the original text. `SEARCH` reports positions in the original, even though it matches on folded text.

**Sort and group key.** A total order, separate from `<`, used by view sorts, grouping and filters: Number < Text < Logical < Date/DateTime < List < Error. **Empty sorts last in both directions.** Lists compare item by item, Errors by standard code, and the final tie-break is row id. Keys are precomputed once per (row, property), and invalidated when the workspace zone changes.

## 7. Aggregates

An argument is **reference-like** if, after removing `paren` and unary `+`, it is a `ref` node. List items count as reference-like. Everything else is **computed**. This is syntactic, so it doesn't change when a value moves into another property.

| Value | `SUM` `AVERAGE` `PRODUCT` `MEDIAN` `MIN` `MAX`, reference-like | Same, computed | `COUNT` | `COUNTA` | `COUNTBLANK` |
| --- | --- | --- | --- | --- | --- |
| Number | used | used | counts | counts | no |
| Empty | skipped | skipped | no | no | counts |
| Text | skipped | `#VALUE!` | no | counts | counts only `""` |
| Logical | skipped | 0 or 1 | no | counts | no |
| Date, DateTime | `MIN`/`MAX` only | `MIN`/`MAX` only | no | counts | no |
| Error | propagates | propagates | no | counts | no |
| List | flattened | flattened | per item | per item | per item |

`MIN` and `MAX` over dates use the section 5 order and return the original value. With nothing to use: `SUM` is 0, `PRODUCT` is 1, `AVERAGE` and `MEDIAN` are `#DIV/0!`, `MIN` and `MAX` are Empty.

## 8. Evaluation order and errors

- Arguments evaluate left to right. The leftmost Error wins, and an operand Error wins over a conversion error.
- `IF`, `CHOOSE`, `IFERROR` and `IFNA` are lazy: only an evaluated branch can raise. `AND` and `OR` evaluate all arguments.
- `IF(c;1)` with a false condition is FALSE. An empty argument evaluates to Empty.
- **A cycle is the single static rule.** Every property in a cycle is `#REF!` before evaluation, regardless of laziness, and `IFERROR` inside a cycle can't catch it. A parent-child rollup over a self-relation is a property-level cycle even if the row data is acyclic.
- Evaluation has no I/O. `INDIRECT`, `OFFSET`, `INFO`, `HYPERLINK`, `FORMULA`, `CELL` and `DDE` are excluded.

## 9. Language versions

- Evaluators support every version permanently.
- A writer stamps the lowest version V where every function and operator used exists in V **and has the same semantics as the current version**, from a per-feature table (introduced, last changed). The server recomputes the stamp and rejects a mismatch. Empty source is version 1.
- A formula's **effective version** is the highest of its own and its dependencies'. A client below it shows "update required", and the value is excluded from filters.
- On an old client such a formula is read-only. It may only be replaced entirely, at the client's own version, with a warning that this discards the newer source.

## 10. Cost

- **Fuel is per (row, property)**, charging only that cell's own work, from a cost table versioned with the language. Exhaustion is `#NUM!` with a reason. It's identical for identical inputs.
- A per-pass cap aborts the pass and shows "calculating". It doesn't change individual values.
- One evaluation per (row, property) per pass. Dependency depth across formulas is capped.
- `REPT` checks its size before allocating. Text is capped at 32,767 code points, else `#VALUE!`. Lists are capped at 10,000 items.
- Admins can disable a formula with a stored flag, without evaluating it.
- The 200 ms target is stated separately for cold and warm passes and measured on the throttled phone profile, including server work for guests.
- Cache keys cover read-set version, input revision, language version, zone version and a clock bucket for volatile formulas.

## 11. Sync, permission and write contract (M2)

- **All writes** from the UI, REST and MCP go through one server endpoint that runs `validateStored`, enforces limits and requires schema-edit permission. Agents get a strict mode: unresolved or ambiguous names return an error with candidates.
- **Concurrent edits.** Each formula write carries `baseRev`. The server accepts it if it matches the current `rev`, or if the current `rev` came from the same client's unbroken run of queued writes and `baseRev` is at or after the start of that run. Each write has an operation id, so a retried write is idempotent and a stale replay can't overwrite newer work. The client id, run start and operation ids are server-only. Results are **per operation, never a batch-wide rejection**. A losing source is saved to a `property_conflicts` record (`propertyId`, `authorId`, `source`, `languageVersion`, `baseRev`, `createdAt`), synced only to its author. Only the server assigns `rev`, and a definition edit doesn't bump `Property.version`. This amends ADR 0006's last-writer-wins rule for formulas.
- **Ids.** The server rejects creating an id that already exists, including soft-deleted ones, and keeps a permanent ledger.
- **Remapping** on duplicate, template and import covers formulas, row values keyed by property id, `targetDatabaseId`, `backlinkPropertyId`, rollup targets, views, filters (including `Filter.value`), sorts, group-by and select option ids, using separate maps for properties, databases and views.
- **Cycles.** The server always accepts a write that creates a cycle, because two offline clients can each write half of one. Detection runs on the **full schema graph**, so every principal sees the same `#REF!`, naming only properties they can see. The residual disclosure, that some cycle exists, is accepted.
- **Results are derived data, never an authority**, and are not stored in synced rows.
- **Permissions.** The evaluator receives only what the principal can read. Relation lists and rollups are filtered to readable targets, and the relation join table is sync-scoped the same way. Unreadable targets are omitted and raise no errors. MCP, exports, search and AI context use the requester's read set.
- **Row-only guests** don't receive `FormulaDefinition`. The server computes their results, including the effective language version, into a per-principal `formula_results` stream and also handles their filters and sorts. Offline, they use the last results with a stale marker.
- **Export safety.** Results written to Markdown or YAML are escaped by the exporter.

## 12. Decisions for the product owner

1. **Floating point, not decimal.** `canon` hides most rounding noise, but money arithmetic can still need `ROUND`. Recommendation: floating point.
2. **A blank is not zero in comparisons**, though it still counts as 0 in arithmetic. So `[a]=0` is FALSE while `[a]+0=0` is TRUE on a blank. Recommendation: keep.
3. **Row-only guests get server-computed results and never see formula source.** Recommendation: keep.
4. **Unicode case-folding data.** Exact, engine-independent text comparison needs a table generated from Unicode's data files. That license (Unicode-3.0) is permissive but **not on our allowlist**, so adding it is a policy decision and needs a decision record. Recommendation: allow it after counsel's week-0 review.

## 13. Review findings carried here

Round 1 semantics: Date/DateTime comparison, time zone rules, a total sort order, and rounding beyond comparisons. Round 2 semantics, tested on V8 and JavaScriptCore: snap erased real integer differences, `canon` wasn't monotonic and could overflow, the sort key contradicted `=` for blanks, Date/DateTime equality wasn't transitive, math and time zones differed across engines, blank dates broke common formulas, and aggregate rules were undefined. Round 2 contract: version stamping, compare-and-set in the upload queue, guest delivery, and per-pass fuel.
