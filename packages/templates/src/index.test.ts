import { scanFile } from "@tools/clean-room";
import { parseDoc } from "@workspace/editor";
import { cellKey, evaluate, validateStored, type Cell as Evaluated, type StoredValue } from "@workspace/formula";
import { FormulaDefinition, Property, PropertyId, View } from "@workspace/schema";
import { isKey } from "@workspace/schema/order";
import { formulaReferences, titlePropertyId } from "@workspace/schema/title";
import { describe, expect, it } from "vitest";
import { addDays, instantiate, isDay, pagesOf, TEMPLATE_CHOICES, templateById, TEMPLATES, TemplateError, type Copy, type DocJson, type Fill, type Template, type TemplatePage } from "./index.ts";

const ME = "u_me";
const TODAY = "2026-12-13";

/** A fill whose ids show what they were made for, so a test can find them. */
function fill(over: Partial<Fill> = {}): Fill {
  const safe = (key: string) => key.replace(/[^A-Za-z0-9]/g, "_");
  return {
    pageId: (key) => `p_${safe(key)}`,
    propertyId: (key) => `p_${safe(key).padEnd(22, "x")}`,
    otherId: (key) => `o_${safe(key)}`,
    today: TODAY,
    me: ME,
    afterKey: null,
    ...over,
  };
}

const prop = (key: string): string => fill().propertyId(key);
const copyOf = (id: string, over: Partial<Fill> = {}): Copy => instantiate(templateById(id)!, fill(over));

/** Every node of a document, depth first. */
function nodes(doc: DocJson): DocJson[] {
  const out: DocJson[] = [];
  const stack = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    out.push(node);
    stack.push(...(node.content ?? []));
  }
  return out;
}

