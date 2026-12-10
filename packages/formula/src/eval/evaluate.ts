import type { FormulaDefinition, Property } from "@workspace/schema";
import { parseFormula } from "../parser.ts";
import { references } from "../print.ts";
import { checkArity } from "../registry.ts";
import type { Node } from "../tree.ts";
import { AGGREGATE_FUNCTIONS, has, rollup } from "./aggregates.ts";
import { compareValues, type CompareOp } from "./compare.ts";
import { toText, UNCHARGED } from "./convert.ts";
import { createFuelMeter, FUEL_V1, type FuelCosts, type FuelKind, type FuelSink } from "./fuel.ts";
import { DATE_FUNCTIONS } from "./functions-date.ts";
import { LAZY_FUNCTIONS, LOGIC_FUNCTIONS } from "./functions-logic.ts";
import { MATH_FUNCTIONS } from "./functions-math.ts";
import { concatenate, TEXT_FUNCTIONS, type TextContext } from "./functions-text.ts";
import { decimalOf, snap } from "./number.ts";
import { arithmetic, negate, percent, type ArithmeticOp } from "./operators.ts";
import { codePointLength, nfc } from "./unicode.ts";
import { CellFuelExhausted, EMPTY, errorValue, isError, makeList, type Cell, type Scalar, type Value } from "./value.ts";
import { chargeSize, isStoredProperty, prepareMeteredReader, type MeteredReader, type StoredValue } from "./stored.ts";
import { WORK, type WorkCounter } from "./work.ts";
import { createZoneContext, type ZoneContext, type ZoneData } from "./zone.ts";

/** The evaluator (design sections 9 to 12). It does no I/O: everything it reads comes through its input. */

export type PropertyId = string;
export type CellKey = `${string}\u0000${PropertyId}`;
export type { StoredValue };

export type SchemaSnapshot = {
  databases: readonly { id: string; titlePropertyId: PropertyId; properties: readonly Property[] }[];
};

export type RowSource = {
  /** Readable rows only. */
  rowIds(databaseId: string): readonly string[];
  getValue(rowId: string, propertyId: PropertyId): StoredValue;
  /** Readable targets only, in stored order. */
  getEdges(rowId: string, relationId: PropertyId): readonly string[];
};

/**
 * What the server says about a formula or rollup property, from the whole workspace's schema (design sections 9a and
 * 12): whether it is in a cycle, too deep, or a rollup with a deleted piece; the language version it needs; and, for a
 * rollup, whether its target is date-typed. A database guest's evaluator takes these for the properties whose
 * dependencies reach a database the guest can't read, where its own schema can't decide them.
 */
export type GraphStatus = { state: "ok" | "cycle" | "depth" | "deleted"; effectiveVersion: number; dateTarget: boolean };

/** What a later pass needs to reuse this one. Treat it as opaque. */
export type EvaluationState = {
  readonly key: string;
  readonly cells: ReadonlyMap<CellKey, Cell>;
  /** Per property: definition rev, static state, parse result and date-targeting. A change dirties every cell. */
  readonly signatures: ReadonlyMap<PropertyId, string>;
  readonly nowUtcMs: number;
};

export type EvaluateInput = {
  schema: SchemaSnapshot;
  definitions: ReadonlyMap<PropertyId, FormulaDefinition>;
  rows: RowSource;
  readSet: { hash: string };
  principal: "member" | "databaseGuest" | "rowOnlyGuest";
  clock: { nowUtcMs: number };
  zone: ZoneData;
  maxLanguageVersion: number;
  /** `cellFuel` is fixed by the language version, so results match between clients. `passFuel` never changes a value. */
  budgets?: { passFuel?: number };
  previous?: EvaluationState;
  dirty?: readonly { rowId: string; propertyId: PropertyId }[];
  /** Required for a database guest: the server's status of every formula and rollup property (\`formulaGraphStatus\`). */
  graphStatus?: ReadonlyMap<PropertyId, GraphStatus>;
};

/** Read-only: the same map is kept in `state` for the next pass, and copying it every pass would cost the warm target. */
export type EvaluationResult = { cells: ReadonlyMap<CellKey, Cell>; state: EvaluationState };

/** Tests only, never exported from the package: a smaller `cellFuel` exhausts fuel cheaply, and `units` records charges. */
export type InternalOptions = {
  cellFuel: number;
  units?: Map<CellKey, Readonly<Record<FuelKind, number>>>;
  /** Work counted inside each evaluated cell, excluding per-pass setup. */
  work?: Map<CellKey, Readonly<Record<WorkCounter, number>>>;
  /** Edge visits the dirty checks may make this pass; normally fixed by the language version, smaller in tests. */
  checkEdges?: number;
  /** A candidate cost table, for calibration's acceptance checks before a table is frozen. */
  costs?: FuelCosts;
  /** Counts the edges this pass's dirty checks visit, for calibration: of one property's cells, or of all. */
  checkVisits?: { count: number; property?: string };
  /** Filled with each formula and rollup property's graph status, for \`formulaGraphStatus\`. */
  graph?: Map<PropertyId, GraphStatus>;
};

