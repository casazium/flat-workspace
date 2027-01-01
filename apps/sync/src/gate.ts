import { BODY, checkNodeLocal, checkTableWidths, DocumentError, MAX_DEPTH, schema, yDocToDoc } from "@workspace/editor";
import type { Node as PMNode } from "prosemirror-model";
import * as Y from "yjs";
import { MAX_MENDED, mendTable, sketchTables, type Columns, type Sketch } from "./mend.ts";
import { allTypes, checkAllStructure, checkRoots, checkStructure, markName, nodeTypeOf } from "./structure.ts";

/**
 * The update gate (design 1.2): validates a client's Yjs update against a shadow copy of the page before
 * the live document changes, then applies accepted updates to the live document itself. Validation is
 * incremental: only the types an update touched are checked, plus a page-wide count of block ids.
 */

/** Close codes sent to the client. */
export const REJECTED = 4422;
export const RESYNC = 4409;
/** The page is as large as it may grow: deleting is still fine, adding isn't (decision 0114). */
export const PAGE_FULL = 4413;

export class GateRejection extends Error {
  override name = "GateRejection";
  readonly code: number;
  readonly reason: string;
  constructor(code: number, reason: string) {
    super(reason);
    this.code = code;
    this.reason = reason;
  }
}

export type GateOptions = {
  /** Largest update accepted, in bytes. */
  maxUpdateBytes?: number;
  /** Largest a page may grow to, encoded, in bytes; a page loaded larger still opens, and may shrink. */
  maxPageBytes?: number;
  /** Least time between two exact measures of the page's size, in milliseconds. */
  measureEveryMs?: number;
  /** Least time between two exact measures once something was deleted since the last, so a trimmed page finds its room. */
  remeasureAfterTrimMs?: number;
  /** How far past its size when loaded deleting may take a page loaded near or over its limit, in bytes. */
  trimSlackBytes?: number;
  /** The clock, for tests. */
  now?: () => number;
};

export type CheckResult = { revision: number };

/** Largest a page may grow to (decision 0114): above the largest import (100,000 blocks), far above anything typed. */
export const MAX_PAGE_BYTES = 32 * 1024 * 1024;

const DEFAULTS = { maxUpdateBytes: 8 * 1024 * 1024, maxPageBytes: MAX_PAGE_BYTES, measureEveryMs: 10_000, remeasureAfterTrimMs: 1_000, trimSlackBytes: 1024 * 1024, now: Date.now };

/**
 * What a new struct may add to the encoded page beyond its own bytes: inserted inside an item already there, it splits
 * that item in two, and the new half carries a header and up to two ids of up to 16 bytes each.
 */
export const SPLIT_BYTES = 64;
/** What a newly deleted range may add: it can split items at both of its ends, and the page's delete set grows by it. */
export const RANGE_BYTES = 2 * SPLIT_BYTES;

type Decoded = ReturnType<typeof Y.decodeUpdate>;

const varLength = (n: number): number => {
  let bytes = 1;
  while (n >= 128) {
    n = Math.floor(n / 128);
    bytes++;
  }
  return bytes;
};

/** The bytes of an update's delete set, in the encoding updates use (each number a variable-length integer). */
function deleteSetBytes(decoded: Decoded): number {
  let bytes = varLength(decoded.ds.clients.size);
  for (const [client, items] of decoded.ds.clients) {
    bytes += varLength(client) + varLength(items.length);
    for (const item of items) bytes += varLength(item.clock) + varLength(item.len);
  }
  return bytes;
}

/** The structs of an update `doc` hasn't all of: content it would add. */
const newStructs = (decoded: Decoded, doc: Y.Doc) =>
  decoded.structs.filter((x) => !(x instanceof Y.Skip) && x.id.clock + x.length > Y.getState(doc.store, x.id.client));

/** Whether a decoded update brings anything `doc` hasn't got: content, not only deletions or what it holds already. */
export function addsContent(update: Uint8Array | Decoded, doc: Y.Doc): boolean {
  return newStructs(update instanceof Uint8Array ? Y.decodeUpdate(update) : update, doc).length > 0;
}

/**
 * How many of an update's deleted ranges delete something in `doc` not yet deleted. A handshake carries the whole
 * delete set of the page as its sender has it, almost all of it deleted already. Looks at no more than a few items a
 * range, and a range past that is counted as new: never too few.
 */
