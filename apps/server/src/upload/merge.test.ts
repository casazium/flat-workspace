import { testDatabase } from "@workspace/db/testing";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, type Result } from "./apply.ts";
import { parseUpload } from "./parse.ts";

/**
 * The per-property merge of `row_values` (decision 0046; M3 PR 2), checked against a model: any sequence of cell edits
 * from two devices, each sending the whole `cells` object as it last saw it (stale values included) and listing
 * the cells it changed, leaves each row as applying only the listed cells, in order, would. Refused edits change
 * nothing, and a later edit to a cell an earlier one in the same upload failed to write is skipped.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const WS = "w_merge";
const DB = "db_merge";
const P = ["p_text__________________", "p_number________________", "p_check_________________", "p_select________________"] as const;
const PROPS = [
  { id: P[0], name: "Text", version: 0, deletedAt: null, type: "text" },
  { id: P[1], name: "Number", version: 0, deletedAt: null, type: "number", format: "plain" },
  { id: P[2], name: "Done", version: 0, deletedAt: null, type: "checkbox" },
  { id: P[3], name: "State", version: 0, deletedAt: null, type: "select", options: [{ id: "o_1", name: "One" }] },
];
/** For each property: values it takes, and one it refuses. */
const GOOD: fc.Arbitrary<unknown>[] = [fc.string({ maxLength: 8 }), fc.integer({ min: -9, max: 9 }), fc.boolean(), fc.constant("o_1")];
const BAD: unknown[] = [7, "7", "yes", "o_2"];
const NOW = Date.UTC(2026, 11, 10, 12);
let opCount = 0;
let rowCount = 0;

const meta = (extra: Record<string, unknown> = {}) => JSON.stringify({ opId: `m_${++opCount}`, createdAt: NOW - 1000, ...extra });
async function send(installId: string, ops: unknown[]): Promise<Result[]> {
  return (await applyUpload(pool, "u_merge", parseUpload({ installId, ops }), { now: NOW })).results;
}

const ready = (async () => {
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [WS]);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_merge', 'M', 'm@example.test', true)`);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, 'u_merge', 'owner')", [WS]);
  const made = await send("i_setup", [
    { op: "PUT", table: "page", id: DB, data: { workspace_id: WS, sort_key: "a", title: "", kind: "database" }, metadata: meta() },
    ...PROPS.map((p) => ({ op: "PUT", table: "database_property", id: p.id, data: { database_id: DB, position: "a", property: JSON.stringify(p) }, metadata: meta() })),
  ]);
  expect(made.every((r) => r.status === "applied")).toBe(true);
})();

/** One device's edit: which row, which cells it lists with their new values (null clears), and stale values for the rest. */
type Edit = { device: number; row: number; cells: Array<{ prop: number; value: unknown; bad: boolean }>; stale: unknown[]; sameUpload: boolean };
const edit: fc.Arbitrary<Edit> = fc.record({
  device: fc.integer({ min: 0, max: 1 }),
  row: fc.integer({ min: 0, max: 1 }),
  cells: fc.uniqueArray(
    fc.integer({ min: 0, max: P.length - 1 }).chain((prop) =>
      fc.record({ prop: fc.constant(prop), value: fc.option(GOOD[prop]!, { nil: null, freq: 4 }), bad: fc.integer({ min: 0, max: 3 }).map((n) => n === 0) }),
    ),
    // Mostly one or two cells, so edits to different cells of a row, the case the merge exists for, are common.
    { minLength: 1, maxLength: 2, selector: (c) => c.prop },
  ),
  stale: fc.tuple(...GOOD),
  sameUpload: fc.boolean(),
});