/** Evaluates every formula and rollup of a copy's databases over its rows, as a member's device does. */
function evaluated(copy: Copy, nowUtcMs = Date.UTC(2026, 11, 13, 12)): Map<string, Evaluated> {
  const databases = copy.pages.filter((p) => p.kind === "database");
  const schema = { databases: databases.map((d) => ({ id: d.id, titlePropertyId: titlePropertyId(d.id), properties: [...copy.properties.filter((p) => p.databaseId === d.id).map((p) => p.property), { id: titlePropertyId(d.id), name: "Name", type: "text" as const, version: 0, deletedAt: null }] })) };
  const definitions = new Map(
    copy.formulas.map((f) => [f.propertyId, FormulaDefinition.parse({ propertyId: f.propertyId, databaseId: f.databaseId, languageVersion: 1, source: f.source, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-12-13T00:00:00.000Z" })]),
  );
  const titles = new Map(copy.pages.map((p) => [p.id, p.title]));
  const cells = new Map(copy.rows.map((r) => [r.id, r.cells]));
  const edges = new Map<string, string[]>();
  for (const e of copy.edges) {
    edges.set(`${e.fromRow}|${e.propertyId}`, [...(edges.get(`${e.fromRow}|${e.propertyId}`) ?? []), e.toRow]);
    const relation = copy.properties.find((p) => p.id === e.propertyId)!.property;
    if (relation.type === "relation" && relation.backlinkPropertyId !== undefined) {
      const back = `${e.toRow}|${relation.backlinkPropertyId}`;
      edges.set(back, [...(edges.get(back) ?? []), e.fromRow]);
    }
  }
  const result = evaluate({
    schema,
    definitions,
    rows: {
      rowIds: (db) => copy.rows.filter((r) => r.databaseId === db).map((r) => r.id),
      getValue: (row, property) => (databases.some((d) => titlePropertyId(d.id) === property) ? (titles.get(row) ?? null) : ((cells.get(row)?.[property] ?? null) as StoredValue)),
      getEdges: (row, relation) => edges.get(`${row}|${relation}`) ?? [],
    },
    readSet: { hash: "templates" },
    principal: "member",
    clock: { nowUtcMs },
    zone: { name: "UTC", tzdataVersion: "test", initialOffsetSec: 0, transitions: [] },
    maxLanguageVersion: 1,
  });
  return new Map([...result.cells.entries()]);
}

/** A small template to break on purpose. */
function broken(page: TemplatePage): Template {
  return { id: "broken", name: "Broken", description: "", page };
}
const database = (extra: Partial<Extract<TemplatePage, { kind: "database" }>> = {}): Extract<TemplatePage, { kind: "database" }> => ({
  kind: "database",
  key: "db",
  title: "Db",
  properties: [{ key: "s", name: "S", type: "select", options: [{ key: "a", name: "A" }] }],
  views: [{ name: "Table", type: "table" }],
  rows: [],
  ...extra,
});

describe("positive", () => {
  it("offers the plan's ten templates, each with its own id, in the picker's order", () => {
    expect(TEMPLATES.map((t) => t.name)).toEqual([
      "Meeting notes",
      "Weekly team plan",
      "Project brief",
      "Project tracker",
      "Task board",
      "Decision log",
      "Team handbook",
      "Onboarding checklist",
      "Customer list",
      "Content calendar",
    ]);
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(10);
    for (const t of TEMPLATES) {
      expect(t.id).toMatch(/^[a-z][a-z-]{1,40}$/);
      expect(t.description.length).toBeGreaterThan(10);
      expect(templateById(t.id)).toBe(t);
    }
  });

  it("gives every page a body the editor's schema loads", () => {
    for (const t of TEMPLATES) {
      const copy = instantiate(t, fill());
      for (const body of copy.bodies) expect(() => parseDoc(body.doc), `${t.id}: ${body.pageId}`).not.toThrow();
      // Every page that isn't a database or a row has a body.
      expect(copy.bodies.map((b) => b.pageId)).toEqual(expect.arrayContaining(copy.pages.filter((p) => p.kind === "page").map((p) => p.id)));
    }
  });

  it("writes only properties and views our schema accepts, and formulas that read against their databases", () => {
    for (const t of TEMPLATES) {
      const copy = instantiate(t, fill());
      for (const p of copy.properties) expect(Property.parse(p.property)).toEqual(p.property);
      for (const v of copy.views) expect(View.parse(v.view)).toEqual(v.view);
      for (const f of copy.formulas) {
        const context = formulaReferences(f.databaseId, copy.properties.filter((p) => p.databaseId === f.databaseId).map((p) => p.property));
        expect(validateStored({ languageVersion: 1, source: f.source }, context, "")).toEqual({ ok: true });
      }
    }
  });

  it("holds databases with views in five templates, showing a two-way relation, a rollup and formulas between them", () => {
    const withDatabases = TEMPLATES.filter((t) => pagesOf(t.page).some((p) => p.kind === "database"));
    expect(withDatabases.map((t) => t.id)).toEqual(["project-tracker", "task-board", "decision-log", "customer-list", "content-calendar"]);
    const types = withDatabases.flatMap((t) => instantiate(t, fill()).properties.map((p) => p.property));
    expect(types.filter((p) => p.type === "relation" && p.backlinkPropertyId !== undefined)).toHaveLength(2);
    expect(types.some((p) => p.type === "rollup")).toBe(true);
    expect(types.filter((p) => p.type === "formula").length).toBeGreaterThanOrEqual(2);
    for (const t of withDatabases) {
      const copy = instantiate(t, fill());
      for (const d of copy.pages.filter((p) => p.kind === "database")) expect(copy.views.filter((v) => v.databaseId === d.id).length).toBeGreaterThanOrEqual(2);
    }
    expect(TEMPLATE_CHOICES.filter((c) => c.database).map((c) => c.id)).toEqual(withDatabases.map((t) => t.id));
  });

  it("computes every formula and rollup of the sample rows without an error", () => {
    for (const t of TEMPLATES) {
      const copy = instantiate(t, fill());
      const cells = evaluated(copy);
      const computed = copy.properties.filter((p) => p.property.type === "formula" || p.property.type === "rollup");
      for (const p of computed) {
        for (const row of copy.rows.filter((r) => r.databaseId === p.databaseId)) {
          const cell = cells.get(cellKey(row.id, p.id));
          expect(cell?.kind, `${t.id}: ${p.property.name} of ${row.id}: ${JSON.stringify(cell)}`).toBe("value");
        }
      }
    }
  });

  it("counts a project's tasks through the two-way link, and sees an overdue task and the days left", () => {
    const copy = copyOf("project-tracker");
    const cells = evaluated(copy);
    const value = (row: string, property: string) => {
      const cell = cells.get(cellKey(row, property));
      return cell?.kind === "value" ? cell.value : cell;
    };
    expect(value("p_projects_site", prop("projects.count"))).toBe(3);
    expect(value("p_projects_survey", prop("projects.count"))).toBe(1);
    expect(value("p_projects_site", prop("projects.left"))).toBe(30);
    // Due in 3 days and not done: not overdue today, overdue a week later.
    expect(value("p_tasks_copy", prop("tasks.overdue"))).toBe(false);
    const later = evaluated(copy, Date.UTC(2026, 11, 20, 12));
    const cell = later.get(cellKey("p_tasks_copy", prop("tasks.overdue")));
    expect(cell?.kind === "value" ? cell.value : cell).toBe(true);
    // Done a week ago: never overdue.
    expect(value("p_tasks_pages", prop("tasks.overdue"))).toBe(false);
  });

  it("fills in the person's day and the person, in bodies and in cells", () => {
    const notes = copyOf("meeting-notes");
    const mentions = nodes(notes.bodies[0]!.doc).filter((n) => n.type === "mention");
    expect(mentions).toContainEqual({ type: "mention", attrs: { kind: "date", targetId: TODAY } });
    expect(mentions).toContainEqual({ type: "mention", attrs: { kind: "user", targetId: ME } });
    const brief = copyOf("project-brief", { today: "2026-12-31" });
    const days = nodes(brief.bodies[0]!.doc).flatMap((n) => (n.type === "mention" && n.attrs!["kind"] === "date" ? [n.attrs!["targetId"]] : []));
    expect(days).toEqual(expect.arrayContaining(["2026-12-31", "2027-01-07", "2027-01-30", "2027-03-01"]));
    const board = copyOf("task-board");
    const first = board.rows.find((r) => r.id === "p_board_first")!;
    expect(first.cells).toMatchObject({ [prop("board.owner")]: ME, [prop("board.due")]: "2026-12-14", [prop("board.status")]: "todo", [prop("board.estimate")]: 1 });
    const decisions = copyOf("decision-log");
    expect(decisions.rows[0]!.cells[prop("decisions.area")]).toEqual(["process", "tools"]);
  });

  it("uses only the ids the fill makes, each once", () => {
    for (const t of TEMPLATES) {
      const made = new Set<string>();
      const counting: Fill = {
        ...fill(),
        pageId: (key) => {
          const id = `p_${made.size}`;
          made.add(id);
          return id;
        },
        propertyId: () => {
          const id = `p_${String(made.size).padStart(22, "0")}`;
          made.add(id);
          return id;
        },
        otherId: () => {
          const id = `o_${made.size}`;
          made.add(id);
          return id;
        },
      };
      const copy = instantiate(t, counting);
      const ids = [...copy.pages.map((p) => p.id), ...copy.properties.map((p) => p.id), ...copy.views.map((v) => v.id), ...copy.edges.map((e) => e.id)];
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) expect(made.has(id), id).toBe(true);
      for (const p of copy.properties) expect(PropertyId.safeParse(p.id).success).toBe(true);
      expect(copy.top).toBe(copy.pages[0]!.id);
      expect(copy.pages[0]!.parentId).toBeNull();
    }
  });

  it("puts parents before children, each after its last sibling, and the copy after the key it's given", () => {
    const copy = copyOf("team-handbook", { afterKey: "a0005" });
    expect(copy.pages.map((p) => [p.id, p.parentId, p.sortKey])).toEqual([
      ["p_handbook", null, "a0006"],
      ["p_about", "p_handbook", "a0000"],
      ["p_working", "p_handbook", "a0001"],
      ["p_tools", "p_handbook", "a0002"],
    ]);
    const tracker = copyOf("project-tracker");
    const seen = new Set<string | null>([null]);
    for (const page of tracker.pages) {
      expect(seen.has(page.parentId), page.id).toBe(true);
      seen.add(page.id);
      expect(isKey(page.sortKey)).toBe(true);
    }
    // Rows sit under their database in the template's order.
    expect(tracker.pages.filter((p) => p.parentId === "p_tasks").map((p) => [p.id, p.sortKey])).toEqual([
      ["p_tasks_pages", "a0000"],
      ["p_tasks_copy", "a0001"],
      ["p_tasks_launch", "a0002"],
      ["p_tasks_questions", "a0003"],
    ]);
  });

  it("links pages of the same copy to each other", () => {
    const handbook = copyOf("team-handbook");
    const links = nodes(handbook.bodies[0]!.doc).filter((n) => n.type === "pageLink").map((n) => n.attrs!["pageId"]);
    expect(links.sort()).toEqual(["p_about", "p_tools", "p_working"]);
  });

  it("writes each link of a two-way relation once, from the side the template names", () => {
    const copy = copyOf("project-tracker");
    expect(copy.edges.map((e) => [e.propertyId, e.fromRow, e.toRow])).toEqual([
      [prop("tasks.project"), "p_tasks_pages", "p_projects_site"],
      [prop("tasks.project"), "p_tasks_copy", "p_projects_site"],
      [prop("tasks.project"), "p_tasks_launch", "p_projects_site"],
      [prop("tasks.project"), "p_tasks_questions", "p_projects_survey"],
    ]);
    for (const e of copy.edges) expect(e.databaseId).toBe("p_tasks");
  });

  it("shows the picker names and descriptions only, never bodies", () => {
    expect(TEMPLATE_CHOICES).toHaveLength(10);
    for (const choice of TEMPLATE_CHOICES) expect(Object.keys(choice).sort()).toEqual(["database", "description", "id", "name"]);
  });

  it("keeps product code clean: no other product's name, and only well-formed text", () => {
    for (const t of TEMPLATES) {
      const text = JSON.stringify(t, null, 1);
      expect(scanFile(`packages/templates/src/${t.id}.json`, text)).toEqual([]);
      expect(text.isWellFormed()).toBe(true);
    }
    // The check itself would catch one.
    expect(scanFile("packages/templates/src/x.json", `{"name": "${"No"}tion"}`)).toHaveLength(1);
  });
});

describe("negative", () => {
  it("refuses a day that isn't one", () => {
    for (const today of ["", "2026-02-30", "2026-1-01", "2026-13-01", "26-12-13", "2026-12-13T00:00", " 2026-12-13"]) {
      expect(() => instantiate(TEMPLATES[0]!, fill({ today })), today).toThrow(RangeError);
      expect(isDay(today)).toBe(false);
    }
    expect(() => addDays("2026-02-30", 1)).toThrow(RangeError);
  });

  it("refuses pages, rows and properties a template names twice", () => {
    const twice = broken({ kind: "page", key: "a", title: "A", body: [], children: [{ kind: "page", key: "a", title: "B", body: [] }] });
    expect(() => instantiate(twice, fill())).toThrow(/two pages are called a/);
    expect(() => instantiate(broken(database({ rows: [{ key: "r", title: "1" }, { key: "r", title: "2" }] })), fill())).toThrow(/two rows of db are called r/);
    const props = database({ properties: [{ key: "t", name: "T", type: "text" }, { key: "t", name: "U", type: "text" }] });
    expect(() => instantiate(broken(props), fill())).toThrow(/two properties of db are called t/);
  });

  it("refuses a link to a page it doesn't have", () => {
    expect(() => instantiate(broken({ kind: "page", key: "a", title: "A", body: [{ type: "pageLink", page: "nowhere" }] }), fill())).toThrow(TemplateError);
  });

  it("refuses relations, rollups and links that don't add up", () => {
    const top = (children: TemplatePage[]): Template => broken({ kind: "page", key: "top", title: "Top", body: [], children });
    expect(() => instantiate(top([database({ properties: [{ key: "r", name: "R", type: "relation", database: "top" }] })]), fill())).toThrow(/top isn't one of its databases/);
    const one = database({ key: "one", properties: [{ key: "r", name: "R", type: "relation", database: "two", backlink: "back" }] });
    const notBack = database({ key: "two", properties: [{ key: "back", name: "Back", type: "relation", database: "one" }] });
    expect(() => instantiate(top([one, notBack]), fill())).toThrow(/don't link back to each other/);
    const missing = database({ key: "two", properties: [] });
    expect(() => instantiate(top([one, missing]), fill())).toThrow(/two has no property back/);
    const rollup = database({ properties: [{ key: "t", name: "T", type: "text" }, { key: "n", name: "N", type: "rollup", relation: "t", target: "title", aggregate: "count" }] });
    expect(() => instantiate(broken(rollup), fill())).toThrow(/rolls up t, which isn't a relation/);
    const viaText = database({ properties: [{ key: "t", name: "T", type: "text" }], rows: [{ key: "r", title: "R", links: { t: ["r"] } }] });
    expect(() => instantiate(broken(viaText), fill())).toThrow(/links through t, which isn't a relation/);
    const self = (links: Record<string, string[]>) => database({ properties: [{ key: "r", name: "R", type: "relation", database: "db" }], rows: [{ key: "x", title: "X", links }] });
    expect(() => instantiate(broken(self({ r: ["nobody"] })), fill())).toThrow(/links to nobody, which isn't a row of db/);
    expect(() => instantiate(broken(self({ r: ["x", "x"] })), fill())).toThrow(/links to x twice/);
  });

  it("refuses a two-way link written from both sides", () => {
    const one = database({ key: "one", properties: [{ key: "r", name: "R", type: "relation", database: "two", backlink: "back" }], rows: [{ key: "a", title: "A", links: { r: ["b"] } }] });
    const two = database({ key: "two", properties: [{ key: "back", name: "Back", type: "relation", database: "one", backlink: "r" }], rows: [{ key: "b", title: "B", links: { back: ["a"] } }] });
    expect(() => instantiate(broken({ kind: "page", key: "top", title: "Top", body: [], children: [one, two] }), fill())).toThrow(/links to a twice/);
  });

  it("refuses a formula that doesn't read, a board without a select, and a view naming what isn't there", () => {
    const formula = database({ properties: [{ key: "f", name: "F", type: "formula", formula: "[Nothing] + 1" }] });
    expect(() => instantiate(broken(formula), fill())).toThrow(/formula of db.f doesn't read/);
    const board = database({ properties: [{ key: "t", name: "T", type: "text" }], views: [{ name: "B", type: "board", groupBy: "t" }] });
    expect(() => instantiate(broken(board), fill())).toThrow(/groups by t, which isn't a select/);
    expect(() => instantiate(broken(database({ views: [{ name: "T", type: "table", sorts: [{ property: "nope", direction: "asc" }] }] })), fill())).toThrow(/db has no property nope/);
    expect(() => instantiate(broken(database({ views: [{ name: "T", type: "table", hidden: ["nope"] }] })), fill())).toThrow(/db has no property nope/);
  });

  it("refuses ids our schema wouldn't take", () => {
    expect(() => instantiate(broken(database()), fill({ propertyId: () => "short" }))).toThrow(/isn't a property/);
    expect(() => instantiate(broken(database()), fill({ otherId: () => " " }))).toThrow(/isn't a view/);
  });

  it("refuses a cell its property can't hold", () => {
    const props: Extract<TemplatePage, { kind: "database" }>["properties"] = [
      { key: "text", name: "Text", type: "text" },
      { key: "url", name: "Url", type: "url" },
      { key: "number", name: "Number", type: "number" },
      { key: "check", name: "Check", type: "checkbox" },
      { key: "date", name: "Date", type: "date" },
      { key: "person", name: "Person", type: "person" },
      { key: "one", name: "One", type: "select", options: [{ key: "a", name: "A" }] },
      { key: "many", name: "Many", type: "multiSelect", options: [{ key: "a", name: "A" }, { key: "b", name: "B" }] },
      { key: "f", name: "F", type: "formula", formula: "1" },
    ];
    const bad: [string, unknown][] = [
      ["text", 1],
      ["url", "not a url"],
      ["number", Number.NaN],
      ["number", "1"],
      ["check", "yes"],
      ["date", "2026-12-13"],
      ["person", "u_someone"],
      ["one", { option: "z" }],
      ["one", "a"],
      ["many", { options: [] }],
      ["many", { options: ["a", "a"] }],
      ["many", { options: ["z"] }],
      ["many", { option: "a" }],
      ["f", 1],
      ["missing", "x"],
    ];
    for (const [key, cell] of bad) {
      const t = broken(database({ properties: props, rows: [{ key: "r", title: "R", cells: { [key]: cell } as never }] }));
      expect(() => instantiate(t, fill()), `${key}: ${JSON.stringify(cell)}`).toThrow(TemplateError);
    }
  });
});

describe("edge cases", () => {
  it("counts days on the calendar across months, years and leap days", () => {
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2027-01-01", -1)).toBe("2026-12-31");
    expect(addDays("2026-03-29", 0)).toBe("2026-03-29");
    expect(isDay("2028-02-29")).toBe(true);
    expect(isDay("2027-02-29")).toBe(false);
    expect(isDay("0001-01-01")).toBe(true);
  });

  it("fills a copy made on the last day of a year or on a leap day", () => {
    const copy = copyOf("content-calendar", { today: "2028-02-29" });
    expect(copy.rows.find((r) => r.id === "p_content_intro")!.cells[prop("content.publish")]).toBe("2028-03-07");
    expect(() => copyOf("project-tracker", { today: "2026-12-31" })).not.toThrow();
  });

  it("goes first when there's no sibling, and after a long key when there is", () => {
    expect(copyOf("meeting-notes").pages[0]!.sortKey).toBe("a0000");
    expect(copyOf("meeting-notes", { afterKey: "azzzz" }).pages[0]!.sortKey).toBe("b0000");
    expect(copyOf("meeting-notes", { afterKey: "zzzzz" }).pages[0]!.sortKey).toBe("zzzzz1");
    expect(() => copyOf("meeting-notes", { afterKey: "not a key" })).toThrow(RangeError);
  });

  it("makes an empty body one empty paragraph, and leaves empty text out", () => {
    const copy = instantiate(broken({ kind: "page", key: "a", title: "A", body: [] }), fill());
    expect(copy.bodies[0]!.doc).toEqual({ type: "doc", content: [{ type: "paragraph", attrs: { id: "t0" } }] });
    const blank = instantiate(broken({ kind: "page", key: "a", title: "A", body: [{ type: "heading", level: 1, text: [""] }, { type: "table", rows: [[[""]]] }] }), fill());
    expect(blank.bodies[0]!.doc.content![0]).toEqual({ type: "heading", attrs: { id: "t0", level: 1 } });
    expect(() => parseDoc(blank.bodies[0]!.doc)).not.toThrow();
  });

  it("gives every block of a page its own id, and pages' ids don't depend on each other", () => {
    for (const t of TEMPLATES) {
      for (const body of instantiate(t, fill()).bodies) {
        const ids = nodes(body.doc).flatMap((n) => (typeof n.attrs?.["id"] === "string" ? [n.attrs["id"]] : []));
        expect(new Set(ids).size).toBe(ids.length);
      }
    }
  });

  it("copies a database at the top with no body, and a database with no rows or views", () => {
    const copy = copyOf("task-board");
    expect(copy.pages[0]).toMatchObject({ id: "p_board", kind: "database", parentId: null });
    expect(copy.bodies.map((b) => b.pageId)).toEqual(["p_board_first"]);
    const bare = instantiate(broken(database({ views: [] })), fill());
    expect(bare).toMatchObject({ rows: [], views: [], edges: [], formulas: [] });
  });

  it("makes the same copy twice from the same fill, and a different one from another", () => {
    for (const t of TEMPLATES) expect(instantiate(t, fill())).toEqual(instantiate(t, fill()));
    const other = copyOf("meeting-notes", { me: "u_other" });
    expect(JSON.stringify(other)).toContain("u_other");
    expect(JSON.stringify(other)).not.toContain(ME);
  });

  it("lists a template's pages breadth first, a database's rows not among them", () => {
    expect(pagesOf(templateById("project-tracker")!.page).map((p) => p.key)).toEqual(["tracker", "projects", "tasks"]);
    expect(pagesOf(templateById("meeting-notes")!.page).map((p) => p.key)).toEqual(["notes"]);
  });

  it("answers undefined for a template it doesn't have", () => {
    expect(templateById("")).toBeUndefined();
    expect(templateById("MEETING-NOTES")).toBeUndefined();
    expect(templateById("constructor")).toBeUndefined();
  });
});