function newRanges(decoded: Decoded, doc: Y.Doc): number {
  let total = 0;
  for (const items of decoded.ds.clients.values()) total += items.length;
  const budget = 10_000 + 8 * total;
  let looked = 0;
  let found = 0;
  for (const [client, items] of decoded.ds.clients) {
    const structs = doc.store.clients.get(client);
    const known = Y.getState(doc.store, client);
    for (const { clock, len } of items) {
      if (len === 0) continue;
      if (structs === undefined || clock + len > known || looked >= budget) {
        found++;
        continue;
      }
      for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i]!.id.clock < clock + len; i++) {
        const struct = structs[i]!;
        if (++looked >= budget || (struct instanceof Y.Item && !struct.deleted)) {
          found++;
          break;
        }
      }
    }
  }
  return found;
}

/**
 * The most an update can grow `doc`'s encoded page by: nothing if it brings nothing new; otherwise its bytes without its
 * delete set, SPLIT_BYTES for each new struct and RANGE_BYTES for each range that deletes something not yet deleted.
 */
export function growthOf(update: Uint8Array, doc: Y.Doc, decoded: Decoded = Y.decodeUpdate(update)): number {
  return partsOf(update, doc, decoded).growth;
}

function partsOf(update: Uint8Array, doc: Y.Doc, decoded: Decoded): { growth: number; ranges: number } {
  const structs = newStructs(decoded, doc).length;
  const ranges = newRanges(decoded, doc);
  if (structs === 0 && ranges === 0) return { growth: 0, ranges };
  return { growth: update.length - deleteSetBytes(decoded) + SPLIT_BYTES * structs + RANGE_BYTES * ranges, ranges };
}

/** The most a mended table can grow the page by: more than it does, so that the page is measured again in time. */
const growthOfMend = (update: Uint8Array): number => {
  const decoded = Y.decodeUpdate(update);
  return update.length + SPLIT_BYTES * decoded.structs.length + RANGE_BYTES * rangesIn(decoded.ds);
};

/** The ranges in a delete set. */
function rangesIn(ds: { clients: Map<number, readonly unknown[]> }): number {
  let n = 0;
  for (const items of ds.clients.values()) n += items.length;
  return n;
}

/** The whole-document reference check: structural rules on every type, then yDocToDoc (parseDoc). */
export function fullCheck(doc: Y.Doc): PMNode {
  checkAllStructure(doc);
  return yDocToDoc(doc);
}

/** A copy of a document's integrated state plus its parked (pending) content. */
export function copyDoc(doc: Y.Doc, encoded = Y.encodeStateAsUpdate(doc)): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, encoded);
  // Yjs keeps parked content in its V2 update encoding.
  if (doc.store.pendingStructs) Y.applyUpdateV2(copy, doc.store.pendingStructs.update);
  if (doc.store.pendingDs) Y.applyUpdateV2(copy, doc.store.pendingDs);
  return copy;
}

export const pendingBytes = (doc: Y.Doc): number => (doc.store.pendingStructs?.update.length ?? 0) + (doc.store.pendingDs?.length ?? 0);

/** What one shadow transaction changed, captured before Yjs garbage-collects deleted content. */
type Changes = {
  changed: Map<Y.AbstractType<any>, Set<string | null>>;
  created: Y.AbstractType<any>[];
  deleted: Y.XmlElement[];
  /** The tables it touched that were there before. */
  tables: Sketch[];
};

const GATE = Symbol("gate");

/** Number of element ancestors including itself: a top-level block has depth 1, like parseDoc. */
function depthOf(type: Y.AbstractType<any>): number {
  let depth = 0;
  for (let t: Y.AbstractType<any> | null = type; t !== null && t instanceof Y.XmlElement; t = t.parent as Y.AbstractType<any> | null) depth++;
  return depth;
}

type Place = { live: boolean; depth: number };

/** Whether a type is live, and its depth. Memoized, so a very deep update costs linear time rather than quadratic. */
function placeOf(type: Y.AbstractType<any>, memo: Map<Y.AbstractType<any>, Place>): Place {
  const chain: Y.AbstractType<any>[] = [];
  let t: Y.AbstractType<any> | null = type;
  let base: Place = { live: true, depth: 0 };
  while (t !== null) {
    const known = memo.get(t);
    if (known) {
      base = known;
      break;
    }
    if (t._item === null) break;
    chain.push(t);
    t = t.parent as Y.AbstractType<any> | null;
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    const c = chain[i]!;
    base = { live: base.live && !c._item!.deleted, depth: base.depth + (c instanceof Y.XmlElement ? 1 : 0) };
    memo.set(c, base);
  }
  return base;
}

