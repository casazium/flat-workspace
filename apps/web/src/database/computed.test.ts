import type { FormulaDefinition, Property } from "@workspace/schema";
import { titlePropertyId } from "@workspace/schema/title";
import { describe, expect, it } from "vitest";
import type { GraphStatus } from "@workspace/formula";
import type { DatabaseContent, DatabaseData, DatabaseRow } from "../rows/databases.ts";
import { computeDatabase, STATE_TEXT } from "./computed.ts";

/**
 * Relations and rollups evaluated on the device (M3 PR 5): Projects link to Tasks, and roll up their tasks' hours and
 * titles. The values are what `packages/formula` defines (formula semantics, section 8); these tests check the wiring.
 */
const id = (name: string) => `p_${name.padEnd(22, "0")}`;
const base = { version: 0, deletedAt: null };
const hours: Property = { ...base, id: id("hours"), name: "Hours", type: "number", format: "plain" };
const owner: Property = { ...base, id: id("owner"), name: "Owner", type: "person" };
const tasks: Property = { ...base, id: id("tasks"), name: "Tasks", type: "relation", targetDatabaseId: "d_tasks" };
const rollup = (name: string, aggregate: Extract<Property, { type: "rollup" }>["aggregate"], targetPropertyId = hours.id): Property => ({
  ...base,
  id: id(name),
  name,
  type: "rollup",
  relationPropertyId: tasks.id,
  targetPropertyId,
  aggregate,
});
const row = (rowId: string, title: string, cells: Record<string, unknown> = {}): DatabaseRow => ({ id: rowId, title, icon: null, sortKey: rowId, cells, unconverted: {} });
const content = (over: Partial<DatabaseContent> & Pick<DatabaseContent, "id">): DatabaseContent => ({ title: over.id, properties: [], rows: [], edges: {}, definitions: [], ...over });
const props = (...list: Property[]) => list.map((property, i) => ({ property, position: `a${i}` }));

function projects(over: { rollups?: Property[]; edges?: DatabaseContent["edges"]; taskRows?: DatabaseRow[]; definitions?: FormulaDefinition[]; extra?: Property[] } = {}): DatabaseData {
  return {
    ...content({
      id: "d_projects",
      properties: props(tasks, ...(over.rollups ?? []), ...(over.extra ?? [])),
      rows: [row("r_launch", "Launch"), row("r_empty", "Empty")],
      edges: over.edges ?? { r_launch: { [tasks.id]: [{ id: "e_1", to: "r_a" }, { id: "e_2", to: "r_b" }] } },
      definitions: over.definitions ?? [],
    }),
    workspaceId: "w_1",
    scope: "workspace",
    views: [],
    conflicts: [],
    related: [content({ id: "d_tasks", properties: props(hours, owner), rows: over.taskRows ?? [row("r_a", "Design", { [hours.id]: 3, [owner.id]: "u_ada" }), row("r_b", "Build", { [hours.id]: 5 })] })],
  };
}
const PEOPLE = [{ id: "u_ada", name: "Ada" }];

/**
 * A guest's view of Projects (M3 PR 6c): Tasks isn't shared with them, so it isn't on the device and no link to its
 * rows reached them. `status` is the server's graph status, as the rows layer reads it.
 */
function guestProjects(rollups: Property[], status: ReadonlyMap<string, GraphStatus>): DatabaseData {
  return { ...projects({ rollups, edges: {} }), related: [], guest: { graphStatus: status } };
}
const ok = (dateTarget = false): GraphStatus => ({ state: "ok", effectiveVersion: 1, dateTarget });
const statusOf = (list: Property[], s: GraphStatus = ok()) => new Map(list.map((p) => [p.id, s]));