const workSince = (before: Readonly<Record<WorkCounter, number>>) =>
  Object.fromEntries((Object.keys(WORK) as WorkCounter[]).map((counter) => [counter, WORK[counter] - before[counter]])) as Record<WorkCounter, number>;

/** What a formula's functions see inside one cell: the zone, metered, and the cell's fuel. */
type CellContext = ZoneContext & TextContext & FuelSink;

export const cellKey = (rowId: string, propertyId: PropertyId): CellKey => `${rowId}\u0000${propertyId}`;

const MAX_DEPTH = 64;
const COSTS = FUEL_V1.costs;

type Info = { property: Property; databaseId: string };

/** A formula or rollup property, with what the static rules decided about it. */
type Computed = {
  id: PropertyId;
  databaseId: string;
  property: Property;
  definition: FormulaDefinition | undefined;
  tree: Node | null;
  /** `#NAME?` for source that doesn't parse or validate, `#REF!` for a rollup with a missing piece. */
  broken: Value | null;
  dependsOn: PropertyId[];
  /** Properties this one reads directly, for the dirty closure. */
  reads: PropertyId[];
  volatile: boolean;
  staticState: Cell | null;
  /** Whether its dirty check walks relation edges; a check that doesn't costs nothing from the check budget. */
  visitsEdges: boolean;
  /**
   * A database guest's rollup whose relation leads to a database outside their schema: one they can't read. It reads
   * no rows, raises nothing, and takes its date-targeting from the server's status (section 12).
   */
  outside: boolean;
  /** Whether its dependencies reach a database outside the schema, so only the server's status can decide its state. */
  open: boolean;
};

/** Higher wins when a cell reads several dependencies in a non-value state. */
const STATE_RANK: Record<"notAvailable" | "updateRequired" | "calculating", number> = { notAvailable: 3, updateRequired: 2, calculating: 1 };

const DATE_TYPED_CALLS = new Set(["DATE", "DATEVALUE", "DB.DATEONLY", "DB.DATETIME", "TODAY", "NOW", "EDATE", "EOMONTH"]);
const TRANSCENDENTAL = new Set(["EXP", "LN", "LOG", "LOG10"]);
const EXPONENT_GAP = new Set(["MOD", "CEILING", "FLOOR"]);

const binaryDigits = (n: number) => {
  let size = Math.abs(n);
  let digits = 1;
  while (size >= 2) {
    size = Math.floor(size / 2);
    digits++;
  }
  return digits;
};

const itemCount = (value: Value) => (typeof value === "object" && value.t === "list" ? value.items.length : 0);

function decimalExponent(value: Value): number | null {
  if (typeof value !== "number" || value === 0 || !Number.isFinite(value)) return null;
  return decimalOf(value).exponent + decimalOf(value).digits.length;
}

/** After removing parentheses and unary +, a reference. */
function isReferenceLike(node: Node | null): boolean {
  let current = node;
  while (current !== null && (current.k === "paren" || (current.k === "unary" && current.op === "+"))) current = current.arg;
  return current !== null && current.k === "ref";
}

const isPlainObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

export function evaluate(input: EvaluateInput): EvaluationResult {
  if (input.budgets !== undefined && !isPlainObject(input.budgets)) throw new RangeError("budgets must be an object");
  if (input.budgets !== undefined && Object.hasOwn(input.budgets, "cellFuel")) throw new RangeError("cellFuel is fixed by the language version");
  return evaluateInternal(input, { cellFuel: FUEL_V1.cellFuel });
}

const NO_ROWS: RowSource = { rowIds: () => [], getValue: () => null, getEdges: () => [] };
const NO_ZONE: ZoneData = { name: "UTC", tzdataVersion: "none", initialOffsetSec: 0, transitions: [] };

/**
 * Each formula and rollup property's graph status, from the whole workspace's schema and definitions: what a database
 * guest's evaluator can't decide from the databases it holds (section 12). The server computes it and syncs it to
 * guests. It reads no rows, so it costs the static analysis alone.
 */
export function formulaGraphStatus(schema: SchemaSnapshot, definitions: ReadonlyMap<PropertyId, FormulaDefinition>): Map<PropertyId, GraphStatus> {
  const graph = new Map<PropertyId, GraphStatus>();
  evaluateInternal(
    { schema, definitions, rows: NO_ROWS, readSet: { hash: "graph" }, principal: "member", clock: { nowUtcMs: 0 }, zone: NO_ZONE, maxLanguageVersion: Number.MAX_SAFE_INTEGER },
    { cellFuel: FUEL_V1.cellFuel, graph },
  );
  return graph;
}