const isLive = (type: Y.AbstractType<any>): boolean => placeOf(type, new Map()).live;

/**
 * Does this update depend on history the document doesn't have? Decided from the update's bytes, before
 * anything is applied, so content Yjs would otherwise park never enters the live document or the shadow.
 */
export function missesHistory(update: Uint8Array, doc: Y.Doc): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  const end = new Map<number, number>();
  const known = (client: number) => end.get(client) ?? Y.getState(doc.store, client);
  const ordered = structs.filter((x) => !(x instanceof Y.Skip)).sort((x, y) => x.id.client - y.id.client || x.id.clock - y.id.clock);
  for (const struct of ordered) {
    const { client, clock } = struct.id;
    if (clock > known(client)) return true;
    end.set(client, Math.max(known(client), clock + struct.length));
  }
  const has = (id: Y.ID | null) => id === null || id.clock < known(id.client);
  for (const struct of ordered) {
    if (!(struct instanceof Y.Item)) continue;
    const parent = struct.parent as unknown;
    if (!has(struct.origin) || !has(struct.rightOrigin)) return true;
    if (parent instanceof Y.ID && !has(parent)) return true;
  }
  for (const [client, items] of ds.clients) {
    for (const item of items) if (item.clock + item.len > known(client)) return true;
  }
  return false;
}

/** Element attributes as ProseMirror sees them (y-prosemirror stores only non-null values). */
function attrsOf(element: Y.XmlElement): Record<string, unknown> {
  return element.getAttributes() as Record<string, unknown>;
}

/** Text nodes for an XmlText, as y-prosemirror reads them. */
function textNodes(text: Y.XmlText): PMNode[] {
  const nodes: PMNode[] = [];
  for (const op of text.toDelta() as { insert: unknown; attributes?: Record<string, object> }[]) {
    if (typeof op.insert !== "string") throw new DocumentError("text may only contain characters and formatting");
    const marks = Object.entries(op.attributes ?? {}).map(([key, attrs]) => schema.mark(markName(key), attrs));
    const node = schema.text(op.insert, marks);
    node.check(); // refuses mark sets ProseMirror doesn't allow together, such as two links on one run
    nodes.push(node);
  }
  return nodes;
}

/**
 * Check one element on its own: its attributes (checkNodeLocal) and its child sequence against the schema's
 * content rule, with marks on its text. Children appear as empty placeholders: they're checked as units of
 * their own when they're new or changed.
 */
function checkUnit(element: Y.XmlElement | Y.XmlFragment): void {
  const children: PMNode[] = [];
  for (const child of element.toArray()) {
    if (child instanceof Y.XmlText) {
      for (const node of textNodes(child)) {
        checkNodeLocal(node, `${element instanceof Y.XmlElement ? element.nodeName : BODY} text`);
        children.push(node);
      }
    } else {
      const type = nodeTypeOf(child as Y.XmlElement);
      children.push(type.create(attrsOf(child as Y.XmlElement)));
    }
  }
  if (!(element instanceof Y.XmlElement)) {
    // An empty body reads as a new page (yDocToDoc); otherwise it holds blocks.
    if (children.length > 0 && !schema.topNodeType.validContent(Y_FRAGMENT(children))) throw new DocumentError("the page body may only contain blocks");
    return;
  }
  const type = nodeTypeOf(element);
  let node: PMNode;
  try {
    node = type.create(attrsOf(element), children);
  } catch (error) {
    throw new DocumentError(`${type.name}: ${(error as Error).message}`);
  }
  checkNodeLocal(node, type.name);
  if (!type.validContent(node.content)) throw new DocumentError(`${type.name}: invalid content`);
  const depth = depthOf(element);
  if (depth > MAX_DEPTH || (depth === MAX_DEPTH && children.length > 0)) throw new DocumentError(`document nesting deeper than ${MAX_DEPTH} levels`);
}

const Y_FRAGMENT = (nodes: PMNode[]) => schema.topNodeType.create(null, nodes).content;

function checkTable(table: Y.XmlElement): void {
  checkTableWidths(
    table.toArray().map((row) => (row as Y.XmlElement).length),
    "table",
  );
}

/** How many tables' columns a page's gate remembers, those changed last, and of how many columns each at the most. */
const MAX_TABLES = 200;
const MAX_COLUMNS = 1_000;
/** A change with what evens out the tables it left uneven (`update`, if it took any), and those tables' columns after it. */
type Mend = { changes: Changes; update: Uint8Array | null; columns: Map<string, Columns> };