describe("positive", () => {
  it("gives a guest the member's results over what the guest can read: nothing of a database not shared with them", () => {
    const list = [rollup("sum", "sum"), rollup("count", "count"), rollup("titles", "showAll", titlePropertyId("d_tasks")), rollup("latest", "max")];
    const guest = computeDatabase(guestProjects(list, statusOf(list)), PEOPLE);
    // A member holding Tasks with none of its rows readable: what the guest must equal, cell for cell.
    const member = computeDatabase(projects({ rollups: list, edges: {}, taskRows: [] }), PEOPLE);
    for (const p of list) for (const r of ["r_launch", "r_empty"]) expect(guest.cell(r, p.id), `${p.name} ${r}`).toEqual(member.cell(r, p.id));
    expect(guest.text("r_launch", list[1]!)).toBe("0");
    expect(guest.text("r_launch", tasks)).toBe("");
    // A member with Tasks' rows sees them: the guest's results aren't equal by accident.
    expect(computeDatabase(projects({ rollups: list }), PEOPLE).text("r_launch", list[1]!)).toBe("2");
  });

  it("shows a relation's linked rows, and rolls up their values and titles", () => {
    const computed = computeDatabase(projects({ rollups: [rollup("sum", "sum"), rollup("count", "count"), rollup("titles", "showAll", titlePropertyId("d_tasks")), rollup("who", "showAll", owner.id)] }), PEOPLE);
    expect(computed.links("r_launch", tasks.id)).toEqual([
      { edgeId: "e_1", id: "r_a", title: "Design" },
      { edgeId: "e_2", id: "r_b", title: "Build" },
    ]);
    expect(computed.text("r_launch", tasks)).toBe("Design, Build");
    expect(computed.text("r_launch", rollup("sum", "sum"))).toBe("8");
    expect(computed.text("r_launch", rollup("count", "count"))).toBe("2");
    expect(computed.value("r_launch", rollup("titles", "showAll", titlePropertyId("d_tasks")))).toEqual({ t: "list", items: ["Design", "Build"] });
    // People are read by name, as formulas read them.
    expect(computed.value("r_launch", rollup("who", "showAll", owner.id))).toEqual({ t: "list", items: ["Ada"] });
    expect(computed.value("r_launch", tasks)).toEqual({ t: "list", items: ["Design", "Build"] });
  });

  it("rolls up nothing for a row with no links: a count of 0, a sum of 0, and no titles", () => {
    const computed = computeDatabase(projects({ rollups: [rollup("sum", "sum"), rollup("count", "count"), rollup("titles", "showAll", titlePropertyId("d_tasks"))] }), PEOPLE);
    expect(computed.text("r_empty", rollup("count", "count"))).toBe("0");
    expect(computed.text("r_empty", rollup("sum", "sum"))).toBe("0");
    expect(computed.text("r_empty", rollup("titles", "showAll", titlePropertyId("d_tasks")))).toBe("");
    expect(computed.text("r_empty", tasks)).toBe("");
    expect(computed.value("r_empty", tasks)).toEqual({ t: "empty", date: false });
  });
});

describe("negative", () => {
  it("leaves a guest's rollup of a database they can't read calculating until the server's status arrives, and takes its cycle", () => {
    const sum = rollup("sum", "sum");
    expect(computeDatabase(guestProjects([sum], new Map()), PEOPLE).text("r_launch", sum)).toBe(STATE_TEXT.calculating);
    const cyclic = computeDatabase(guestProjects([sum], statusOf([sum], { state: "cycle", effectiveVersion: 1, dateTarget: false })), PEOPLE);
    expect(cyclic.cell("r_launch", sum.id)).toMatchObject({ kind: "error", error: "#REF!", reason: "cycle" });
    expect(computeDatabase(guestProjects([sum], statusOf([sum], { state: "ok", effectiveVersion: 2, dateTarget: false })), PEOPLE).text("r_launch", sum)).toBe(STATE_TEXT.updateRequired);
  });

  it("shows a rollup over a deleted relation, or of a deleted property, as a #REF! error", () => {
    const gone = { ...hours, deletedAt: "2026-12-10T00:00:00.000Z" };
    const data = projects({ rollups: [rollup("sum", "sum")] });
    data.related[0]!.properties = props(gone);
    expect(computeDatabase(data, PEOPLE).text("r_launch", rollup("sum", "sum"))).toBe("#REF!");
  });

  it("leaves out links to rows that aren't on the device, or are in another database", () => {
    const edges = { r_launch: { [tasks.id]: [{ id: "e_1", to: "r_gone" }, { id: "e_2", to: "r_launch" }, { id: "e_3", to: "r_b" }] } };
    const computed = computeDatabase(projects({ edges, rollups: [rollup("count", "count")] }), PEOPLE);
    expect(computed.links("r_launch", tasks.id).map((l) => l.id)).toEqual(["r_b"]);
    expect(computed.text("r_launch", rollup("count", "count"))).toBe("1");
  });

  it("gives nothing for a property that isn't computed, or a row it doesn't have", () => {
    const computed = computeDatabase(projects(), PEOPLE);
    expect(computed.cell("r_launch", tasks.id)).toBeUndefined();
    expect(computed.links("r_none", tasks.id)).toEqual([]);
    expect(computed.links("r_launch", hours.id)).toEqual([]);
    expect(computed.value("r_none", rollup("sum", "sum"))).toEqual({ t: "empty", date: false });
  });
});

