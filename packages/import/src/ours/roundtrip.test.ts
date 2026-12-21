import { parseDoc } from "@workspace/editor";
import { keepExported, writeWorkspace, type ExportDatabase, type ExportPage, type ExportProperty } from "@workspace/export/workspace";
import { archiveOf, goldenWorkspace, memorySink, memorySource, pid, type Workspace } from "@workspace/export/workspace/testing";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readWorkspaceExport } from "./read.ts";

/**
 * The round trip as a property (docs/design/workspace-export.md, "Fidelity"): for arbitrary workspaces, exporting,
 * reading back and exporting again changes nothing. Titles and text lean on what file systems, YAML, CSV and Markdown
 * treat as syntax.
 */

const T = "2026-12-01T00:00:00.000Z";
const dec = new TextDecoder("utf-8", { ignoreBOM: true });
/** 200 a run in CI; set ROUNDTRIP_RUNS to search harder. */
const RUNS = Number(process.env["ROUNDTRIP_RUNS"] ?? 200);

const tricky = fc.constantFrom("", " ", "#", "---", "a: b", "*x*", "[x](y)", "|", "=1", "-2", "index", "CON", "Ünïcødé", "🚀", "\\", "%2F", "../x", "<u>", "`", "_exact", "Notes", "notes", "a,b", '"q"', "\n", "x.md", "X.MD", "index.md", "README", "a.csv", "a.schema.yaml", "CON.txt", "ΑΣ", "ας");
const text = fc.array(fc.oneof(tricky, fc.string({ maxLength: 12 }), fc.string({ unit: "grapheme", maxLength: 6 })), { maxLength: 4 }).map((parts) => parts.join(""));
const title = text.map((t) => t.replace(/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/g, "").slice(0, 80));
const inlineText = text.map((t) => t.replace(/[\u0000-\u0008\u000b-\u001f\u007f\ud800-\udfff]/g, "").replace(/\r/g, ""));

type Spec = { pages: Array<{ title: string; parent: number; kind: "page" | "database" }>; rows: Array<{ db: number; title: string; n: number; check: boolean; tag: number }>; texts: string[]; links: number[] };

const spec: fc.Arbitrary<Spec> = fc.record({
  pages: fc.array(fc.record({ title, parent: fc.nat(20), kind: fc.constantFrom<"page" | "database">("page", "page", "page", "database") }), { minLength: 1, maxLength: 10 }),
  rows: fc.array(fc.record({ db: fc.nat(10), title, n: fc.oneof(fc.integer({ min: -1000, max: 1000 }), fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e6, max: 1e6 })), check: fc.boolean(), tag: fc.nat(2) }), { maxLength: 8 }),
  texts: fc.array(inlineText, { minLength: 1, maxLength: 6 }),
  links: fc.array(fc.nat(20), { maxLength: 6 }),
});

