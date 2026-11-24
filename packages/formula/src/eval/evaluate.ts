import type { FormulaDefinition, Property } from "@workspace/schema";
import { parseFormula } from "../parser.ts";
import { references } from "../print.ts";
import { checkArity } from "../registry.ts";
import type { Node } from "../tree.ts";
import { AGGREGATE_FUNCTIONS, has, rollup } from "./aggregates.ts";
import { compareValues, type CompareOp } from "./compare.ts";
import { toText } from "./convert.ts";
import { decodeDay, decodeInstant } from "./filter.ts";
import { createFuelMeter, FUEL_V1, textFuel, type FuelSink } from "./fuel.ts";
import { DATE_FUNCTIONS } from "./functions-date.ts";
import { LAZY_FUNCTIONS, LOGIC_FUNCTIONS } from "./functions-logic.ts";
import { MATH_FUNCTIONS } from "./functions-math.ts";
import { concatenate, TEXT_FUNCTIONS, type TextContext } from "./functions-text.ts";
import { decimalOf, snap } from "./number.ts";
import { arithmetic, negate, percent, type ArithmeticOp } from "./operators.ts";
import { codePointLength, nfc } from "./unicode.ts";
import { CellFuelExhausted, DATE_EMPTY, EMPTY, errorValue, isError, makeList, type Cell, type Scalar, type Value } from "./value.ts";
import { createZoneContext, type ZoneContext, type ZoneData } from "./zone.ts";

/** The evaluator (design sections 9 to 12). It does no I/O: everything it reads comes through its input. */

export type PropertyId = string;
export type CellKey = `${string}\u0000${PropertyId}`;
export type StoredValue = null | string | number | boolean | readonly string[];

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
  budgets: { cellFuel: number; passFuel: number };
  previous?: EvaluationState;
  dirty?: readonly { rowId: string; propertyId: PropertyId }[];
};

export type EvaluationResult = { cells: Map<CellKey, Cell>; state: EvaluationState };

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

function textSize(value: Value): number {
  if (typeof value === "string") return codePointLength(value);
  if (typeof value === "object" && value.t === "list") return value.items.reduce((sum: number, item) => sum + textSize(item) + 2, 0);
  return 0;
}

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

