# 0009: Formula identity and storage

- Status: accepted
- Date: 2026-11-23
- Evidence: [docs/design/formula-grammar.md](../design/formula-grammar.md), five rounds of independent review recorded there

## Context

A stored formula has to keep its meaning when columns are renamed, deleted, restored or copied, when clients edit offline, and when a viewer is only allowed to see some rows. Stored formulas are expensive to migrate, so these choices come before any formula is saved.

## Options

| Option | License | For | Against |
| --- | --- | --- | --- |
| Store source with column names | n/a | Readable | A rename changes or breaks every formula |
| Store a syntax tree | n/a | No reparsing | Couples stored data to the parser's shape; loses the user's layout |
| **Store source with column ids** | n/a | Survives renames, keeps layout, the format stays ours | Needs conversion between display and stored forms |
| Keep source on the property row | n/a | One record | Every viewer of the schema receives formula source, which can contain literals |
| **Separate `FormulaDefinition` record** | n/a | Can be sync-scoped to members; has its own revision | The pairing must be enforced by Postgres and the write endpoint |

## Decision

- Formulas are stored as source text with `[#id]` references and `;` separators. Only valid formulas are stored; drafts are editor state.
- Property ids match `p_` plus 22 to 61 id characters, are generated with at least 128 random bits, and are never reused.
- Properties are soft-deleted. After retention, a permanent tombstone keeps the id, so a stored reference never changes meaning.
- A formula's source, language version and revision live in one `FormulaDefinition` record, separate from the property.
- Strict name rules apply on writes only. Reads check well-formedness and length, because the Unicode tables behind the strict rule vary by engine.
- No runtime dependency: the parser is hand-written.

## Consequences

The server must enforce one definition per formula property, in M2. Import, duplicate and template flows must always remap ids. Evaluator semantics are a separate design that must be approved before M3.

Revisit if syntax trees become necessary for performance; they can be cached without changing what is stored.
