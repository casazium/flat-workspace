# 0053: Formulas for database guests, with the server's graph status

- Status: accepted
- Date: 2026-12-10
- Evidence: M3 PR 6c.
  - `packages/formula/src/eval/evaluate.ts`: `formulaGraphStatus`, and `evaluate` for `principal: "databaseGuest"`. Tested in `eval/guests.test.ts`, whose diff tests compare a guest with a member on the same data.
  - `packages/db/migrations/0017_formula_graph_status.sql` and `apps/server/src/graph-status.ts`, refreshed by `upload/apply.ts` and once at start by `bin.ts`. Tested in `graph-status.test.ts`.
  - `powersync/sync-config.yaml` (`guest_databases`), tested against the real service in `powersync-databases.test.ts`.
  - `apps/web/src/rows/databases.ts` and `database/computed.ts`. Tested in `rows/databases.test.ts`, `database/computed.test.ts`, and end to end in `e2e/database-guests.spec.ts`.

## Context

A database guest holds only the databases shared with them ([decision 0052](0052-database-guests.md)), and links only between two of them. A rollup over a relation to a database they can't read has no rows to read, and no schema for its target. [Formula semantics](../design/formula-semantics.md), section 12, asks that:
- the guest's results are over their read set only;
- unreadable targets are omitted and raise nothing, rather than reading as deleted;
- the facts a member's device decides from the whole schema come from the server: a cycle, too much depth or a deleted piece through an unreadable database, and a date-typed target there.

Until now the evaluator refused database guests, and the web app evaluated a guest's database as a member's. A rollup over an unshared database read as `#REF!` "deleted".

## Decision

1. **`formulaGraphStatus(schema, definitions)`** in `packages/formula` gives each formula and rollup property its section 9a `GraphStatus`:
   - `state`: cycle, depth, deleted or ok;
   - `effectiveVersion`: its definition's language version;
   - `dateTarget`: for a rollup, whether its target is date-typed.

   It runs the evaluator's own static analysis on no rows, so it can't disagree with what a member's device decides.
2. **`evaluate` takes database guests.**
   - A guest's rollup whose relation leads outside their schema is *outside*: it reads no rows, even if a stray link arrives, and takes its date-typing from the status. It is `#REF!` "deleted" only if the server says so.
   - A property is *open* when it is outside, or reads, directly or through others, a property that is, or a relation to a database outside the schema.
   - For an open property, the server's status adds a cycle, depth or newer version the guest's schema can't show. If its status hasn't arrived, the property is "calculating".
   - A closed property's dependencies are all on the device, so the guest's own analysis decides it, whatever the status says.
   - Members ignore the status.
   - `evaluate` without a status throws for a database guest.
3. **The server keeps the status in `app.formula_graph_status`**, one row per formula or rollup property in a workspace-section database.
   - It is computed from the workspace section's whole schema, as a member's device reads it: trashed databases included, Private ones left out.
   - It is recomputed in the transaction of each upload that applies a change to a property, a formula's definition or a database page, under the workspace's upload lock. Only rows whose status changed are rewritten.
   - At start, the server computes it for workspaces with formulas but no stored status.
4. **Only guests sync it**, through `guest_databases`, by database id. Members hold every database they can read, so they compute it themselves.
5. **The web app evaluates a database as a guest's when the device holds it through a guest row.** The rows layer reads the status of the database and the databases it reaches, and leaves out a status row it can't read, so that property waits.

## Leak surface (section 12)

| Surface | Where it's tested |
| --- | --- |
| Results, errors | `guests.test.ts`: a guest's cells equal, fuel included, a member's on the same data with the unreadable database's rows and links removed, while a member with them sees more. `computed.test.ts` does the same through the web app's wiring. End to end, a guest sees a rollup of an unshared database as 0 while the owner sees 2, and 2 once it is shared. |
| Sort, group, counts | Over the rows on the device, which are the readable ones; no view shows "of N total". |
| Relation chips, join table | Links reach a guest only between two databases they can read (decision 0052), tested against PowerSync. The e2e test checks that no linked title shows. |
| Search | No search yet. When it comes, it must filter before ranking, give no total hit count, and never index results. |
| Export, MCP, AI context | Not built yet. They must call the evaluator with the requester's principal and read sources only for those who may. |
| `property_conflicts` | Author only, while they can read the database (decision 0052). |

The status discloses, with fixed codes and no names, that a cycle, too much depth or a deleted piece exists beyond the guest's databases, and whether a target there is a date. Section 12 accepts this as the price of the same result for every principal.

## Consequences

- An upload that changes a property, a definition or a database page runs four more queries per workspace: it reads the section's databases, properties and definitions, and writes the statuses that changed. Static analysis is linear in properties, not rows. M3's acceptance timings (step 7) measure it at scale.
- Until a new formula's status arrives, a guest sees it "calculating" only where it reads an unreadable database.
- Row-only guests, who get "not available" for every result, still come after the beta.

## Alternatives considered

- **Treat an unreadable target as deleted.** This is what the app did before. It tells a guest a working rollup is broken, and the semantics forbid it.
- **Send guests the schema of databases they can't read.** That leaks property names and formula sources, which section 12 withholds.
- **Compute the status on every read, in a database function.** Postgres would need the formula parser. Uploads are the only way schemas change, so computing then keeps reads free.