export function evaluate(input: EvaluateInput): EvaluationResult {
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
  const key = JSON.stringify([input.readSet.hash, input.principal, input.maxLanguageVersion, input.zone.name, input.zone.tzdataVersion, input.budgets, input.schema]);
  const finish = (): EvaluationResult => ({ cells, state: { key, cells, signatures, nowUtcMs: input.clock.nowUtcMs } });

  if (input.principal === "rowOnlyGuest") {
    for (const id of computedIds) for (const rowId of input.rows.rowIds(live(id)!.databaseId)) cells.set(cellKey(rowId, id), { kind: "notAvailable" });
    return finish();
  }
  if (input.principal !== "member") throw new RangeError("database guests arrive in M3c, with server graph status");

  const zone: ZoneContext = createZoneContext(input.zone, input.clock.nowUtcMs);

  // ---- Static analysis: parse, dependencies, cycles, depth, order. ----

  const computed = new Map<PropertyId, Computed>();
  /** Reading a relation reads its target database's title. */
  const titleEdge = (relation: Extract<Property, { type: "relation" }>): PropertyId[] => {
    const title = titleOf(relation.targetDatabaseId);
    return title !== undefined && isComputed(title) ? [title] : [];
  };
  for (const id of computedIds) {
    const { property, databaseId } = live(id)!;
    const entry: Computed = { id, databaseId, property, definition: undefined, tree: null, broken: null, dependsOn: [], reads: [], volatile: false, staticState: null };
    if (property.type === "formula") {
      entry.definition = input.definitions.get(id);
      if (entry.definition !== undefined && entry.definition.source !== "") {
        const parsed = parseFormula(entry.definition.source);
        if (!parsed.ok || checkArity(parsed.tree, entry.definition.languageVersion).length > 0) {
          entry.broken = errorValue("#NAME?");
        } else {
          entry.tree = parsed.tree;
          for (const ref of references(parsed.tree)) {
            if (ref.by !== "id" || live(ref.key)?.databaseId !== databaseId) continue;
            entry.reads.push(ref.key);
            const read = live(ref.key)?.property;
            if (isComputed(ref.key)) entry.dependsOn.push(ref.key);
            else if (read?.type === "relation") entry.dependsOn.push(...titleEdge(read));
          }
        }
      }
    } else if (property.type === "rollup") {
      const relation = live(property.relationPropertyId);
      const target = live(property.targetPropertyId);
      if (relation === undefined || relation.property.type !== "relation" || target === undefined || target.databaseId !== relation.property.targetDatabaseId) {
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

  // Cell states fixed for the whole property, in precedence order.
  for (const id of order) {
    const entry = computed.get(id)!;
    const version = entry.definition?.languageVersion ?? 1;
    if (version > input.maxLanguageVersion) entry.staticState = { kind: "updateRequired" };
    else if (inCycle(id)) entry.staticState = { kind: "error", error: "#REF!", reason: "cycle", fuel: 0 };
    else if (depth.get(componentOf.get(id)!)! > MAX_DEPTH) entry.staticState = { kind: "error", error: "#REF!", reason: "depth", fuel: 0 };
    else if (entry.definition?.disabled === true) entry.staticState = { kind: "error", error: "#N/A", reason: "disabled", fuel: 0 };
    else if (entry.property.type === "formula" && entry.definition === undefined) entry.staticState = { kind: "calculating" };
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
    property.type === "rollup" && (property.aggregate === "min" || property.aggregate === "max" || property.aggregate === "showAll") && isDateTypedProperty(property.targetPropertyId);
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
  }

  // ---- Incremental reuse. ----

  const previous = input.previous !== undefined && input.previous.key === key ? input.previous : undefined;
  const dirtyStored = new Set<CellKey>((previous === undefined ? [] : (input.dirty ?? [])).map((cell) => cellKey(cell.rowId, cell.propertyId)));
  const freshCells = new Set<CellKey>();
  const clockChanged = previous !== undefined && previous.nowUtcMs !== input.clock.nowUtcMs;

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
      return title !== undefined && input.rows.getEdges(row, id).some((target) => readDirty(target, title));
    };
    if (entry.property.type === "rollup") {
      const relationId = entry.property.relationPropertyId;
      const targetId = entry.property.targetPropertyId;
      return readDirty(rowId, relationId) || input.rows.getEdges(rowId, relationId).some((related) => valueDirty(related, targetId));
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

  type StoredProperty = Exclude<Property, { type: "formula" | "rollup" | "relation" }>;
  /** Each select property's option names by id, normalized once per pass. */
  const optionMaps = new Map<PropertyId, Map<string, string>>();
  const optionsOf = (property: Extract<Property, { type: "select" | "multiSelect" }>) => {
    let names = optionMaps.get(property.id);
    if (names === undefined) {
      names = new Map();
      for (const option of property.options) if (!names.has(option.id)) names.set(option.id, nfc(option.name));
      optionMaps.set(property.id, names);
    }
    return names;
  };

  /** A stored value, charged by size before any work that grows with it. */
  function readStored(rowId: string, property: StoredProperty, charge: (units: number) => void): Value {
    const raw = input.rows.getValue(rowId, property.id);
    switch (property.type) {
      case "text":
      case "url":
        if (raw === null || raw === "") return EMPTY;
        if (typeof raw !== "string") return errorValue("#VALUE!");
        charge(textFuel(codePointLength(raw), COSTS.textPer16CodePoints));
        return nfc(raw);
      case "number":
        if (raw === null) return EMPTY;
        return typeof raw === "number" && Number.isFinite(raw) ? (raw === 0 ? 0 : raw) : errorValue("#VALUE!");
      case "checkbox":
        return raw === true;
      case "date": {
        if (raw === null) return DATE_EMPTY;
        const decoded = typeof raw === "string" ? (decodeDay(raw) ?? decodeInstant(raw)) : null;
        return decoded ?? errorValue("#VALUE!");
      }
      case "select":
        if (raw === null) return EMPTY;
        return (typeof raw === "string" ? optionsOf(property).get(raw) : undefined) ?? EMPTY;
      case "multiSelect": {
        if (raw === null) return EMPTY;
        if (!Array.isArray(raw)) return errorValue("#VALUE!");
        charge(COSTS.listItem * raw.length);
        const options = optionsOf(property);
        const names: Scalar[] = [];
        for (const id of raw) {
          const name = options.get(id);
          if (name !== undefined) names.push(name);
        }
        return makeList(names);
      }
      case "person": {
        if (raw === null) return EMPTY;
        if (!Array.isArray(raw) || !raw.every((name) => typeof name === "string")) return errorValue("#VALUE!");
        charge(COSTS.listItem * raw.length + textFuel(raw.reduce((sum, name) => sum + codePointLength(name), 0), COSTS.textPer16CodePoints));
        return makeList(raw.map((name) => nfc(name)));
      }
    }
  }

  /** A property's value on a row, as a formula sees it. `charge` pays for each relation edge. */
  function readProperty(rowId: string, id: PropertyId, charge: (units: number) => void): Value {
    const info = live(id);
    if (info === undefined) return errorValue("#REF!", "deleted");
    const property = info.property;
    if (property.type === "formula" || property.type === "rollup") return fromCell(cells.get(cellKey(rowId, id)));
    if (property.type === "relation") {
      const targets = input.rows.getEdges(rowId, id);
      charge(COSTS.relationEdge * targets.length);
      // A relation used as a title isn't followed: reading it would walk relations without end.
      const title = titleOf(property.targetDatabaseId);
      const readsTitle = title !== undefined && live(title) !== undefined && live(title)!.property.type !== "relation";
      const items: Scalar[] = [];
      let firstError: Value | null = null;
      // Every target is read, even after an Error, so a state on any of them is noted whatever the order.
      for (const target of targets) {
        const text = toText(readsTitle ? readProperty(target, title, charge) : EMPTY, zone);
        if (typeof text !== "string") firstError ??= text;
        else if (text !== "") items.push(text);
      }
      return firstError ?? makeList(items);
    }
    return readStored(rowId, property, charge);
  }

  // ---- Evaluating a formula tree. ----

  function evaluateTree(tree: Node, databaseId: string, rowId: string, sink: FuelSink & { charge(units: number): void }): Value {
    const charge = sink.charge;
    const context: TextContext & ZoneContext = { ...zone, chargeText: sink.chargeText, chargeSearch: sink.chargeSearch };

    const visit = (node: Node | null): Value => {
      if (node === null) return EMPTY;
      charge(COSTS.node);
      switch (node.k) {
        case "number":
          return node.value;
        case "string":
          return nfc(node.value);
        case "logical":
          return node.value;
        case "error":
          return errorValue(node.code);
        case "ref":
          if (node.by !== "id") return errorValue("#NAME?");
          charge(COSTS.propertyRead);
          // Stored source only names its own database's properties; anything else reads as deleted.
          if (live(node.key)?.databaseId !== databaseId) return errorValue("#REF!", "deleted");
          return readProperty(rowId, node.key, charge);
        case "paren":
          return visit(node.arg);
        case "unary": {
          const value = visit(node.arg);
          if (node.op === "+") return value;
          charge(COSTS.arithmetic);
          return negate(value);
        }
        case "percent": {
          const value = visit(node.arg);
          charge(COSTS.arithmetic);
          return percent(value);
        }
        case "binary":
          return binary(node.op, visit(node.left), visit(node.right));
        case "call":
          return call(node);
      }
    };

    const binary = (op: string, left: Value, right: Value): Value => {
      if (op === "&") {
        sink.chargeText(textSize(left) + textSize(right));
        return concatenate([left, right], context);
      }
      if (op === "=" || op === "<>" || op === "<" || op === ">" || op === "<=" || op === ">=") {
        charge(COSTS.comparison);
        chargeOperands(left, right);
        return compareValues(op as CompareOp, left, right, context);
      }
      charge(COSTS.arithmetic);
      if ((op === "+" || op === "-") && ((typeof left === "number" && !Number.isSafeInteger(left)) || (typeof right === "number" && !Number.isSafeInteger(right)))) charge(COSTS.nonIntegerAdd);
      if (op === "^" && typeof right === "number") chargePower(right);
      return arithmetic(op as ArithmeticOp, left, right, context);
    };

    /** Comparing text folds it, and comparing Lists walks them: both pay by size. */
    const chargeOperands = (left: Value, right: Value) => {
      const items = itemCount(left) + itemCount(right);
      if (items > 0) charge(COSTS.listItem * items);
      const size = textSize(left) + textSize(right);
      if (size > 0) sink.chargeText(size);
    };

    const chargePower = (exponent: number) => {
      const whole = snap(exponent);
      if (whole === Math.floor(whole) && Number.isFinite(whole)) charge(COSTS.wholePowerDigit * binaryDigits(whole));
      else charge(COSTS.transcendental);
    };

    const call = (node: Extract<Node, { k: "call" }>): Value => {
      const name = node.name;
      const lazy = LAZY_FUNCTIONS.get(name);
      if (lazy !== undefined) return lazy(node.args.map((arg) => () => visit(arg)));
      const args = node.args.map(visit);
      const aggregate = AGGREGATE_FUNCTIONS.get(name);
      if (aggregate !== undefined) {
        const items = args.reduce((sum: number, value) => sum + (typeof value === "object" && value.t === "list" ? value.items.length : 1), 0);
        charge(COSTS.listItem * items);
        return aggregate(args.map((value, i) => ({ value, referenceLike: isReferenceLike(node.args[i]!) })), context);
      }
      if (name === "DB.HAS") {
        const list = args[0]!;
        charge(COSTS.listItem * (typeof list === "object" && list.t === "list" ? list.items.length : 1));
        chargeOperands(list, args[1]!);
        return has(list, args[1]!, context);
      }
      const logic = LOGIC_FUNCTIONS.get(name);
      if (logic !== undefined) return logic(args);
      const text = TEXT_FUNCTIONS.get(name);
      if (text !== undefined) {
        // Input here; REPT and SUBSTITUTE also pay for their output, and SEARCH for its own work, inside the call.
        if (name !== "SEARCH") sink.chargeText(args.reduce((sum: number, value) => sum + textSize(value), 0));
        return text(args, context);
      }
      const date = DATE_FUNCTIONS.get(name);
      if (date !== undefined) {
        const instants = args.filter((value) => typeof value === "object" && value.t === "datetime").length + (name === "TODAY" ? 1 : 0);
        charge(COSTS.dateField + COSTS.zoneLookup * instants);
        return date(args, context);
      }
      const math = MATH_FUNCTIONS.get(name)!;
      if (TRANSCENDENTAL.has(name)) charge(COSTS.transcendental);
      else if (name === "POWER" && typeof args[1] === "number") chargePower(args[1]);
      else if (EXPONENT_GAP.has(name)) {
        const a = decimalExponent(args[0] ?? EMPTY);
        const b = decimalExponent(args[1] ?? EMPTY);
        charge(COSTS.arithmetic * (1 + (a === null || b === null ? 0 : Math.floor(Math.abs(a - b) / 16))));
      } else charge(COSTS.arithmetic);
      return math(args);
    };

    return visit(tree);
  }

  // ---- The pass. ----

  let passTotal = 0;
  for (const id of order) {
    const entry = computed.get(id)!;
    const rowIds = [...input.rows.rowIds(entry.databaseId)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const rowId of rowIds) {
      const key = cellKey(rowId, id);
      if (entry.staticState !== null) {
        cells.set(key, entry.staticState);
        // A static state that differs from last pass is a change its readers must see.
        if (previous === undefined || previous.signatures.get(id) !== signatures.get(id) || !previous.cells.has(key)) freshCells.add(key);
        continue;
      }
      if (!isDirty(entry, rowId)) {
        cells.set(key, previous!.cells.get(key)!);
        continue;
      }
      freshCells.add(key);
      if (passTotal >= input.budgets.passFuel) {
        cells.set(key, { kind: "calculating" });
        continue;
      }
      cells.set(key, evaluateCell(entry, rowId));
    }
  }
  return finish();

  function evaluateCell(entry: Computed, rowId: string): Cell {
    const meter = createFuelMeter(input.budgets.cellFuel);
    const charge = (units: number) => meter.chargeSearch(units / COSTS.searchCodePoint);
    statesRead.push({ rank: 0, cell: null });
    let value: Value;
    try {
      value = entry.broken ?? (entry.property.type === "rollup" ? evaluateRollup(entry.property, rowId, charge) : entry.tree === null ? EMPTY : evaluateTree(entry.tree, entry.databaseId, rowId, { charge, chargeText: meter.chargeText, chargeSearch: meter.chargeSearch }));
    } catch (error) {
      if (!(error instanceof CellFuelExhausted)) throw error;
      passTotal += error.total;
      // A non-value state already read outranks evaluation, and so outranks running out of fuel.
      return statesRead.pop()!.cell ?? { kind: "error", error: "#NUM!", reason: "fuel", fuel: error.total };
    }
    const state = statesRead.pop()!.cell;
    passTotal += meter.total;
    if (state !== null) return state;
    if (isError(value)) return value.reason === undefined ? { kind: "error", error: value.code, fuel: meter.total } : { kind: "error", error: value.code, reason: value.reason, fuel: meter.total };
    return { kind: "value", value, fuel: meter.total };
  }

  function evaluateRollup(property: Extract<Property, { type: "rollup" }>, rowId: string, charge: (units: number) => void): Value {
    const related = input.rows.getEdges(rowId, property.relationPropertyId);
    charge(COSTS.rollupRow * related.length);
    if (property.aggregate === "count") return related.length;
    const values = related.map((target) => readProperty(target, property.targetPropertyId, charge));
    return rollup(property.aggregate, values, isDateTargeted(property), zone);
  }
}

