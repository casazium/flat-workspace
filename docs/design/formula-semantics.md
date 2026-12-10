# Formula evaluator semantics: design

Companion to [formula-grammar.md](formula-grammar.md). This covers what a formula computes, and the permission, version and sync contract around it.

Status: **draft 5, approved by the product owner on 2026-11-23, after four independent reviews, the product owner's four decisions and three rounds of closure checks (section 16).** No evaluator code exists. The build plan is in [formula-evaluator-plan.md](formula-evaluator-plan.md). The M2 write protocol is now in [formula-write-contract.md](formula-write-contract.md).

**Product decisions (2026-11-23):**

1. Floating point, with exact add and subtract for ordinary decimals.
2. A blank is not zero in comparisons.
3. Guests invited to only some rows see formula columns as not available at first.
4. Unicode-3.0 data is allowed after counsel's week-0 review, with a decision record. Until then the evaluator can't ship with non-ASCII case folding.

**Conventions.** "`#X`" means the function returns that error. Where this design differs from OpenFormula on purpose, it says **(differs)**. Everything else follows ODF 1.3 Part 4, section 6. Golden vectors in `packages/formula/fixtures` pin each rule below and run on V8, JavaScriptCore and SpiderMonkey in CI.

## 1. Values

Types: Number (IEEE 754 double), Text, Logical, Date (calendar date), DateTime (UTC instant, whole milliseconds), Empty, Error, List (flat, of scalars).

**Errors:** `#N/A`, `#DIV/0!`, `#VALUE!`, `#REF!`, `#NAME?`, `#NUM!`. Each may carry one fixed reason code: `cycle`, `depth`, `deleted`, `disabled`, `fuel` or `list-limit`. An Error value and its reason pass unchanged through operators, functions and dependency reads. A domain error a function creates has no reason. Reasons never contain property names or values. "Not available", "update required" and "calculating" are **cell states, not Errors** (section 10), so `IFERROR` and `ISERR` can never see them.

**Empty** has one flag, `date`. A date-tagged Empty is a blank that came from a date. It is part of the value and survives everything in section 4. It affects arithmetic only, never equality or sort.

| Property | Value | Empty when |
| --- | --- | --- |
| text, url | Text | `""` or unset |
| number | Number (a cell showing 50% stores 0.5) | unset |
| select | Text (option name) | unset, or an option id with no matching option |
| multi-select | List of Text (option names) | no items |
| person | List of Text (member display names at read time) | no items |
| relation | List of Text (titles of **readable** targets) | no readable items |
| date | Date for `YYYY-MM-DD`, DateTime for a UTC instant | unset (date-tagged) |
| checkbox | Logical | never |
| formula | its result; source `""` is Empty | its result |
| rollup | its result | its result |

A deleted or missing reference is `#REF!` (reason `deleted`). A rollup whose relation or target is deleted, or of an unexpected type, is also `#REF!` (reason `deleted`). A disabled formula is `#N/A` with reason `disabled`, and stays in the cycle graph.

**Text at every boundary** (property read, literal, function result) is NFC and well-formed, with a lone surrogate replaced by U+FFFD. An empty List is normalized to Empty. List items are never Lists, and an item that is Empty or Text `""` is dropped when the List is built. A List left with no items is Empty, date-tagged if any dropped item was. Callers normalize numbers and text before building a List.

## 2. Numbers

**`canon(x)`** is used wherever a number is compared, sorted, grouped, tested for wholeness, rounded or converted to Text, except where this section names `snap`:

- a safe integer is unchanged;
- for 1e15 ≤ |x| < 1e16, the nearest integer, ties away from zero;
- otherwise `Number(x.toPrecision(15))`;
- if that isn't finite, `x`.

For x ≠ 0, `canon(-x) = -canon(x)`. Review confirmed it is monotonic and idempotent over 1.5M adjacent doubles, including boundaries.

**`snap(x)`** is `x` when |x| ≥ 1e14, as an explicit exception. Otherwise it is `canon(x)` when |canon(x) − x| ≤ 8 ulp(m), where m is the smaller of |x| and |canon(x)|, and `x` if not. Using m keeps `snap` monotonic across powers of two. A value with more than 15 significant digits can move, which matches `canon`, so a result never disagrees with the number shown. `ulp(x)` is the spacing of doubles just above |x|. It removes binary noise without moving a real fraction: `INT(2.9999999999999996)` is 3, but `INT(123456789012345.5)` is 123456789012345. `INT`, `TRUNC`, `ROUNDUP`, `ROUNDDOWN` and whole-number arguments use `snap`. `CEILING`, `FLOOR` and `MOD` use the step count below instead, so for \|x\| ≥ 1e14 `INT(x)` and `FLOOR(x;1)` can differ beyond the 15th digit.

**Add and subtract.** For `a+b`, let b′ = b. For `a-b`, let b′ = −b. With A = canon(a) and B = canon(b′):