/** What the rows hold after `edits`, by the rules alone. */
function model(edits: Edit[]): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [{}, {}];
  // Cells an earlier edit in the same upload failed to write, by device: the upload a device sends is its queue.
  let failed = new Set<string>();
  let device = -1;
  for (const e of edits) {
    if (!e.sameUpload || e.device !== device) failed = new Set();
    device = e.device;
    const keys = e.cells.map((c) => `${e.row}#${c.prop}`);
    if (keys.some((k) => failed.has(k)) || e.cells.some((c) => c.bad)) {
      for (const k of keys) failed.add(k);
      continue;
    }
    for (const c of e.cells) {
      if (c.value === null) delete rows[e.row]![P[c.prop]!];
      else rows[e.row]![P[c.prop]!] = c.value;
    }
  }
  return rows;
}

/** Sends the edits: consecutive edits of one device marked `sameUpload` go in one upload, as a queue would send them. */
async function replay(edits: Edit[], rowIds: string[]): Promise<void> {
  let batch: unknown[] = [];
  let device = -1;
  const flush = async () => {
    if (batch.length > 0) await send(`i_${device}`, batch);
    batch = [];
  };
  for (const e of edits) {
    if (!e.sameUpload || e.device !== device) await flush();
    device = e.device;
    const cells: Record<string, unknown> = Object.fromEntries(P.map((p, i) => [p, e.stale[i]]));
    for (const c of e.cells) cells[P[c.prop]!] = c.bad ? BAD[c.prop] : c.value;
    batch.push({ op: "PATCH", table: "row_values", id: rowIds[e.row], data: { cells: JSON.stringify(cells) }, metadata: meta({ props: e.cells.map((c) => P[c.prop]) }) });
  }
  await flush();
}

async function freshRows(): Promise<string[]> {
  const ids = [`r_m${++rowCount}`, `r_m${++rowCount}`];
  await send(
    "i_rows",
    ids.flatMap((id) => [
      { op: "PUT", table: "page", id, data: { workspace_id: WS, parent_id: DB, sort_key: "a", title: "", kind: "row" }, metadata: meta() },
      { op: "PUT", table: "row_values", id, data: { database_id: DB, cells: "{}" }, metadata: meta() },
    ]),
  );
  return ids;
}
const stored = async (ids: string[]) =>
  (await pool.query<{ id: string; cells: Record<string, unknown> }>("SELECT id, cells FROM app.row_values WHERE id = ANY($1)", [ids])).rows
    .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
    .map((r) => r.cells);

describe("positive", () => {
  it("property: any sequence of cell edits from two devices leaves each row as the model says", async () => {
    await ready;
    await fc.assert(
      fc.asyncProperty(fc.array(edit, { minLength: 1, maxLength: 12 }), async (edits) => {
        const ids = await freshRows();
        await replay(edits, ids);
        expect(await stored(ids)).toEqual(model(edits));
      }),
      { numRuns: 100 },
    );
  }, 120_000);
});

describe("negative", () => {
  it("the model and the server both refuse a bad cell and keep the row as it was", async () => {
    await ready;
    const ids = await freshRows();
    const e: Edit = { device: 0, row: 0, cells: [{ prop: 1, value: 3, bad: true }], stale: ["", 0, false, "o_1"], sameUpload: false };
    await replay([e], ids);
    expect(model([e])).toEqual([{}, {}]);
    expect(await stored(ids)).toEqual([{}, {}]);
  });
});

describe("edge cases", () => {
  it("an edit listing every property at once, then one clearing them all, ends empty", async () => {
    await ready;
    const ids = await freshRows();
    const all = P.map((_, prop) => prop);
    const set: Edit = { device: 1, row: 1, cells: all.map((prop) => ({ prop, value: [`x`, 1, true, "o_1"][prop], bad: false })), stale: ["s", 9, false, "o_1"], sameUpload: true };
    const clear: Edit = { ...set, cells: all.map((prop) => ({ prop, value: null, bad: false })) };
    await replay([set], ids);
    expect(await stored(ids)).toEqual(model([set]));
    await replay([set, clear], ids);
    expect(await stored(ids)).toEqual([{}, {}]);
  });
});