/** Block id of an element, if it has one. */
const idOf = (element: Y.XmlElement): string | undefined => {
  const id = element.getAttribute("id") as unknown;
  return typeof id === "string" ? id : undefined;
};

export class UpdateGate {
  /** Number of updates this gate has accepted. */
  accepted = 0;
  /** Number of changes the live document has emitted: what the writer stores and "persisted through n" counts. */
  revision = 0;
  /**
   * The page's encoded size: exact when the shadow is rebuilt or the page compacted, then grown by the most each update
   * taken can add (growthOf). Deletions don't lower it, so it errs high, and an update it would refuse is measured
   * exactly first.
   */
  size = 0;
  /** The most deletions may take the page to: a quarter over the limit, or a little over its size when loaded. */
  private trimCeiling = 0;
  private measuredAt = Number.NEGATIVE_INFINITY;
  private trimmed = false;
  /** The ranges the last update applied to the shadow deleted, a deleted element's children included. */
  private deletedRanges = 0;
  /**
   * Which columns of each table came and went since the page was opened, to place rows from people who hadn't seen it: by
   * the table's own Yjs id, as a refusal makes the shadow anew, and the tables changed last at the end.
   */
  private readonly columns = new Map<string, Columns>();
  private changeCount = 0;
  private readonly onLiveUpdate = () => {
    this.revision++;
  };
  private shadow!: Y.Doc;
  private capture: Changes | null = null;
  private elementIds = new Map<Y.XmlElement, string>();
  private idCounts = new Map<string, number>();
  private readonly opts: Required<GateOptions>;
  readonly live: Y.Doc;

  /** Builds the shadow and index from the live document, validating it fully; throws DocumentError if it's invalid. */
  constructor(live: Y.Doc, opts: GateOptions = {}) {
    this.live = live;
    this.opts = { ...DEFAULTS, ...opts };
    fullCheck(live);
    this.rebuild();
    this.trimCeiling = Math.max(this.opts.maxPageBytes + Math.floor(this.opts.maxPageBytes / 4), this.size + this.opts.trimSlackBytes);
    live.on("update", this.onLiveUpdate);
  }

  /**
   * Validate an update and, if valid, apply it to the live document. Throws GateRejection otherwise.
   *
   * An update that depends on history the server lacks is refused with RESYNC before it touches either
   * document. Hocuspocus applies whatever a hook lets through, so holding it would put unvalidated content
   * in the live document, where Yjs would send it to syncing clients and write it into snapshots. The
   * client still has the missing changes; its next handshake delivers them together.
   */
  check(update: Uint8Array, origin: unknown = null): CheckResult {
    if (update.length > this.opts.maxUpdateBytes) throw new GateRejection(REJECTED, `update larger than ${this.opts.maxUpdateBytes} bytes`);
    let missing: boolean;
    let decoded: Decoded;
    let parts: { growth: number; ranges: number };
    try {
      missing = missesHistory(update, this.shadow);
      decoded = Y.decodeUpdate(update);
      parts = missing ? { growth: 0, ranges: 0 } : partsOf(update, this.shadow, decoded);
    } catch (error) {
      throw new GateRejection(REJECTED, `invalid update: ${(error as Error).message}`);
    }
    if (missing) throw new GateRejection(RESYNC, "update depends on history the server doesn't have");
    const growth = parts.growth;
    // Deleting is allowed past the limit, so a full page can be trimmed; but deleting can split text, so only so far.
    const adds = addsContent(decoded, this.shadow);
    const ceiling = adds ? this.opts.maxPageBytes : this.trimCeiling;
    if (this.size + growth > ceiling) {
      // Measured only so often: near the limit, each update would otherwise encode the whole page.
      const t = this.opts.now();
      if (t - this.measuredAt >= (this.trimmed ? this.opts.remeasureAfterTrimMs : this.opts.measureEveryMs)) {
        this.measuredAt = t;
        this.trimmed = false;
        this.size = Y.encodeStateAsUpdate(this.live).length;
      }
      if (this.size + growth > ceiling) throw new GateRejection(PAGE_FULL, `page larger than ${this.opts.maxPageBytes} bytes`);
    }
    this.admit(update, origin);
    // A deleted element takes its children with it: charged as the shadow deleted them, if more than the update named.
    this.size += growth + RANGE_BYTES * Math.max(0, this.deletedRanges - parts.ranges);
    if (!adds) this.trimmed = true;
    return { revision: this.revision };
  }