1. If A = −B, the result is 0.
2. Otherwise, if neither A nor B is subnormal, each has at most 14 significant digits in its shortest round-trip decimal (trailing zeros don't count, and 0 has none) **and the exact decimal A + B has at most 15 significant digits**, convert it to the nearest double.
3. Otherwise, the raw IEEE result of `a + b′`, on the operands themselves and not on A and B.

So `10.1-10` is exactly 0.1, a hundred `0.1`s minus `10` is 0 in any order, `1-1/3-1/3-1/3` is 0, and `a=b` agrees with `a-b=0` for Numbers. The exact path uses scaled `BigInt`. Safe-integer pairs take a fast path. Every other addition costs about 0.2 to 0.7 µs on a desktop, so it has its own fuel cost, and M3a must measure it against the section 11 target.

`SUM` is a left fold of this Number add rule over the values section 8 uses. `%` is division by 100. Overflow is `#NUM!`, checked after each operation. Computed underflow to 0 is allowed. `-0` becomes 0.

**Whole-number arguments** (counts, positions, digits, indexes, month offsets): `snap`, then truncate toward zero. A result outside the safe-integer range is `#NUM!`, checked before the function's own rules. `CEILING` and `FLOOR`'s mode is a whole-number argument. Exponents are not whole-number arguments.

Numeric functions in this section return a **date-tagged Empty** when a Number-typed argument is date-tagged, so `ABS([Due]-[Start])` stays blank. The order is: Errors, then that rule, then type errors in every argument, then whole-number range, then domain errors. `POWER` has exactly the `^` rules of section 4. A List in a numeric argument is `#VALUE!`, even when it holds an Error. A date-tagged Empty in a whole-number argument (digits, mode, count) is 0. Section 8 aggregates are exempt and use their own table.

**Math library.** `exp`, `ln`, `log10` and non-integer `pow` are written from scratch in TypeScript, accurate to 1 ulp, and versioned with the language. Their arithmetic may use only `+ - * /`, `Math.sqrt`, `floor`, `ceil`, `trunc`, `abs` and typed-array or `DataView` bit access. Routing a value may also use `snap` from this section. `Math.pow`, `**`, `Math.exp`, `Math.log*`, `expm1`, `cbrt` and `hypot` are banned in the evaluator, by a test. No third-party math code is ported.

| Function | Rule |
| --- | --- |
| `x^n`, `POWER` with whole n (n = `snap(y)` is whole, at any size) | Left-to-right binary exponentiation in double-double arithmetic, keeping a mantissa in [0.5, 1) and a separate integer binary exponent, so nothing overflows midway. Negative n takes the reciprocal in that form. Round once from (hi, lo, exponent) to the final double, including subnormals, accurate to 1 ulp of x^n. The two-sum, two-product and reciprocal algorithms are defined by the first implementation and frozen by golden vectors, including very large n. The exponent saturates rather than overflowing. Negative n powers first and takes the reciprocal after. Only the final result is range-checked, so `2^-1030` is correct |
| `x^y`, other y | Uses n = `snap(y)` as the exponent, so binary noise in an exponent doesn't change the result. When n is 0.5, `SQRT(x)`. Otherwise in-house `pow` with an extended-precision log, accurate to 1 ulp of x^n. Negative base is `#NUM!` |
| Zero base | `0^0` is `#NUM!`; `0^y` is 0 for y > 0 and `#DIV/0!` for y < 0, for any y |
| `SQRT` | Negative is `#NUM!` |
| `LN`, `LOG10`, `LOG(x;b=10)` | x ≤ 0 is `#NUM!`; b ≤ 0 or `canon(b)` = 1 is `#NUM!`. `LOG` is the ratio of in-house `ln`. If `snap(result)` is whole, `LOG` returns that integer. `LN` and `LOG10` are not snapped |
| `ROUND(x;d=0)` | On canon's decimal digits, half away from zero. `ROUND(1.005;2)` is 1.01 |
| `ROUNDUP`, `ROUNDDOWN`, `TRUNC` (x; d=0) | Same digit method: away from zero, toward zero, toward zero. `ROUNDDOWN(1.15;2)` is 1.15, and the digits are those of `String(snap(x))`. The spec's `TRUNC` syntax requires d but its text allows omitting it; d is optional |
| `INT(x)` | Floor of `snap(x)` |
| *Step count* | For N and a step S, below a quotient of 1e15: k is N/S in double, rounded to 15 significant digits by `canon`, then made whole with `floor` (toward −infinity) or `ceil`. So a value that displays as a multiple counts as one, as in spreadsheets. If k × S then lands on the wrong side of N (for `MOD`, a remainder whose sign differs from b) and doesn't have N's `canon`, k moves one step back. If k × S doesn't have N's `canon` but the neighboring multiple on the other side does, the neighbor is used, because it displays as N. k × S is the double nearest the exact decimal product when S has at most 15 significant digits and isn't subnormal, and the double product otherwise. At a quotient of 1e15 or more, in size and on the raw double quotient, the count can't be whole in 15 digits, so the exact paths in `CEILING`, `FLOOR` and `MOD` apply |
| `CEILING`, `FLOOR` (N; S; M) | S defaults to +1, or −1 for negative N. N = 0 or S = 0 gives 0. Opposite signs are `#NUM!`. The result is k × \|S\| with N's sign, where k is the step count of \|N\| and \|S\| rounded up or down. For N ≥ 0, `CEILING` rounds up and `FLOOR` down. For N < 0 with M = 0, rounding is toward ±infinity as the standard says: `CEILING` rounds the count down, `FLOOR` up. With M ≠ 0, `CEILING` rounds up and `FLOOR` down. If N/S underflows to 0, the rounding-up case gives S and the other 0. At a quotient of 1e15 or more, or on overflow, the result is the exact multiple on the shortest decimals of N and S, as the nearest double, when S has at most 15 significant digits and neither is subnormal; N is kept when it is already the nearest double to a multiple. Repeating the function never changes the displayed value; it can change bits beyond the 15th digit only where the step is close to the spacing of doubles at N. Otherwise the result is N. A result can pass N only where it has N's `canon`, that is, beyond the 15th significant digit |
| `MOD(a;b)` | b = 0 is `#DIV/0!`. Sign follows the divisor. MOD uses the same step count k as `FLOOR`, rounded down: it is a − k × b. It is 0 when k × b or (k + 1) × b has the same `canon` as a, tested with k before the step-back. Otherwise the remainder is exact when a and b are safe integers, exact on the shortest decimals when b has at most 15 significant digits and neither is subnormal, and in double if not. At a quotient of 1e15 or more, or on overflow, MOD is the exact floored remainder of the shortest decimals under that same condition, or JS `%` adjusted to b's sign. A result whose `canon` equals `canon(b)` is 0. With a repeating step the remainder carries ordinary cancellation noise, as in spreadsheets |
| `SIGN`, `ABS`, `PI`, `EXP` | As the standard |

**Number to Text.** `String(canon(x))` with `e` replaced by `E`: plain decimal for 1e-6 ≤ |canon(x)| < 1e21, otherwise an exponent such as `1E+21`.

## 3. Text

All tables are generated from pinned Unicode data, with the version tied to the language version. The evaluator never calls `toLowerCase`, `toUpperCase`, `localeCompare` or `Intl`. `normalize` is replaced by the pinned NFC.

- **Data version:** language version 1 pins one Unicode version and its CaseFolding (C and S), simple case mappings and NFC data, named in the decision 4 record.
- **Equal, sort, group:** NFC, simple case fold, NFC, compare by code point. `ß` doesn't equal `SS`, and Turkish `İ` doesn't equal `i`.
- **`SEARCH`:** returns the smallest position i for which some j has key(T[i..j)) = key(needle), where key is the equality key above, so it agrees with `=`. It charges fuel for its text arguments before normalizing them; then `searchStep` for each code point of the folded decompositions its window's leading edge enters, paid for 1,024 characters at a time before the edge enters them (an early match keeps the rest of its chunk); then `searchCodePoint` for each code point of each slice whose canonical decomposition has exactly the needle's multiset of code points. Exceeding the cell's fuel aborts the cell.
- **Positions and `LEN`** count code points of NFC text.
- **Cap:** any Text **produced** by a function, operator or conversion, including `&` and List to Text, over 32,767 code points of its NFC result is `#VALUE!`. A canonical decomposition has at most 4 code points, so summed operand lengths over 4 times the cap are rejected without building the text. Otherwise the exact NFC result is computed and measured, because NFC of a join can be longer or shorter than its parts. A long property value can be read, and `T` passes it through.

Except in `T`, Errors come first in every text function and in `&`: the leftmost Error operand, then the first Error item of the leftmost List holding one, before any conversion or argument check.

| Function | Rule |
| --- | --- |
| `LEFT`, `RIGHT` (T; n=1) | n < 0 is `#VALUE!` |
| `MID(T;s;n)` | s < 1 or n < 0 is `#VALUE!`; s past the end is `""` |
| `REPLACE(T;s;n;new)` | s < 1 or n < 0 is `#VALUE!`; s past the end appends |
| `FIND(needle;T;s=1)` | Exact code points, no wildcards. s < 1 or s > LEN+1 is `#VALUE!`. Empty needle returns s. Not found is `#VALUE!` |
| `SEARCH(needle;T;s=1)` | As `FIND`, but folded. **No wildcards in version 1** |
| `SUBSTITUTE(T;old;new;which)` | Left to right, non-overlapping. After Errors, which < 1 is `#VALUE!`, checked before T is converted. Empty `old` returns T. which past the last occurrence returns T |
| `REPT(T;n)` | After Errors, n is converted first; n < 0 is `#VALUE!`; then empty T is `""` without looping |
| `TRIM` | Removes leading and trailing U+0020 and collapses inner runs of it |
| `UPPER`, `LOWER` | Pinned simple mappings, one code point to one, then NFC, so `LEN` can change |
| `PROPER` | A letter after a character that is neither a letter nor a mark gets simple titlecase. Every other code point gets simple lowercase. `o'neil` is `O'Neil`, `2nd` is `2Nd` |
| `EXACT` | Code points of NFC text, case-sensitive |
| `T(x)` | Text stays; anything else is `""`, including a List; an Error propagates |
| `LEN` | Code points |
| `CONCATENATE` | Same as `&` |
| `VALUE(T)` | Trims U+0020. Accepts `[+-]? (D+ (. D+)? | . D+) ([eE] [+-]? D+)? %?`, with ASCII digits only. Everything else is `#VALUE!`, including `""`, `5.`, hex, `Infinity`, grouping, currency, times and dates **(differs)**. The number is range-checked before `%`: overflow or a non-zero value underflowing to 0 is `#NUM!` |

## 4. Operators

Error operands propagate first, leftmost wins, and an operand Error wins over a conversion error.

| Operator | Operands | Result |
| --- | --- | --- |
| `+`, `-` | Number/Logical/untagged Empty pairs | Number |
| `+` | Date + whole Number (`snap`), either order | Date |
| `+` | DateTime + Number, either order | DateTime |
| `-` | Date − whole Number (`snap`); DateTime − Number | Same type |
| `+`, `-` | Date or DateTime ± untagged Empty, or untagged Empty + either | The date, unchanged |
| `-` | Number or untagged Empty − date | `#VALUE!` |
| `-` | Date − Date | Calendar days |
| `-` | DateTime − DateTime, or a mix | Elapsed days (a mix promotes the Date) |
| `+`, `-`, `*`, `/`, `^`, unary `-`, `%` | any operand is a **date-tagged Empty**, the other being Number, Logical, Empty, Date or DateTime | date-tagged Empty |
| `*` `/` `^` | Number/Logical/untagged Empty | Number |
| unary `-`, `%` | Number/Logical/untagged Empty | Number |
| unary `+` | anything | unchanged, including the tag |
| `&` | anything except Error | Text |
| anything else, including Logical + Date | | `#VALUE!` |

The tag survives parentheses, unary `+`, a selected `IF`/`CHOOSE`/`IFERROR`/`IFNA` branch, formula properties, date-target rollups, and `MIN`/`MAX` whenever any input was a date or tagged. So on a blank row, `[Due]+7`, `[Due]-[Start]`, `ABS([Due]-[Start])` and `MAX([d1];[d2])+7` are all blank. `Date + 1.5` is `#VALUE!`. `[Start]+[DelayDays]` with a blank delay keeps the start date.

## 5. Conversions

| From | To Number | To Text | To Logical |
| --- | --- | --- | --- |
| Number | | section 2 | non-zero |
| Text | `#VALUE!` | | `#VALUE!` |
| Logical | 0 or 1 | `TRUE`, `FALSE` | |
| Date | `#VALUE!` | `YYYY-MM-DD` | `#VALUE!` |
| DateTime | `#VALUE!` | `YYYY-MM-DDTHH:mm:ss.sss` in the workspace zone, with `±HH:MM`, or `±HH:MM:SS` if the offset has seconds | `#VALUE!` |
| Empty | 0 | `""` | FALSE |
| List | `#VALUE!` | items joined with `, `; the first Error item propagates, before any item is converted | `#VALUE!` |

## 6. Dates

- **Range:** Dates are 0001-01-01 to 9999-12-31, proleptic Gregorian. DateTimes are 0001-01-01T00:00:00.000Z to 9999-12-31T23:59:59.999Z. Only results are range-checked, so `DATE(0;13;1)` is valid. A result outside the range, or a local field or Text outside years 1 to 9999, is `#NUM!`. Promoted instants are internal and never range-checked.
- **Time zone.** The evaluation context holds `ZoneData` (section 9a), sent by the server. The evaluator never calls `Intl` or `Temporal`. Stored instants are never rewritten when tzdata changes, so a future wall-clock time can move if a zone's rules change.
- **Promotion** of a Date is the first valid instant of that day in the zone. A wholly skipped day (Pacific/Apia 2011-12-30) promotes to the next valid instant.
- **Rounding:** DateTime ± n adds `Math.abs(n) * 86400000` computed in double, rounded half away from zero to the millisecond, with n's sign.
- **One clock reading per evaluation pass.** `NOW()` and `TODAY()` use `clock.nowUtcMs` exactly as passed. The caller floors it to a bucket if it wants one, and the evaluator never rounds it.

| Function | Rule |
| --- | --- |
| `DATE(y;m;d)` | Arguments use the whole-number rule. **Years are literal** (`DATE(24;1;1)` is year 24). Months normalize first, then days overflow: `DATE(2024;2;31)` is 2024-03-02 |
| `DATEVALUE(T)` | `YYYY-MM-DD`, or `YYYY-MM-DDTHH:mm(:ss(.s+)?)?` with `Z` or `±HH:MM(:SS)?`, converted to the workspace zone's local date. With no offset, the written date is used. Extra fractional digits truncate to milliseconds. A valid date outside the range is `#NUM!`. Invalid fields (`2024-02-30`, hour 24, second 60, an offset beyond ±18:00) and anything else are `#VALUE!` **(differs: no locale forms)** |
| `YEAR`, `MONTH`, `DAY` | Calendar fields; a DateTime uses the workspace zone |
| `HOUR`, `MINUTE`, `SECOND` | Of a Date, 0. `SECOND` truncates to whole seconds |
| `WEEKDAY(d;type=1)` | Types 1, 2, 3, 11 to 17, as the standard. Other types are `#NUM!` |
| `ISOWEEKNUM` | ISO 8601 |
| `DAYS(end;start)` | Calendar days between local dates. **End first**, following the spec's syntax and Number case |
| `EDATE(d;n)`, `EOMONTH(d;n)` | n truncates toward zero. `EDATE` clamps to the month's end. Both return a Date. A DateTime input uses its local date **(differs: no serial numbers)** |
| `DB.DATEONLY(x)` | Date stays; DateTime becomes its local Date |
| `TODAY()` | The local Date of the clock reading |
| `DB.DATETIME(y;m;d;h=0;mi=0;s=0)` | Fields truncate, then overflow or borrow like days. A nonexistent local time moves to the next valid instant; a repeated one uses the earlier |
| Empty in a date argument, or in any `DATE` or `DB.DATETIME` field | Date-tagged Empty |
| Empty in a count, offset or type argument | 0 |
| Text, Logical, Number or List where a date is needed | `#VALUE!` |

Across all arguments, the order is: Errors, then Empty, then type errors, then whole-number range. `DATEVALUE` converts a non-Empty argument to Text by section 5 first. `DATEVALUE` and `VALUE` given Empty are `#VALUE!`. `DB.DATETIME(2024;3;10;2;30;0)` in New York is 03:00:00, the transition instant.

## 7. Comparison, sort, group and filter

These are **four separate definitions**.

**Operators.**

- Rule order: Errors first, then the Empty rule, then everything else.
- **Empty** (and Text `""`, which compares as Empty) equals Empty, and nothing else. Any ordered comparison with Empty is FALSE.
- Same type compares normally. Numbers use `canon`, Text uses the section 3 key, and FALSE < TRUE.
- A Date and a DateTime are **never `=`**. Ordered comparison uses promoted instants, so at a tie `<` and `>` are FALSE and `<=` and `>=` are TRUE. So `a<=b AND b<=a` doesn't imply `a=b` across these two types.
- Lists: an Error item counts as an Error operand, the left List's first. Otherwise `=` compares items in order with `=`, and ordered comparison is `#VALUE!`.
- Other mixed types: `=` is FALSE, `<>` is TRUE, ordered is `#VALUE!`. Any Error operand yields that Error.

**Sort key.** Number < Text < Logical < Date/DateTime < List < Error, with **Empty last in both directions**. Within a type, the canonical key. Dates order by (instant, Date before DateTime, calendar day). Lists compare item by item, with a shorter prefix first. Errors in the order `#N/A`, `#DIV/0!`, `#VALUE!`, `#REF!`, `#NAME?`, `#NUM!`. In the sort key, group key and filter, Text `""` is Empty. Descending reverses everything except Empty placement and the final tie-break, which is ascending row id in UTF-16 code-unit order.

**Group key.** The sort key without the row id. A group's label is the spelling of the first row in sort order.

**Filter.** A row matches only when the operator gives TRUE. **An Error cell matches only `isNotEmpty`.** Only `isEmpty` selects blanks: `equals` and `notEquals` never match an Empty cell, with one exception: on multi-select, person and relation, `notEquals` matches a row with no items, because that row doesn't have the item.

`Filter.value` is decoded by the property's type from these exact JSON shapes: finite number; boolean; string; `YYYY-MM-DD` that is a valid calendar date; RFC 3339 instant with `Z` or an offset, in either letter case, with seconds 00 to 59, normalized to milliseconds. No coercion: `"5"` isn't a number. For a formula or rollup cell, a string is decoded for each row by that row's result type: as a Date or DateTime for a Date or DateTime result, which then compares as a date property does, and as Text for a Text or List result. Any other mismatch doesn't match. A List result matches `equals` and `contains` when any item `=` the value, and `notEquals` when none does. A shape that doesn't decode makes the filter match nothing, with a warning:

| Property type | Decoded value | `equals`, `notEquals` | Ordered operators | `contains` |
| --- | --- | --- | --- | --- |
| text, url | Text | `=`, `<>` | no match | Folded substring |
| number | Number | `=`, `<>` | `greaterThan`, `lessThan` | no match |
| checkbox | Logical | `=`, `<>` | no match | no match |
| select | Option id, compared by id. A stale id reads as Empty and doesn't match | `=`, `<>` | no match | no match |
| multi-select, person, relation | One item id | has the item, doesn't have it | no match | Same as `equals` |
| date | Date, or DateTime | A Date value compares with `DB.DATEONLY(cell)`; a DateTime uses `=` | `before`, `after`; a Date value compares with `DB.DATEONLY(cell)` | no match |
| formula, rollup | The decoded type of the result per row: Number, Text, Logical, Date or DateTime | As above for that type; a mismatch doesn't match | As above | As above |

`isEmpty` means Empty or `""`; for a relation, it means no readable edges. Multi-value cells hold only current item ids; the caller drops stale ones. `contains` on text matches where `SEARCH` would find the value. `isNotEmpty` is anything else, including Errors. Relations filter on edges, not titles. An empty `contains` value matches nothing.

## 8. Aggregates and rollups

An argument is **reference-like** if, after removing `paren` and unary `+`, it is a `ref` node. List items count as reference-like. Everything else is **computed**. This is a syntactic rule.

Aggregates scan for an Error operand first and return the leftmost, except `COUNT`, `COUNTA` and `COUNTBLANK`, which never propagate.

| Value | `SUM` `AVERAGE` `PRODUCT` `MEDIAN`, reference-like | Same, computed | `MIN` `MAX` | `COUNT` | `COUNTA` | `COUNTBLANK` |
| --- | --- | --- | --- | --- | --- | --- |
| Number | used | used | used | counts | counts | no |
| Empty or `""` | skipped | skipped | skipped | no | no | counts |
| Text | skipped | `#VALUE!` | skipped if reference-like, else `#VALUE!` | no | counts | no |
| Logical | skipped | 0 or 1 | skipped if reference-like, else 0 or 1 | no | counts | no |
| Date, DateTime | skipped | `#VALUE!` | used, in sort-key order | no | counts | no |
| Error | propagates | propagates | propagates | no | counts | no |
| List | flattened | flattened | flattened | per item | per item | no; an empty List is Empty |

- `COUNTA` treats `""` as blank **(differs)**, so it matches comparison.
- `COUNTBLANK` takes one argument, as the standard does.
- Mixing Numbers and dates in `MIN` or `MAX` is `#VALUE!`. Dates use the section 7 **sort key** order and return the original value. On a tie under `canon` or the sort key, `MIN` and `MAX` return the first value in argument order.
- `MIN` and `MAX` with nothing to use return a date-tagged Empty if any operand was tagged, otherwise Empty.
- With nothing to use: `SUM` 0, `PRODUCT` 1, `AVERAGE` and `MEDIAN` `#DIV/0!`, `MIN` and `MAX` Empty **(differs: the standard's `MIN` is 0)**.
- `AVERAGE` is the fold divided by the count. `MEDIAN` of an even count is `a/2 + b/2`.

**Rollups.** Related rows are taken in the relation's stored order, and List targets are flattened. `count` is the number of readable related rows. `sum`, `average`, `min` and `max` apply the reference-like column above to the target values. `showAll` returns a List of non-empty values, and an Error propagates. A `min`, `max` or `showAll` rollup is **date-targeted** when its target is a date property, or a formula or rollup that is **date-typed**. The date-typed forms are: a date property; `DATE`, `DATEVALUE`, `DB.DATEONLY`, `DB.DATETIME`, `TODAY`, `NOW`, `EDATE`, `EOMONTH`; date ± Number; `MIN`/`MAX` of date-typed arguments; a date-targeted rollup; and `IF`, `CHOOSE`, `IFERROR`, `IFNA` when every branch is. Everything else is not, including `IF(c;[d])` with its implicit FALSE. It returns a date-tagged Empty when it has nothing to use.

**`DB.HAS(list; x)`** is TRUE if any item `=` x. A scalar first argument is a one-item List, Empty or `""` is FALSE, and a List x is `#VALUE!`. Errors come first: an Error in either argument, including a List item of either, propagates.

## 9. Evaluation

- `IF`, `CHOOSE`, `IFERROR` and `IFNA` are lazy. `AND`, `OR` and `XOR` evaluate all arguments.
- `IF(c)` returns c converted to Logical. `IF(c;t)` with a false condition is FALSE. **An empty argument is Empty everywhere and never takes a default**, so `CEILING(2.5;)` is 0 and `LEFT("abc";)` is `""` **(differs: the standard treats `IF`'s as 0 and `CEILING`'s as omitted)**.
- `AND`, `OR` and `XOR` convert each argument by section 5.
- A List holding an Error is not itself an Error: `IFERROR`, `IFNA` and the `IS*` functions treat it as a List.
- `CHOOSE` with a whole index below 1 or past the list is `#VALUE!`.
- `ISBLANK` is TRUE for Empty only. `ISTEXT` is TRUE for any Text, including `""`. `ISNONTEXT` is its opposite. `ISNUMBER` is TRUE for Number only and `ISLOGICAL` for Logical only, so Date and DateTime are neither **(differs)**. `ISERR` is TRUE for any Error except `#N/A`. No `IS*` function propagates an Error: on an Error, `ISBLANK`, `ISTEXT`, `ISNUMBER` and `ISLOGICAL` are FALSE, and `ISNONTEXT` is TRUE.
- **A cycle is the single static rule.** Graph nodes are live formula and rollup properties. Relations aren't nodes. A formula reference to a relation adds an edge to the target database's title property, if that is a formula or rollup. A rollup adds an edge to its target property, except `count`, which adds none, and its relation adds no title edge. A non-`count` rollup whose target is a relation also adds an edge to that relation's target-database title property. Cycles are found iteratively before evaluation. Each cycle member is `#REF!` with reason `cycle`, the same for every principal, and `IFERROR` **inside** the cycle can't catch it. A property outside the cycle reads that as an ordinary Error, which its `IFERROR` can catch. A self-relation alone isn't a cycle; a rollup whose target depends on the rollup itself is.
- **Dependency depth** is computed on the condensed graph, where each cycle is one node of depth 1. A node with no formula or rollup dependency is depth 1, and each dependency adds 1. A node deeper than 64 is `#REF!` with reason `depth`, and so is every node depending on it, since each is deeper still.
- **Fuel exhaustion** aborts the whole cell with `#NUM!` and reason `fuel`, and no function inside that cell can observe it. A dependent reads an ordinary Error.
- **State precedence** for a cell: `notAvailable`, `updateRequired`, cycle, depth, disabled, `calculating`, then evaluation. A dependency read that is **evaluated** and is in a non-value state makes the reading cell take that state. An untaken lazy branch doesn't read. A cell reading several such dependencies takes the highest-precedence state, whatever the read order. A formula's **own** version above the client gives `updateRequired`. A dependency's version reaches a cell only by an evaluated read. The static effective version drives the view gate in section 10.
- Evaluation has no I/O. `INDIRECT`, `OFFSET`, `INFO`, `HYPERLINK`, `FORMULA`, `CELL` and `DDE` are excluded.

## 9a. Evaluator interface

```ts
evaluate(input: {
  schema: SchemaSnapshot;                 // properties and views, including each database's title property
  definitions: ReadonlyMap<PropertyId, FormulaDefinition>;  // an absent entry yields `calculating`, never Empty
  rows: RowSource;
  readSet: { hash: string };
  principal: "member" | "databaseGuest" | "rowOnlyGuest";
  clock: { nowUtcMs: number };            // one reading per pass
  zone: ZoneData;
  maxLanguageVersion: number;
  budgets?: { passFuel?: number };        // passFuel defaults to FUEL_V1.passFuel; cellFuel is fixed (below)
  previous?: EvaluationState;             // the prior pass's state; ignored unless its key matches this input's
  dirty?: readonly { rowId: string; propertyId: PropertyId }[];  // stored values changed since `previous`
  graphStatus?: ReadonlyMap<PropertyId, GraphStatus>;  // M3c: server-computed, for database guests
}): { cells: ReadonlyMap<CellKey, Cell>; state: EvaluationState };
// `cells` is always complete: every formula and rollup property x each row of its own database.

// Opaque to callers. `key` covers the read-set hash, principal, maxLanguageVersion, zone name and tzdata version,
// cellFuel, the resolved passFuel and the schema snapshot; a mismatch means a full pass. `signatures` holds, per property, its definition
// rev, static state, parse result and (for a rollup) whether it is date-targeted.
type EvaluationState = { key: string; cells: ReadonlyMap<CellKey, Cell>; signatures: ReadonlyMap<PropertyId, string>; nowUtcMs: number };

type CellKey = `${string}\u0000${PropertyId}`;  // rowId, NUL, propertyId
type RowSource = {
  rowIds(databaseId: string): readonly string[];                // readable rows
  getValue(rowId: string, propertyId: PropertyId): StoredValue;
  getEdges(rowId: string, relationId: PropertyId): readonly string[];  // readable targets, in stored order
};
type StoredValue =
  | null                    // unset, for every type
  | string                  // text, url; select option id; date as YYYY-MM-DD or a UTC instant
  | number                  // number
  | boolean                 // checkbox
  | readonly string[];      // multi-select option ids; person display names, already resolved by the caller

type GraphStatus = { state: "ok" | "cycle" | "depth" | "deleted"; effectiveVersion: number; dateTarget: boolean };

type Cell =
  | { kind: "value"; value: Value; fuel: number }
  | { kind: "error"; error: ErrorCode; reason?: ReasonCode; fuel: number }
  | { kind: "notAvailable" } | { kind: "updateRequired" } | { kind: "calculating" };

// Each transition applies from atUtcMs inclusive. Explicit transitions run through year 9999, with no recurring rule.
// Offsets are whole seconds within ±18 hours; at most 32,768 transitions, strictly increasing and at least an hour
// apart, so resolving a local time scans at most 38 intervals. createZoneContext throws RangeError otherwise, for
// every principal.
type ZoneData = { name: string; tzdataVersion: string; initialOffsetSec: number; transitions: { atUtcMs: number; offsetSec: number }[] };
```

- The evaluator runs on the latest complete sync checkpoint plus the local upload queue, never on a partly applied checkpoint.
- A `databaseGuest` needs `graphStatus`, computed by the server with `formulaGraphStatus` (M3 PR 6c, [decision 0053](../decisions/0053-formula-graph-status.md)). A guest's rollup whose relation leads to a database outside their schema reads no rows. A property whose dependencies reach such a database takes a cycle, depth, deleted piece, newer version or date-typed target from the status, and is `calculating` until it arrives. Every other property is decided from the guest's own schema. Stored source that fails to parse, which validation should prevent, is `#NAME?`.
- A relation's text comes from the target database's designated title property in `schema`. Every target's title is read, even after an Error, so a state on any target is noted whatever the edge order; the first Error in edge order is the result. A title that is itself a relation isn't followed and reads as Empty, so title reads never recurse.
- Stored source names only its own database's properties. A reference to another database's property reads as `#REF!` with reason `deleted` and adds no graph edge.
- A cell that reads a dependency in a non-value state and later runs out of fuel takes that state, since states outrank evaluation. Only reads evaluated before the abort count, so `[#X]&REPT(…)` and `REPT(…)&[#X]` can differ, as with any untaken branch.
- A reader of an Error gets its code and reason unchanged, `cycle` and `fuel` included. It is an ordinary, catchable Error for the reader.
- For a `rowOnlyGuest` it returns `notAvailable` for every formula and rollup cell without evaluating. The gate is here and in the server's sync scope, not in the UI.
- Evaluation order is Kahn's algorithm on the condensed graph, taking the smallest UTF-16 property id first, then row ids in the same order.
- **Dirty closure.** A cell is recomputed when it has no prior cell or its prior cell is `calculating`; when its property's signature changed (definition `rev`, static state, parse result, or a rollup's date-targeting, which can change through its target's definition); when it is volatile and the clock changed; or when it reads something that changed this pass. For a formula, that is any directly referenced property on its row that is a dirty stored value or a recomputed cell, or a relation whose edges are dirty or whose target rows' titles are. For a rollup, it is its relation's edges, or the target value on any related row, by the same rule. A static cell whose property's signature changed counts as changed for its readers, so a dependency becoming disabled, cyclic, too deep, absent or newer reaches them. Everything else copies `previous`. The caller lists every changed stored value, relation edges included, in `dirty`. A change to which rows are readable changes the read-set hash, so it gets a full pass. An incremental pass must equal a full pass whenever neither reaches `passFuel`. A cell left `calculating` by the budget is recomputed by the next pass, so a small budget spreads work over passes; reused cells don't count toward a pass's total.
- **The dirty check is outside cell fuel and bounded per pass.** Each relation edge it visits draws one `edgeCheck` from a check budget of the language's default `passFuel` divided by that cost. The budget doesn't shrink with a caller's smaller `passFuel`, which only spreads evaluation over passes. A formula reading the same property twice checks it once. A cell with no prior cell, or a `calculating` one, is dirty without a check, so a cell left waiting is always recomputed by the next pass. A cell whose check visits no edges (a formula reading no relation) is checked even after the budget is spent. Once the budget is spent, every later cell whose check would visit edges is `calculating`. **Limit, until the warm-pass redesign:** in a table whose clean cells need more than the whole check budget on every pass (about 2 s of checks, ten times the warm target), values of the later cells can flip between a value and `calculating` on alternate passes even when nothing changed. The warm-pass redesign, which makes a check's cost follow the edit rather than the table, removes this. Tests check this over seeded random edits, including relation titles that are formulas and rollups of relations.
- Static states (`updateRequired`, cycle, depth, disabled, and `calculating` for an absent definition) are recomputed every pass. They cost nothing and never read rows.
- `cellFuel` is 216,609 and `passFuel` 4,332,184: 100 ms and 2 s of the slowest work per unit on Chromium with 4× CPU throttling, so every cell finishes within 150 ms there and a pass at its budget takes about 2 s ([decision 0011](../decisions/0011-fuel-calibration.md)). The public `evaluate` takes no `cellFuel`: it always uses `FUEL_V1.cellFuel`, because a different value changes results and results must match between clients. `passFuel` is optional; if given it must be a positive safe integer, and `budgets` must be a plain object (not `null` or an array), or `evaluate` throws `RangeError`.
- Static cells are written first, whatever the budgets, because their states outrank `calculating`. Before starting any other dirty cell, if the pass total has reached `passFuel`, that cell is `calculating`. A cell aborts when its own total exceeds `cellFuel`. A completed cell is never discarded. Fuel is charged before each operation. An aborted cell reports its total including the charge that crossed the limit, but at most `cellFuel` of it counts toward the pass, since the crossing charge's work never ran. So a pass does at most `passFuel` plus one `cellFuel` of charged work.
- Per-pass setup is outside fuel: parsing, the reuse key, mapping every select property's option names, normalizing string literals once, sorting row ids once per database, copying reused cells and writing static cells. It grows linearly with schema size and cell count, and the section 11 time targets measure it. The per-operation cost table, `fuel-costs.v1.json`, is committed with the first evaluator pull request, before any formula can be saved. Both are part of language version 1.

## 10. Language versions

- Evaluators support every version permanently. A stored formula keeps the meaning of its stamped version, so a language release never rewrites stored stamps.
- The server computes the stamp: the lowest version where every function and operator used exists and has the same semantics as the current version, from a per-feature table. It rejects a mismatch. Empty source is version 1.
- The per-feature table covers functions, operators and semantic changes.
- **Every property** has an effective version, computed over the condensed graph: the highest of its own and its dependencies', including rollup targets and relation titles.
- A client below the effective version shows "update required". On that client, **any view that filters, sorts or groups by a property whose effective version is above the client's shows "update required" as a whole**, so it can never show a different set of rows.
- On an old client such a formula is read-only, and may only be replaced entirely, with a warning.

## 11. Cost

- **Fuel is per (row, property)**, charging only that cell's own work, from a cost table versioned with the language. A CI test asserts equal fuel across engines, not only equal values.
- **Rule.** Inside a cell, no work grows faster than the fuel charged for it, and each charge comes before the work it pays for. The meter counts units by kind; a CI work-counter test runs an adversarial generator for every kind, function and operator and checks each cell's work stays within a fixed multiple of its charged units.
- **Charges** (unit costs from `fuel-costs.v1.json`):
  - Each evaluated cell: `cell`, once, inside its reported fuel. Reused and static cells don't pay it.
  - **Sizes are measured without walking text:** text counts its UTF-16 length, an upper bound on code points, so a charge always comes before any work that grows with the text. Long Lists are paid in chunks of 1,024 items as they are visited. The meter's per-kind units count only paid charges: a charge that crosses `cellFuel` is in the reported total, but its work never ran.
  - Every tree node: `node`. A property reference: `propertyRead`. String literals are normalized once per pass, not per evaluation.
  - **Arguments pay for their size.** Every eager operator and function pays `listItem` per List item and text fuel on its arguments' text, before the call, on top of its own charge. Where a value is converted to text (`&`, the text functions, `DATEVALUE`, relation titles), a non-text value counts its longest formatted length: 24 for a Number, 5 for a Logical, 10 for a Date, 29 for a DateTime. A List counts each item plus 2 for the separator. Lazy functions (`IF`, `CHOOSE`, `IFERROR`, `IFNA`) pass values through without walking them and pay nothing extra. `SEARCH` charges its own work: its text arguments by UTF-16 unit and anything else by the most text it can become, before converting it, then each candidate slice.
  - Unary minus, percent and each arithmetic operator: `arithmetic`. A `+` or `-` with an operand that isn't a safe integer (non-integer, or beyond 2^53) also costs `nonIntegerAdd`, for the exact decimal path.
  - `SUM` and `AVERAGE`: `nonIntegerAdd` for each addition where the running total or the item isn't a safe integer, decided from the inputs before the addition. `MEDIAN`: once, for its one addition of the halves of the two middle values, when either half isn't a safe integer. `MEDIAN` also pays `sortStep` × n × ⌈(bit length of n) / 4⌉ for its sort, before sorting: a comparison is a fraction of a list item's walk.
  - Comparison: `comparison`, on top of the argument charges.
  - **Dates:** each Date promoted to an instant, each DateTime formatted as text, and each local time resolved pays `zoneLookup`. The charge goes through the cell's date context, so every site pays wherever it is. Date functions also pay `dateField`.
  - `^` and `POWER` with a whole exponent: `wholePowerDigit` per binary digit of the exponent. Otherwise, and for `EXP`, `LN`, `LOG` and `LOG10`: `transcendental`.
  - `MOD`, `CEILING` and `FLOOR`: `arithmetic`, plus `exponentStep` per 16 digits of gap between the arguments' decimal exponents. Other math functions: `arithmetic`.
  - `REPT` and `SUBSTITUTE` also pay text fuel on their output size, checked against the cap, before building it.
  - **Reads**, before any work that grows with the value: text, URL, date and select pay text fuel on the raw string's size; multi-select pays `listItem` per stored id and text fuel on the ids (option names are mapped once per pass); person pays `listItem` per name plus text fuel on the names.
  - **Relations and rollups charge as they go.** A relation read pays `relationEdge` per target, then each title's size (as converted text) before formatting it. A rollup pays `rollupRow` per related row before reading it, then `listItem` per item of a List it brings. `count` pays `rollupRow` per row and reads none.
  - Text fuel is one `textPer16CodePoints` per started block of 16 UTF-16 units (so a character above the BMP counts twice), and at least one.
  - **Complex text pays where it is normalized.** Text passes the NFC quick check (UAX #15) when it has no lone surrogate, no code point whose quick-check value is No, no fall in combining class, and no Maybe that could combine with what precedes it; the flags come from the pinned Unicode tables. A Maybe with no decomposition of its own is decided from the code point just before it, and passes when the two don't compose: with combining class 0, after any code point or at the start of the text; with a nonzero class, only after a starter that has no decomposition (not a Hangul syllable). Any other Maybe fails. Text that passes is already NFC and is left as it is: plain Latin, precomposed Hangul, Cyrillic, Greek, CJK, emoji, and Tamil, Bengali, Malayalam, Kannada, Telugu, Oriya, Sinhala and Hindi vowel signs and nukta after an ordinary consonant all pass. Text that fails pays `complexTextPer16` per started block of 16 of the larger of its UTF-16 units and the code points its full canonical decomposition has, before NFC's slow path runs, at each normalization point:
    - a stored text, URL or person name, when read;
    - each text argument a text function converts;
    - the text a text function or `&` produces, and a List joined into text;
    - a fold key, which normalizes, folds and normalizes again: each of its two normalizations pays.

    Literals and select option names are normalized at setup, and views normalize too, but neither is charged: they are outside cells.
- **The version 1 table** ([decision 0011](../decisions/0011-fuel-calibration.md)), in units of one list item, about 0.46 µs throttled: `node`, `propertyRead`, `arithmetic`, `comparison`, `wholePowerDigit`, `listItem`, `sortStep`, `relationEdge`, `rollupRow`, `searchStep`, `searchCodePoint` and `edgeCheck` 1; `textPer16CodePoints`, `dateField` and `zoneLookup` 2; `exponentStep` and `cell` 3; `nonIntegerAdd` 4; `complexTextPer16` 5; `transcendental` 8. Each was measured with pairs of formulas differing only in that kind, at its slowest known input, in Chromium and WebKit; a kind's cost is its highest ratio to a list item, rounded up. The table is frozen: changing a cost, adding a kind, or changing where costs are charged needs a new language version.
- The CI engine spec runs the corpus and a fixed workload of every function family, rollup kind, cycle, fuel abort, pass-budget cutoff and incremental pass on V8, JavaScriptCore and SpiderMonkey. Every engine must reach the hash pinned in `fixtures/evaluator-workload.json`, which covers every cell's value and fuel. Node checks the same hash in the unit tests.
- One evaluation per (row, property) per pass.
- A pass has a total fuel budget. Reaching it stops the pass, leaving remaining cells `calculating`. It never changes a computed value. A view that filters, sorts or groups on an uncomputed cell shows "calculating" as a whole, never a partial row set.
- Lists are capped at 10,000 items. Exceeding it is `#VALUE!` with reason `list-limit`, never truncated, for any relation, `showAll` or flattened value. `REPT` and `SUBSTITUTE` check result size before allocating.
- **Targets.** For members, a warm pass over 10,000 rows filters and sorts in under 200 ms locally, on the throttled phone profile. A warm pass reuses the cache and recomputes only the dirty set. The cold pass starts with a 2-second target on the same profile, to be revisited with M3 measurements.
- **Caches** are in memory or local-only tables, keyed by read-set hash, language version, zone name and tzdata version, and a one-minute clock bucket. Volatility is transitive. Callers floor the clock to the bucket before each pass, so all volatile cells see one value. Invalidation uses the dirty set, including a change to a dependency's `FormulaDefinition.rev`. Clocks differ between clients, so `NOW`-based filters can differ by client.

## 12. Read sets and permissions

Every evaluation takes one **read set**: the rows, properties and relation edges the principal may read. Its hash is SHA-256 of the canonical JSON array `[principalId, role, sortedDatabaseIds, grantEpoch]`. It identifies a set of permissions, isn't a secret and doesn't cover row contents.

| Data | Workspace member | Database guest | Row-only guest |
| --- | --- | --- | --- |
| Schema, property names, options | yes | yes | only properties of shared views |
| Row values | all | database's rows | invited rows only |
| Relation targets | readable only | readable only | readable only |
| `FormulaDefinition` source | yes | yes | **never** |
| Formula and rollup results | evaluated locally | evaluated locally | **not available (decision 3)** |
| View definitions | yes | yes | shared views only |

"Row-only guest" means someone invited to individual rows, not the database. The final role names follow M2's permission model. "All" for members assumes no page-level privacy within a database.

For a row-only guest:

- A view's properties are its columns plus every filter, sort and group property. Its filter values are visible by design, and creating a view share warns about this.
- A view that filters, sorts or groups by a formula or rollup shows "not available" as a whole.
- A formula or rollup appears with its name and type only: no result type, and no `relationPropertyId` or `targetPropertyId`.
- A relation chip whose target title is a formula shows "not available". Only display names referenced by readable cells sync, so there is no member directory.

Database guests don't hold the full schema graph, so the server computes `formula_graph_status` (the section 9a `GraphStatus`) and syncs it to them. An unreadable rollup target omits its values, and isn't treated as deleted.

**Leak surface.** Every surface takes the read set and has a test that diffs a full-access principal against a restricted one on the same data:

| Surface | Requirement |
| --- | --- |
| Results, errors | Over the read set only. Reasons are fixed codes. Unreadable targets are omitted and raise nothing |
| Sort, group, counts | Over readable rows. Never "of N total" |
| Relation chips, join table | Edges sync only when both ends are readable |
| Search | Filter before ranking, with no total hit count. Formula and rollup results are never indexed |
| Export, MCP, AI context | Evaluator called with the requester's principal, so a row-only guest gets `notAvailable`. Source only for those who may read definitions |
| `property_conflicts` | Author only, while they may still read definitions. Revocation purges it |

The full-graph rule discloses that a cycle, excessive depth or a deleted dependency exists, shown only as a generic message with no names. This is accepted, because it is the only way all principals get the same result.

**Revocation** bumps the grant epoch, which changes the read-set hash. Clients delete every cache for the old hash.

## 13. Write contract

Writes, conflicts, ids and remapping are specified in [formula-write-contract.md](formula-write-contract.md). The evaluator depends on none of it.

## 14. Delivery

1. **M3a:** the evaluator for members, fully local, with the section 9a interface, the `updateRequired` cell state and the row-only guest gate. It uses fixture zones and needs no server. **It merges behind a ship gate** until decision 4's Unicode record exists.
2. **M2/M3b:** the [write contract](formula-write-contract.md) and guest sync scopes, after its spike.
3. **M3c:** database guests, with server-computed `formula_graph_status`.
4. **M3d:** the "update required" view gate. No formula can exceed version 1 until a second version exists.
5. **Later:** server-computed results for row-only guests, after measuring per-guest cost and revocation on PowerSync, with a fair-use limit.

**Schema additions these stages need:** row and value types and a designated title property (M3a interfaces); workspace zone, tombstones, `property_conflicts`, the ledger and `formula_graph_status` (M2).

The first evaluator pull request also adds expected values to the 60-formula corpus.

## 15. Editor guidance

- Warn when an ordered comparison on a blankable property controls an `IF` with an else branch, and offer `ISBLANK`. `[x]+0` is the explicit "treat blank as zero" form.
- Hint that `[Due]<NOW()` is TRUE from the first instant of the due day, pointing to `TODAY()`.
- Warn on statically mixed-type comparisons such as `[Done]=1`, and on a List compared with a scalar.

## 16. Review

**Draft 1**, two rounds carried from the grammar design, then four independent reviews, each blind to the others:

- **Numbers and text (4 blockers):** integer and negative powers, the rounding family, undefined text functions. Measured floating-point cost: 4.4% of two-decimal subtractions and up to 8.6% of balanced ledgers were inexact.
- **Dates, comparison, aggregates (4 blockers):** undefined date functions, filters and groups sharing the sort key, the date-tagged blank, mixed `<=`.
- **Sync and permissions (4 blockers):** undefined guests, the revision check against PowerSync's queue, per-client view differences, no model for guest result streams.
- **Function check against the spec:** 76 of 77 arities matched. `COUNTBLANK` is corrected to one argument. Behavior differences are now either aligned or marked **(differs)**.

**Closure check of draft 2, three models.** Each built or traced the design from its text. Fixed in this draft: no evaluator interface, undefined read-set hash and fuel values, a write protocol that contradicted the real PowerSync connector, ledgers still drifting on repeated same-sign values, `CEILING`/`FLOOR` modes (confirmed against the spec text), power overflow, directed rounding moving real fractions, the text cap missing `&`, undefined `""` and filter semantics, undefined `DB.HAS`, and a rule that wrongly banned ordinary subtask rollups.

**Verification of draft 3, two models.** One modeled the numbers against an exact-rational oracle. The other ran the contract against real PowerSync, the real connector and Postgres. Fixed in draft 4: small additions absorbed by a large running total, `snap` moving real fractions, a false cycle on ordinary title formulas, undefined depth, incomplete zone data and incremental evaluation, undefined propagation of non-value states, and undefined filter value shapes. Their findings on the write protocol moved with it to its own document.

**Final check of draft 4, one model,** with a throwaway evaluator on the repo's real parser. All 60 corpus formulas evaluated to one determined result, and all 80 functions had defined behavior. It found 2 blockers (undefined row and value shapes; raw versus bucketed clock) and 11 smaller gaps, all fixed in this draft.

**Approved by the product owner on 2026-11-23.** The draft 5 wording did not have another independent review. The code review of the evaluator is the next check, and it must compare the code against this text.