export function evaluateInternal(input: EvaluateInput, options: InternalOptions): EvaluationResult {
  const cellFuel = options.cellFuel;
  if (input.budgets !== undefined && !isPlainObject(input.budgets)) throw new RangeError("budgets must be an object");
  const passFuel = input.budgets?.passFuel === undefined ? FUEL_V1.passFuel : input.budgets.passFuel;
  if (!Number.isSafeInteger(cellFuel) || cellFuel <= 0) throw new RangeError("cellFuel must be a positive whole number");
  if (!Number.isSafeInteger(passFuel) || passFuel <= 0) throw new RangeError("passFuel must be a positive whole number");
  const properties = new Map<PropertyId, Info>();
  const titles = new Map<string, PropertyId>();
  for (const database of input.schema.databases) {
    titles.set(database.id, database.titlePropertyId);
    for (const property of database.properties) properties.set(property.id, { property, databaseId: database.id });
  }
  const live = (id: PropertyId) => {
    const info = properties.get(id);
    return info !== undefined && info.property.deletedAt === null ? info : undefined;
  };
  const isComputed = (id: PropertyId) => {
    const info = live(id);
    return info !== undefined && (info.property.type === "formula" || info.property.type === "rollup");
  };
  const titleOf = (databaseId: string) => titles.get(databaseId);

  const cells = new Map<CellKey, Cell>();
  const computedIds = [...properties.values()]
    .filter((info) => info.property.deletedAt === null && (info.property.type === "formula" || info.property.type === "rollup"))
    .map((info) => info.property.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const signatures = new Map<PropertyId, string>();
  const key = JSON.stringify([input.readSet.hash, input.principal, input.maxLanguageVersion, input.zone.name, input.zone.tzdataVersion, cellFuel, passFuel, input.schema]);
  const finish = (): EvaluationResult => ({ cells, state: { key, cells, signatures, nowUtcMs: input.clock.nowUtcMs } });

  // Validated for every principal, so a bad zone or clock never passes unnoticed.
  const zone: ZoneContext = createZoneContext(input.zone, input.clock.nowUtcMs);
  if (input.principal === "rowOnlyGuest") {
    for (const id of computedIds) for (const rowId of input.rows.rowIds(live(id)!.databaseId)) cells.set(cellKey(rowId, id), { kind: "notAvailable" });
    return finish();
  }
  const guest = input.principal === "databaseGuest";
  if (!guest && input.principal !== "member") throw new RangeError("principal must be member, databaseGuest or rowOnlyGuest");
  if (guest && input.graphStatus === undefined) throw new RangeError("a database guest needs the server's graph status");
  const status = (id: PropertyId) => (guest ? input.graphStatus!.get(id) : undefined);

  // ---- Static analysis: parse, dependencies, cycles, depth, order. ----

  const computed = new Map<PropertyId, Computed>();
  /** String literals, normalized once per pass rather than on every evaluation. */
  const literals = new Map<Node, string>();
  const collectLiterals = (node: Node | null): void => {
    if (node === null) return;
    switch (node.k) {
      case "string":
        literals.set(node, nfc(node.value, UNCHARGED));
        return;
      case "binary":
        collectLiterals(node.left);
        collectLiterals(node.right);
        return;
      case "unary":
      case "percent":
      case "paren":
        collectLiterals(node.arg);
        return;
      case "call":
        node.args.forEach(collectLiterals);
        return;
      default:
        return;
    }
  };
  /** Reading a relation reads its target database's title. */
  const titleEdge = (relation: Extract<Property, { type: "relation" }>): PropertyId[] => {
    const title = titleOf(relation.targetDatabaseId);
    return title !== undefined && isComputed(title) ? [title] : [];
  };
  for (const id of computedIds) {
    const { property, databaseId } = live(id)!;
    const entry: Computed = { id, databaseId, property, definition: undefined, tree: null, broken: null, dependsOn: [], reads: [], volatile: false, staticState: null, visitsEdges: false, outside: false, open: false };
    if (property.type === "formula") {
      entry.definition = input.definitions.get(id);
      if (entry.definition !== undefined && entry.definition.source !== "") {
        const parsed = parseFormula(entry.definition.source);
        if (!parsed.ok || checkArity(parsed.tree, entry.definition.languageVersion).length > 0) {
          entry.broken = errorValue("#NAME?");
        } else {
          entry.tree = parsed.tree;
          collectLiterals(parsed.tree);
          for (const ref of references(parsed.tree)) {
            if (ref.by !== "id" || live(ref.key)?.databaseId !== databaseId) continue;
            entry.reads.push(ref.key);
            const read = live(ref.key)?.property;
            if (isComputed(ref.key)) entry.dependsOn.push(ref.key);
            else if (read?.type === "relation") {
              entry.dependsOn.push(...titleEdge(read));
              // Its targets' titles are in a database the guest can't read.
              if (guest && titleOf(read.targetDatabaseId) === undefined) entry.open = true;
            }
          }
        }
      }
    } else if (property.type === "rollup") {
      const relation = live(property.relationPropertyId);
      const target = live(property.targetPropertyId);
      if (guest && relation?.property.type === "relation" && titleOf(relation.property.targetDatabaseId) === undefined) {
        // Its target is in a database the guest can't read: the server says whether that piece was deleted.
        entry.outside = true;
        entry.open = true;
        if (status(id)?.state === "deleted") entry.broken = errorValue("#REF!", "deleted");
        else entry.reads.push(property.relationPropertyId);
      } else if (relation === undefined || relation.property.type !== "relation" || target === undefined || target.databaseId !== relation.property.targetDatabaseId) {
        entry.broken = errorValue("#REF!", "deleted");
      } else {
        entry.reads.push(property.relationPropertyId, property.targetPropertyId);
        if (property.aggregate !== "count") {
          if (isComputed(property.targetPropertyId)) entry.dependsOn.push(property.targetPropertyId);
          else if (target.property.type === "relation") entry.dependsOn.push(...titleEdge(target.property));
        }
      }
    }
    entry.dependsOn = [...new Set(entry.dependsOn)].sort();
    entry.reads = [...new Set(entry.reads)];
    entry.visitsEdges = property.type === "rollup" || entry.reads.some((read) => live(read)?.property.type === "relation");
    computed.set(id, entry);
  }

  // Tarjan's strongly connected components, iteratively, so deep graphs can't overflow the stack.
  const index = new Map<PropertyId, number>();
  const low = new Map<PropertyId, number>();
  const onStack = new Set<PropertyId>();
  const stack: PropertyId[] = [];
  const componentOf = new Map<PropertyId, number>();
  const components: PropertyId[][] = [];
  let counter = 0;
  for (const root of computedIds) {
    if (index.has(root)) continue;
    const work: [PropertyId, number][] = [[root, 0]];
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const [node, next] = frame;
      if (next === 0) {
        index.set(node, counter);
        low.set(node, counter);
        counter++;
        stack.push(node);
        onStack.add(node);
      }
      const deps = computed.get(node)!.dependsOn;
      if (next < deps.length) {
        frame[1] = next + 1;
        const dep = deps[next]!;
        if (!index.has(dep)) work.push([dep, 0]);
        else if (onStack.has(dep)) low.set(node, Math.min(low.get(node)!, index.get(dep)!));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1]![0];
        low.set(parent, Math.min(low.get(parent)!, low.get(node)!));
      }
      if (low.get(node) === index.get(node)) {
        const members: PropertyId[] = [];
        let member: PropertyId;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          componentOf.set(member, components.length);
          members.push(member);
        } while (member !== node);
        components.push(members.sort());
      }
    }
  }
  const inCycle = (id: PropertyId) => {
    const members = components[componentOf.get(id)!]!;
    return members.length > 1 || computed.get(id)!.dependsOn.includes(id);
  };

  // Tarjan emits components in reverse topological order, so each one's dependencies are already done.
  const depth = new Map<number, number>();
  components.forEach((members, component) => {
    let deepest = 0;
    for (const member of members) {
      for (const dep of computed.get(member)!.dependsOn) {
        const other = componentOf.get(dep)!;
        if (other !== component) deepest = Math.max(deepest, depth.get(other)!);
      }
    }
    depth.set(component, deepest + 1);
  });

  // Kahn's algorithm on the condensed graph, smallest property id first.
  const remaining = components.map(() => 0);
  const dependents = components.map(() => new Set<number>());
  components.forEach((members, component) => {
    const deps = new Set<number>();
    for (const member of members) for (const dep of computed.get(member)!.dependsOn) if (componentOf.get(dep) !== component) deps.add(componentOf.get(dep)!);
    remaining[component] = deps.size;
    for (const dep of deps) dependents[dep]!.add(component);
  });
  const ready = components.map((_, component) => component).filter((component) => remaining[component] === 0);
  const order: PropertyId[] = [];
  const byFirstId = (a: number, b: number) => (components[a]![0]! < components[b]![0]! ? -1 : 1);
  while (ready.length > 0) {
    ready.sort(byFirstId);
    const component = ready.shift()!;
    order.push(...components[component]!);
    for (const dependent of dependents[component]!) {
      remaining[dependent] = remaining[dependent]! - 1;
      if (remaining[dependent] === 0) ready.push(dependent);
    }
  }

  // Volatility is transitive; dependencies come first in `order`.
  const callsClock = (node: Node | null): boolean => {
    if (node === null) return false;
    switch (node.k) {
      case "call":
        return node.name === "NOW" || node.name === "TODAY" || node.args.some(callsClock);
      case "binary":
        return callsClock(node.left) || callsClock(node.right);
      case "unary":
      case "percent":
      case "paren":
        return callsClock(node.arg);
      default:
        return false;
    }
  };
  for (const id of order) {
    const entry = computed.get(id)!;
    entry.volatile = callsClock(entry.tree) || entry.dependsOn.some((dep) => dep !== id && computed.get(dep)!.volatile);
  }

  // A guest's property is open when it reads, directly or through others, a database outside their schema.
  for (const id of order) {
    const entry = computed.get(id)!;
    entry.open ||= entry.dependsOn.some((dep) => dep !== id && computed.get(dep)!.open);
  }

  // Cell states fixed for the whole property, in precedence order. For a guest's open property the schema here is
  // partial, so the server's status adds what it can't see: a cycle or depth through an unreadable database. A
  // status not yet received leaves the property calculating.
  for (const id of order) {
    const entry = computed.get(id)!;
    const server = entry.open ? status(id) : undefined;
    const version = Math.max(entry.definition?.languageVersion ?? 1, server?.effectiveVersion ?? 1);
    if (version > input.maxLanguageVersion) entry.staticState = { kind: "updateRequired" };
    else if (inCycle(id) || server?.state === "cycle") entry.staticState = { kind: "error", error: "#REF!", reason: "cycle", fuel: 0 };
    else if (depth.get(componentOf.get(id)!)! > MAX_DEPTH || server?.state === "depth") entry.staticState = { kind: "error", error: "#REF!", reason: "depth", fuel: 0 };
    else if (entry.definition?.disabled === true) entry.staticState = { kind: "error", error: "#N/A", reason: "disabled", fuel: 0 };
    else if (entry.property.type === "formula" && entry.definition === undefined) entry.staticState = { kind: "calculating" };
    else if (entry.open && server === undefined) entry.staticState = { kind: "calculating" };
  }

  // ---- Dates and rollup targets. ----

  const dateTypedMemo = new Map<PropertyId, boolean>();
  const isDateTypedProperty = (id: PropertyId): boolean => {
    if (dateTypedMemo.has(id)) return dateTypedMemo.get(id)!;
    dateTypedMemo.set(id, false);
    const info = live(id);
    let result = false;
    if (info?.property.type === "date") result = true;
    else if (info?.property.type === "formula") result = isDateTyped(computed.get(id)?.tree ?? null);
    else if (info?.property.type === "rollup") result = isDateTargeted(info.property);
    dateTypedMemo.set(id, result);
    return result;
  };
  const isDateTargeted = (property: Property): boolean =>
    property.type === "rollup" &&
    (property.aggregate === "min" || property.aggregate === "max" || property.aggregate === "showAll") &&
    (computed.get(property.id)?.outside === true ? status(property.id)?.dateTarget === true : isDateTypedProperty(property.targetPropertyId));
  function isDateTyped(node: Node | null): boolean {
    if (node === null) return false;
    switch (node.k) {
      case "paren":
        return isDateTyped(node.arg);
      case "unary":
        return node.op === "+" && isDateTyped(node.arg);
      case "ref":
        return node.by === "id" && isDateTypedProperty(node.key);
      case "binary":
        if (node.op === "+") return isDateTyped(node.left) !== isDateTyped(node.right);
        return node.op === "-" && isDateTyped(node.left) && !isDateTyped(node.right);
      case "call": {
        if (DATE_TYPED_CALLS.has(node.name)) return true;
        const branches = node.name === "IF" ? (node.args.length === 3 ? node.args.slice(1) : null) : node.name === "CHOOSE" ? node.args.slice(1) : node.name === "IFERROR" || node.name === "IFNA" || node.name === "MIN" || node.name === "MAX" ? node.args : null;
        return branches !== null && branches.length > 0 && branches.every(isDateTyped);
      }
      default:
        return false;
    }
  }

  for (const id of computedIds) {
    const entry = computed.get(id)!;
    const dated = entry.property.type === "rollup" ? isDateTargeted(entry.property) : null;
    signatures.set(id, JSON.stringify([entry.definition?.rev ?? -1, entry.staticState, entry.broken, dated]));
    if (options.graph !== undefined) {
      const reason = entry.staticState?.kind === "error" ? entry.staticState.reason : entry.broken !== null && isError(entry.broken) ? entry.broken.reason : undefined;
      const state = reason === "cycle" || reason === "depth" || reason === "deleted" ? reason : "ok";
      options.graph.set(id, { state, effectiveVersion: entry.definition?.languageVersion ?? 1, dateTarget: dated === true });
    }
  }

  // ---- Incremental reuse. ----

  const previous = input.previous !== undefined && input.previous.key === key ? input.previous : undefined;
  const dirtyStored = new Set<CellKey>((previous === undefined ? [] : (input.dirty ?? [])).map((cell) => cellKey(cell.rowId, cell.propertyId)));
  const freshCells = new Set<CellKey>();
  const clockChanged = previous !== undefined && previous.nowUtcMs !== input.clock.nowUtcMs;

  /** Thrown when the pass's check budget runs out partway through a dirty check. */
  const CHECK_EXHAUSTED = Symbol("check budget exhausted");
  /**
   * The dirty check is outside cell fuel, as section 9a requires, but bounded per pass: each edge it visits draws one
   * `edgeCheck` from a budget of the language's default `passFuel` divided by that cost. It doesn't shrink with a
   * caller's smaller `passFuel`, which only spreads evaluation over passes.
   */
  let checkBudget = options.checkEdges ?? Math.floor(FUEL_V1.passFuel / COSTS.edgeCheck);
  /** The property whose cell is being checked, for `checkVisits`. */
  let checking = "";
  const checkedEdges = (row: string, relationId: PropertyId): readonly string[] => {
    const targets = input.rows.getEdges(row, relationId);
    checkBudget -= targets.length;
    if (options.checkVisits !== undefined && (options.checkVisits.property === undefined || options.checkVisits.property === checking)) options.checkVisits.count += targets.length;
    if (checkBudget < 0) throw CHECK_EXHAUSTED;
    return targets;
  };

  const isDirty = (entry: Computed, rowId: string): boolean => {
    if (previous === undefined) return true;
    const prior = previous.cells.get(cellKey(rowId, entry.id));
    if (prior === undefined || prior.kind === "calculating") return true;
    if (previous.signatures.get(entry.id) !== signatures.get(entry.id)) return true;
    if (entry.volatile && clockChanged) return true;
    const readDirty = (row: string, id: PropertyId) => dirtyStored.has(cellKey(row, id)) || freshCells.has(cellKey(row, id));
    const valueDirty = (row: string, id: PropertyId) => {
      if (readDirty(row, id)) return true;
      const relation = live(id)?.property;
      if (relation?.type !== "relation") return false;
      const title = titleOf(relation.targetDatabaseId);
      return title !== undefined && checkedEdges(row, id).some((target) => readDirty(target, title));
    };
    if (entry.property.type === "rollup") {
      const relationId = entry.property.relationPropertyId;
      const targetId = entry.property.targetPropertyId;
      return readDirty(rowId, relationId) || checkedEdges(rowId, relationId).some((related) => valueDirty(related, targetId));
    }
    return entry.reads.some((id) => valueDirty(rowId, id));
  };

  // ---- Reading values. ----

  const statesRead: { rank: number; cell: Cell | null }[] = [];
  const noteState = (cell: Cell) => {
    const frame = statesRead[statesRead.length - 1]!;
    const rank = STATE_RANK[cell.kind as keyof typeof STATE_RANK];
    if (frame.cell === null || rank > frame.rank) {
      frame.rank = rank;
      frame.cell = cell;
    }
  };
  const fromCell = (cell: Cell | undefined): Value => {
    if (cell === undefined) return EMPTY;
    if (cell.kind === "value") return cell.value;
    if (cell.kind === "error") return errorValue(cell.error, cell.reason);
    noteState(cell);
    return EMPTY;
  };

  /** Each stored property's reader, prepared once per pass as setup, never inside a cell. */
  const readers = new Map<PropertyId, MeteredReader>();
  for (const { property } of properties.values()) if (property.deletedAt === null && isStoredProperty(property)) readers.set(property.id, prepareMeteredReader(property));

  /** A property's value on a row, as a formula sees it. A relation charges each edge and title before reading it. */
  function readProperty(rowId: string, id: PropertyId, cx: CellContext): Value {
    const info = live(id);
    if (info === undefined) return errorValue("#REF!", "deleted");
    const property = info.property;
    if (property.type === "formula" || property.type === "rollup") return fromCell(cells.get(cellKey(rowId, id)));
    if (property.type === "relation") {
      // A relation used as a title isn't followed: reading it would walk relations without end.
      const title = titleOf(property.targetDatabaseId);
      const readsTitle = title !== undefined && live(title) !== undefined && live(title)!.property.type !== "relation";
      const items: Scalar[] = [];
      let firstError: Value | null = null;
      // Every target is read, even after an Error, so a state on any of them is noted whatever the order.
      for (const target of input.rows.getEdges(rowId, id)) {
        cx.charge("relationEdge", 1);
        WORK.edges++;
        const value = readsTitle ? readProperty(target, title, cx) : EMPTY;
        chargeSize([value], cx, "converted");
        const text = toText(value, cx);
        if (typeof text !== "string") firstError ??= text;
        else if (text !== "") items.push(text);
      }
      return firstError ?? makeList(items);
    }
    return readers.get(id)!(input.rows.getValue(rowId, id), cx);
  }

  // ---- Evaluating a formula tree. ----

  function evaluateTree(tree: Node, databaseId: string, rowId: string, cx: CellContext): Value {
    const visit = (node: Node | null): Value => {
      if (node === null) return EMPTY;
      cx.charge("node", 1);
      switch (node.k) {
        case "number":
          return node.value;
        case "string":
          // Every literal in a tree is normalized at setup.
          return literals.get(node)!;
        case "logical":
          return node.value;
        case "error":
          return errorValue(node.code);
        case "ref":
          if (node.by !== "id") return errorValue("#NAME?");
          cx.charge("propertyRead", 1);
          // Stored source only names its own database's properties; anything else reads as deleted.
          if (live(node.key)?.databaseId !== databaseId) return errorValue("#REF!", "deleted");
          return readProperty(rowId, node.key, cx);
        case "paren":
          return visit(node.arg);
        case "unary": {
          const value = visit(node.arg);
          if (node.op === "+") return value;
          chargeSize([value], cx);
          cx.charge("arithmetic", 1);
          return negate(value);
        }
        case "percent": {
          const value = visit(node.arg);
          chargeSize([value], cx);
          cx.charge("arithmetic", 1);
          return percent(value);
        }
        case "binary":
          return binary(node.op, visit(node.left), visit(node.right));
        case "call":
          return call(node);
      }
    };

    const binary = (op: string, left: Value, right: Value): Value => {
      chargeSize([left, right], cx, op === "&" ? "converted" : "walked");
      if (op === "&") return concatenate([left, right], cx);
      if (op === "=" || op === "<>" || op === "<" || op === ">" || op === "<=" || op === ">=") {
        cx.charge("comparison", 1);
        return compareValues(op as CompareOp, left, right, cx);
      }
      cx.charge("arithmetic", 1);
      if ((op === "+" || op === "-") && ((typeof left === "number" && !Number.isSafeInteger(left)) || (typeof right === "number" && !Number.isSafeInteger(right)))) cx.charge("nonIntegerAdd", 1);
      if (op === "^" && typeof right === "number") chargePower(right);
      return arithmetic(op as ArithmeticOp, left, right, cx);
    };

    const chargePower = (exponent: number) => {
      const whole = snap(exponent);
      if (whole === Math.floor(whole) && Number.isFinite(whole)) cx.charge("wholePowerDigit", binaryDigits(whole));
      else cx.charge("transcendental", 1);
    };

    const call = (node: Extract<Node, { k: "call" }>): Value => {
      const name = node.name;
      const lazy = LAZY_FUNCTIONS.get(name);
      // Lazy functions pass values through without walking them, so they pay nothing for size.
      if (lazy !== undefined) return lazy(node.args.map((arg) => () => visit(arg)));
      const args = node.args.map(visit);
      // SEARCH charges its own text work; every other eager function pays here for its arguments' size, and text
      // functions and DATEVALUE for the text their arguments become.
      chargeSize(args, cx, name === "SEARCH" ? "none" : TEXT_FUNCTIONS.has(name) || name === "DATEVALUE" ? "converted" : "walked");
      const aggregate = AGGREGATE_FUNCTIONS.get(name);
      if (aggregate !== undefined) return aggregate(args.map((value, i) => ({ value, referenceLike: isReferenceLike(node.args[i]!) })), cx);
      if (name === "DB.HAS") return has(args[0]!, args[1]!, cx);
      const logic = LOGIC_FUNCTIONS.get(name);
      if (logic !== undefined) return logic(args);
      const text = TEXT_FUNCTIONS.get(name);
      // REPT and SUBSTITUTE also pay for their output, and SEARCH for its own work, inside the call.
      if (text !== undefined) return text(args, cx);
      const date = DATE_FUNCTIONS.get(name);
      if (date !== undefined) {
        // Zone lookups are charged by the context, wherever they happen.
        cx.charge("dateField", 1);
        return date(args, cx);
      }
      const math = MATH_FUNCTIONS.get(name)!;
      if (TRANSCENDENTAL.has(name)) cx.charge("transcendental", 1);
      else if (name === "POWER" && typeof args[1] === "number") chargePower(args[1]);
      else if (EXPONENT_GAP.has(name)) {
        const a = decimalExponent(args[0] ?? EMPTY);
        const b = decimalExponent(args[1] ?? EMPTY);
        cx.charge("arithmetic", 1);
        const steps = a === null || b === null ? 0 : Math.floor(Math.abs(a - b) / 16);
        if (steps > 0) cx.charge("exponentStep", steps);
      } else cx.charge("arithmetic", 1);
      return math(args);
    };

    return visit(tree);
  }

  // ---- The pass. ----

  let passTotal = 0;
  /** Row ids in UTF-16 order, sorted once per database. */
  const sortedRows = new Map<string, readonly string[]>();
  const rowsOf = (databaseId: string) => {
    let rows = sortedRows.get(databaseId);
    if (rows === undefined) {
      rows = [...input.rows.rowIds(databaseId)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      sortedRows.set(databaseId, rows);
    }
    return rows;
  };
  const CALCULATING: Cell = { kind: "calculating" };
  for (const id of order) {
    const entry = computed.get(id)!;
    for (const rowId of rowsOf(entry.databaseId)) {
      const key = cellKey(rowId, id);
      // Static states outrank `calculating`, so they are written whatever the budgets.
      if (entry.staticState !== null) {
        cells.set(key, entry.staticState);
        // A static state that differs from last pass is a change its readers must see.
        if (previous === undefined || previous.signatures.get(id) !== signatures.get(id) || !previous.cells.has(key)) freshCells.add(key);
        continue;
      }
      // A cell with nothing to reuse is dirty without a check, so it never waits on the check budget, and a cell an
      // earlier pass left calculating is always recomputed by the next one.
      const prior = previous?.cells.get(key);
      let dirty: boolean;
      try {
        if (prior === undefined || prior.kind === "calculating") dirty = true;
        else if (checkBudget <= 0 && entry.visitsEdges) throw CHECK_EXHAUSTED;
        else {
          checking = entry.id;
          dirty = isDirty(entry, rowId);
        }
      } catch (error) {
        if (error !== CHECK_EXHAUSTED) throw error;
        checkBudget = 0;
        cells.set(key, CALCULATING);
        freshCells.add(key);
        continue;
      }
      if (!dirty) {
        cells.set(key, previous!.cells.get(key)!);
        continue;
      }
      freshCells.add(key);
      if (passTotal >= passFuel) {
        cells.set(key, CALCULATING);
        continue;
      }
      cells.set(key, evaluateCell(entry, rowId, key));
    }
  }
  return finish();

  function evaluateCell(entry: Computed, rowId: string, key: CellKey): Cell {
    const meter = createFuelMeter(cellFuel, options.costs);
    const lookup = () => meter.charge("zoneLookup", 1);
    const cx: CellContext = {
      promote: (days) => (lookup(), zone.promote(days)),
      offsetSeconds: (ms) => (lookup(), zone.offsetSeconds(ms)),
      resolveLocal: (ms) => (lookup(), zone.resolveLocal(ms)),
      nowUtcMs: zone.nowUtcMs,
      charge: meter.charge,
      chargeText: meter.chargeText,
      chargeSearch: meter.chargeSearch,
      chargeComplex: meter.chargeComplex,
    };
    statesRead.push({ rank: 0, cell: null });
    const before = options.work === undefined ? null : { ...WORK };
    const record = () => {
      options.units?.set(key, { ...meter.units });
      if (before !== null) options.work!.set(key, workSince(before));
    };
    let value: Value;
    try {
      meter.charge("cell", 1);
      value = entry.broken ?? (entry.property.type === "rollup" ? evaluateRollup(entry.property, rowId, cx) : entry.tree === null ? EMPTY : evaluateTree(entry.tree, entry.databaseId, rowId, cx));
    } catch (error) {
      if (!(error instanceof CellFuelExhausted)) throw error;
      record();
      // The crossing charge's work never ran, so the pass gains at most `cellFuel` from an abort.
      passTotal += Math.min(error.total, cellFuel);
      // A non-value state already read outranks evaluation, and so outranks running out of fuel.
      return statesRead.pop()!.cell ?? { kind: "error", error: "#NUM!", reason: "fuel", fuel: error.total };
    }
    record();
    const state = statesRead.pop()!.cell;
    passTotal += meter.total;
    if (state !== null) return state;
    if (isError(value)) return value.reason === undefined ? { kind: "error", error: value.code, fuel: meter.total } : { kind: "error", error: value.code, reason: value.reason, fuel: meter.total };
    return { kind: "value", value, fuel: meter.total };
  }

  /** Each related row is charged before it is read, and each List it brings is charged by its items. */
  function evaluateRollup(property: Extract<Property, { type: "rollup" }>, rowId: string, cx: CellContext): Value {
    // Rows a guest can't read are omitted, and raise nothing: no edges to them reach the guest anyway.
    const related = computed.get(property.id)!.outside ? [] : input.rows.getEdges(rowId, property.relationPropertyId);
    if (property.aggregate === "count") {
      cx.charge("rollupRow", related.length);
      return related.length;
    }
    const values: Value[] = [];
    for (const target of related) {
      cx.charge("rollupRow", 1);
      WORK.edges++;
      const value = readProperty(target, property.targetPropertyId, cx);
      chargeSize([value], cx, "none");
      values.push(value);
    }
    return rollup(property.aggregate, values, isDateTargeted(property), cx);
  }
}