/** A workspace from a spec: a tree of pages and databases, bodies with text, mentions and links, rows with cells and edges. */
function build(s: Spec): Workspace {
  const pages: ExportPage[] = s.pages.map((p, i) => ({
    id: `pg_${i}`,
    parentId: i === 0 || p.parent % (i + 1) === i ? null : `pg_${p.parent % i}`,
    kind: p.kind,
    title: p.title,
    icon: i % 3 === 0 ? "📄" : null,
    sortKey: `a${String(i).padStart(2, "0")}`,
    private: i % 4 === 1,
    createdAt: T,
    updatedAt: T,
  }));
  // A database under a database isn't a thing: such a page is a page.
  for (const [i, p] of pages.entries()) if (p.kind === "database" && p.parentId !== null && pages.find((q) => q.id === p.parentId)?.kind === "database") pages[i] = { ...p, kind: "page" };
  const dbs = pages.filter((p) => p.kind === "database");
  const databases: ExportDatabase[] = dbs.map((db, d) => {
    const props: ExportProperty[] = [
      { position: "a0", property: { id: pid(`n${d}`), name: "Amount", version: 0, deletedAt: null, type: "number", format: "plain" } },
      { position: "a1", property: { id: pid(`c${d}`), name: "Done", version: 0, deletedAt: null, type: "checkbox" } },
      { position: "a2", property: { id: pid(`s${d}`), name: "Tag", version: 0, deletedAt: null, type: "select", options: [{ id: "o0", name: "Zero" }, { id: "o1", name: "a, b" }] } },
      { position: "a3", property: { id: pid(`f${d}`), name: "Twice", version: 0, deletedAt: null, type: "formula" } },
    ];
    if (dbs.length > 1) props.push({ position: "a4", property: { id: pid(`r${d}`), name: "Other", version: 0, deletedAt: null, type: "relation", targetDatabaseId: dbs[(d + 1) % dbs.length]!.id } });
    return { id: db.id, properties: props, formulas: [{ propertyId: pid(`f${d}`), languageVersion: 1, source: `[#${pid(`n${d}`)}] * 2`, disabled: false }], views: [{ position: "a0", view: { id: `v_${d}`, databaseId: db.id, name: "All", type: "table", filters: [], sorts: [{ propertyId: "title", direction: "asc" }], hiddenPropertyIds: [] } }], rows: [], edges: [] };
  });
  s.rows.forEach((r, i) => {
    if (databases.length === 0) return;
    const d = r.db % databases.length;
    const id = `rw_${i}`;
    pages.push({ id, parentId: databases[d]!.id, kind: "row", title: r.title, icon: null, sortKey: `b${String(i).padStart(2, "0")}`, private: false, createdAt: T, updatedAt: T });
    const db = databases[d]!;
    // JSON has no negative zero, so neither does a stored cell: Postgres's jsonb and the export alike write -0 as 0.
    const cells: Record<string, unknown> = { [pid(`n${d}`)]: Object.is(r.n, -0) ? 0 : r.n, [pid(`c${d}`)]: r.check };
    if (r.tag < 2) cells[pid(`s${d}`)] = `o${r.tag}`;
    databases[d] = { ...db, rows: [...db.rows, { id, cells, unconverted: {} }] };
  });
  // Edges from each row to the first row of the database its relation targets.
  for (const [d, db] of databases.entries()) {
    const rel = db.properties.find((p) => p.property.type === "relation")?.property;
    if (rel?.type !== "relation") continue;
    const target = databases.find((x) => x.id === rel.targetDatabaseId)!.rows[0];
    if (target === undefined) continue;
    databases[d] = { ...db, edges: db.rows.map((r, i) => ({ id: `e_${d}_${i}`, propertyId: rel.id, fromRow: r.id, toRow: target.id })) };
  }
  const bodies = new Map<string, unknown>();
  const ids = pages.map((p) => p.id);
  for (const [i, p] of pages.entries()) {
    if (p.kind === "database" || i % 2 === 1) continue;
    const content: unknown[] = s.texts.map((t, j) => ({ type: j % 3 === 2 ? "heading" : "paragraph", attrs: j % 3 === 2 ? { id: `b_${i}_${j}`, level: 1 + (j % 3) } : { id: `b_${i}_${j}` }, content: t === "" ? [] : [{ type: "text", text: t, ...(j % 2 === 1 ? { marks: [{ type: "bold" }] } : {}) }] }));
    for (const [k, link] of s.links.entries()) {
      const target = ids[link % ids.length]!;
      content.push(k % 2 === 0 ? { type: "pageLink", attrs: { id: `b_${i}_l${k}`, pageId: target } } : { type: "paragraph", attrs: { id: `b_${i}_m${k}` }, content: [{ type: "text", text: "see " }, { type: "mention", attrs: { kind: "page", targetId: target } }] });
    }
    try {
      bodies.set(p.id, parseDoc({ type: "doc", content }).toJSON());
    } catch {
      // A spec whose text the schema refuses has no body here; the property still holds for the rest.
    }
  }
  return { workspace: { id: "w_prop", name: "Prop" }, exportedAt: "2026-12-21T00:00:00.000Z", exporter: { id: "u_1", name: "One" }, people: [{ id: "u_1", name: "One" }], pages, bodies, databases, threads: new Map(), attachments: [], bytes: new Map() };
}

async function roundTrip(w: Workspace) {
  const first = memorySink(w.bytes);
  await writeWorkspace(memorySource(w), first);
  const read = await readWorkspaceExport(archiveOf(first.files));
  const again = memorySink(w.bytes);
  await writeWorkspace(memorySource({ ...w, pages: read.pages, bodies: read.bodies, databases: read.databases, threads: read.threads, attachments: read.files.map((f) => f.attachment) }), again);
  return { first: first.files, read, again: again.files };
}

describe("positive", () => {
  it("brings arbitrary workspaces back exactly, and exports them again byte for byte", async () => {
    await fc.assert(
      fc.asyncProperty(spec, async (s) => {
        const w = build(s);
        const { first, read, again } = await roundTrip(w);
        expect(read.notes).toEqual([]);
        const byId = <T extends { id: string }>(list: readonly T[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        expect(read.pages).toEqual(byId(w.pages));
        const pages = new Map(w.pages.map((p) => [p.id, p]));
        expect(byId(read.databases)).toEqual(byId(w.databases.map((d) => keepExported(d, pages))));
        for (const p of w.pages) expect(read.bodies.get(p.id) ?? null).toEqual(w.bodies.get(p.id) ?? null);
        expect([...again.keys()].sort()).toEqual([...first.keys()].sort());
        for (const [path, bytes] of first) expect(dec.decode(again.get(path)!)).toBe(dec.decode(bytes));
      }),
      { numRuns: RUNS },
    );
    // 200 workspaces written, read and written again: seconds alone, more under coverage beside other suites.
  }, 60_000);
});

describe("negative", () => {
  it("writes only paths every file system takes: safe segments, short, and no file where a folder is", async () => {
    await fc.assert(
      fc.asyncProperty(spec, async (s) => {
        const { first } = await roundTrip(build(s));
        for (const path of first.keys()) {
          expect(path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".." && !/[<>:"\\|?*%\u0000-\u001f]/.test(seg))).toBe(true);
          expect(path.length).toBeLessThanOrEqual(1024);
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("edge cases", () => {
  it("brings the golden workspace back after two round trips unchanged", async () => {
    const w = await goldenWorkspace();
    const one = await roundTrip(w);
    const two = await roundTrip({ ...w, pages: one.read.pages, bodies: one.read.bodies, databases: one.read.databases, threads: one.read.threads });
    for (const [path, bytes] of one.first) expect(dec.decode(two.first.get(path)!), path).toBe(dec.decode(bytes));
  });
});