describe("edge cases", () => {
  it("evaluates a guest who can read the related database like a member, and a date-typed status as a date", () => {
    const list = [rollup("sum", "sum"), rollup("count", "count")];
    const data = { ...projects({ rollups: list }), guest: { graphStatus: new Map<string, GraphStatus>() } };
    const member = computeDatabase(projects({ rollups: list }), PEOPLE);
    for (const p of list) expect(computeDatabase(data, PEOPLE).cell("r_launch", p.id)).toEqual(member.cell("r_launch", p.id));
    const latest = rollup("latest", "max");
    expect(computeDatabase(guestProjects([latest], statusOf([latest], ok(true))), PEOPLE).value("r_launch", latest)).toEqual({ t: "empty", date: true });
    expect(computeDatabase(guestProjects([latest], statusOf([latest])), PEOPLE).value("r_launch", latest)).toEqual({ t: "empty", date: false });
  });

  it("names an untitled linked row Untitled, and leaves it out of a rollup of titles", () => {
    const computed = computeDatabase(projects({ taskRows: [row("r_a", ""), row("r_b", "Build")], rollups: [rollup("titles", "showAll", titlePropertyId("d_tasks"))] }), PEOPLE);
    expect(computed.text("r_launch", tasks)).toBe("Untitled, Build");
    expect(computed.value("r_launch", rollup("titles", "showAll", titlePropertyId("d_tasks")))).toEqual({ t: "list", items: ["Build"] });
  });

  it("evaluates formulas from their definitions, and a definition newer than this app as needing an update", () => {
    const formula = (name: string): Property => ({ ...base, id: id(name), name, type: "formula" });
    const definition = (f: Property, source: string, languageVersion = 1): FormulaDefinition => ({
      propertyId: f.id,
      databaseId: "d_projects",
      languageVersion,
      source,
      rev: 1,
      disabled: false,
      updatedBy: null,
      updatedAt: "2026-12-10T00:00:00.000Z",
    });
    const double = formula("double");
    const future = formula("future");
    const data = projects({ extra: [double, future], definitions: [definition(double, "1+1"), definition(future, "1", 99)] });
    const computed = computeDatabase(data, PEOPLE);
    expect(computed.text("r_launch", double)).toBe("2");
    expect(computed.value("r_launch", future)).toEqual({ state: "updateRequired" });
    expect(computed.text("r_launch", future)).toBe(STATE_TEXT.updateRequired);
  });

  it("follows a self-relation, and reads a rollup two relations away", () => {
    const parent: Property = { ...base, id: id("parent"), name: "Parent", type: "relation", targetDatabaseId: "d_projects" };
    const data = projects({ extra: [parent], rollups: [rollup("sum", "sum")] });
    const through: Property = { ...base, id: id("through"), name: "Through", type: "rollup", relationPropertyId: parent.id, targetPropertyId: id("sum"), aggregate: "sum" };
    data.properties.push({ property: through, position: "b" });
    data.edges = { ...data.edges, r_empty: { [parent.id]: [{ id: "e_p", to: "r_launch" }] } };
    const computed = computeDatabase(data, PEOPLE);
    expect(computed.text("r_empty", parent)).toBe("Launch");
    expect(computed.text("r_empty", through)).toBe("8");
  });
});