  /** Validate an update whose history is present against the shadow, then apply it to the live document. */
  private admit(update: Uint8Array, origin: unknown): void {
    let changes: Changes;
    let mend: Mend;
    try {
      changes = this.applyToShadow(update);
      // missesHistory found nothing missing, so anything parked now is a malformed update (a dependency cycle).
      if (pendingBytes(this.shadow) > 0) throw new DocumentError("update has unresolvable dependencies");
      mend = this.mend(changes);
      changes = mend.changes;
      this.validate(changes);
    } catch (error) {
      this.rebuild();
      if (error instanceof GateRejection) throw error;
      throw new GateRejection(REJECTED, error instanceof DocumentError ? error.message : `invalid update: ${(error as Error).message}`);
    }
    const staged = this.stageIds(changes);
    if (staged instanceof GateRejection) {
      this.rebuild();
      throw staged;
    }
    for (const [element, id] of staged.removed) if (this.elementIds.get(element) === id) this.elementIds.delete(element);
    for (const [element, id] of staged.added) this.elementIds.set(element, id);
    this.idCounts = staged.counts;
    // One update, so that it is stored and sent on with what mends it.
    Y.applyUpdate(this.live, mend.update === null ? update : Y.mergeUpdates([update, mend.update]), origin);
    if (mend.update !== null) this.size += growthOfMend(mend.update);
    for (const [table, columns] of mend.columns) {
      this.columns.delete(table);
      if (columns.length <= MAX_COLUMNS) this.columns.set(table, columns);
    }
    for (const table of this.columns.keys()) {
      if (this.columns.size <= MAX_TABLES) break;
      this.columns.delete(table);
    }
    this.accepted++;
  }

  /**
   * Evens out the tables a change left uneven, in the shadow (decision 0205): a table changed by two people at once.
   * A table the change brings whole isn't one, and is left for `validate` to refuse.
   */
  private mend(changes: Changes): Mend {
    const columns = new Map<string, Columns>();
    if (changes.tables.length === 0) return { changes, update: null, columns };
    this.changeCount++;
    let update: Uint8Array | null = null;
    const keep = (made: Uint8Array) => void (update = made);
    const ranges = this.deletedRanges;
    this.capture = null;
    this.shadow.on("update", keep);
    try {
      this.shadow.transact(() => {
        let left = MAX_MENDED;
        for (const sketch of changes.tables) {
          const { client, clock } = sketch.table._item!.id;
          const table = `${client}:${clock}`;
          const mended = mendTable(sketch, this.columns.get(table), this.changeCount, left);
          if (mended === null) continue;
          left -= mended.cells;
          columns.set(table, mended.columns);
        }
      }, GATE);
    } finally {
      this.shadow.off("update", keep);
      // Counted apart, with `growthOfMend`.
      this.deletedRanges = ranges;
    }
    const more = this.capture as Changes | null;
    if (update === null || more === null) return { changes, update: null, columns };
    const changed = new Map(changes.changed);
    for (const [type, keys] of more.changed) changed.set(type, new Set([...(changed.get(type) ?? []), ...keys]));
    return { update, columns, changes: { changed, created: [...changes.created, ...more.created], deleted: [...changes.deleted, ...more.deleted], tables: [] } };
  }

  /** True when the shadow and live document hold the same content, deletions and parked content. */
  inSync(): boolean {
    return (
      Y.equalSnapshots(Y.snapshot(this.shadow), Y.snapshot(this.live)) &&
      pendingBytes(this.shadow) === pendingBytes(this.live)
    );
  }

  /** Replace the shadow with a copy of the live document (including parked content) and rebuild the id index. */
  rebuild(): void {
    this.shadow?.destroy();
    const encoded = Y.encodeStateAsUpdate(this.live);
    this.size = encoded.length;
    this.shadow = copyDoc(this.live, encoded);
    this.shadow.on("afterTransaction", (tr: Y.Transaction) => {
      if (tr.origin !== GATE) return;
      this.capture = collect(tr);
      this.deletedRanges = rangesIn(tr.deleteSet);
    });
    this.elementIds.clear();
    this.idCounts = new Map();
    for (const type of allTypes(this.shadow)) {
      if (!(type instanceof Y.XmlElement)) continue;
      const id = idOf(type);
      if (id === undefined) continue;
      this.elementIds.set(type, id);
      this.idCounts.set(id, (this.idCounts.get(id) ?? 0) + 1);
    }
  }

  /** Sets the page's size from an exact measure taken elsewhere (compaction encodes the page). */
  resize(bytes: number): void {
    this.size = bytes;
  }

  /** Release the shadow. */
  destroy(): void {
    this.live.off("update", this.onLiveUpdate);
    this.shadow.destroy();
  }

  private applyToShadow(update: Uint8Array): Changes {
    this.capture = null;
    this.deletedRanges = 0;
    Y.applyUpdate(this.shadow, update, GATE);
    return this.capture ?? { changed: new Map(), created: [], deleted: [], tables: [] };
  }

  private validate(changes: Changes): void {
    checkRoots(this.shadow);
    const units = new Set<Y.XmlElement | Y.XmlFragment>();
    const tables = new Set<Y.XmlElement>();
    const memo = new Map<Y.AbstractType<any>, Place>();
    const consider = (type: Y.AbstractType<any>) => {
      const { live, depth } = placeOf(type, memo);
      if (!live) return;
      if (depth > MAX_DEPTH) throw new DocumentError(`document nesting deeper than ${MAX_DEPTH} levels`);
      checkStructure(type);
      const unit = type instanceof Y.XmlText ? (type.parent as Y.XmlElement) : (type as Y.XmlElement | Y.XmlFragment);
      units.add(unit);
      if (unit instanceof Y.XmlElement) {
        if (unit.nodeName === "table") tables.add(unit);
        const parent = unit.parent;
        if (unit.nodeName === "tableRow" && parent instanceof Y.XmlElement && parent.nodeName === "table") tables.add(parent);
      }
    };
    for (const type of changes.changed.keys()) consider(type);
    for (const type of changes.created) consider(type);
    for (const unit of units) checkUnit(unit);
    for (const table of tables) if (isLive(table)) checkTable(table);
  }

  private stageIds(changes: Changes): { counts: Map<string, number>; added: [Y.XmlElement, string][]; removed: [Y.XmlElement, string][] } | GateRejection {
    const counts = new Map(this.idCounts);
    const added: [Y.XmlElement, string][] = [];
    const removed: [Y.XmlElement, string][] = [];
    const bump = (id: string, by: number) => counts.set(id, (counts.get(id) ?? 0) + by);
    for (const element of changes.deleted) {
      const id = this.elementIds.get(element);
      if (id !== undefined) {
        bump(id, -1);
        removed.push([element, id]);
      }
    }
    const created = new Set(changes.created);
    for (const type of changes.created) {
      if (!(type instanceof Y.XmlElement) || !isLive(type)) continue;
      const id = idOf(type);
      if (id !== undefined) {
        bump(id, 1);
        added.push([type, id]);
      }
    }
    for (const [type, keys] of changes.changed) {
      if (!(type instanceof Y.XmlElement) || created.has(type) || !keys.has("id") || !isLive(type)) continue;
      const before = this.elementIds.get(type);
      const after = idOf(type);
      if (before !== undefined) {
        bump(before, -1);
        removed.push([type, before]);
      }
      if (after !== undefined) {
        bump(after, 1);
        added.push([type, after]);
      }
    }
    for (const [, id] of added) {
      if ((counts.get(id) ?? 0) > 1) return new GateRejection(REJECTED, `duplicate block id "${id}"`);
    }
    return { counts, added, removed };
  }
}

/** Collect changed types, newly created types and deleted elements from a transaction (before GC). */
function collect(tr: Y.Transaction): Changes {
  const changed = new Map<Y.AbstractType<any>, Set<string | null>>();
  for (const [type, keys] of tr.changed) changed.set(type, new Set(keys));
  const created: Y.AbstractType<any>[] = [];
  for (const [client, after] of tr.afterState) {
    const before = tr.beforeState.get(client) ?? 0;
    if (after <= before) continue;
    const structs = tr.doc.store.clients.get(client) ?? [];
    for (let i = structs.length - 1; i >= 0; i--) {
      const struct = structs[i]!;
      if (struct.id.clock + struct.length <= before) break;
      if (struct instanceof Y.Item && struct.content instanceof Y.ContentType) created.push(struct.content.type);
    }
  }
  const deleted: Y.XmlElement[] = [];
  Y.iterateDeletedStructs(tr, tr.deleteSet, (struct) => {
    if (struct instanceof Y.Item && struct.content instanceof Y.ContentType && struct.content.type instanceof Y.XmlElement) {
      deleted.push(struct.content.type);
    }
  });
  return { changed, created, deleted, tables: sketchTables(tr) };
}
