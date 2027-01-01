import { DOMParser, DOMSerializer, type Node as PMNode, type ParseOptions, type Schema, type Slice } from "@tiptap/pm/model";

/**
 * Tables in pasted HTML (decision 0204). Our tables have rows of one width, and cells of paragraphs only. HTML's have
 * merged cells, lists and pictures in cells, captions, and tables inside tables. Read as they are, merged cells give
 * rows of different widths, which the page service refuses, and a list in a cell cuts the table in two. So the pasted
 * elements are put in our shape before the schema's rules read them.
 */

/**
 * The most cells a table may have once its gaps are filled, unless it came with more: past it, its rows become lines.
 * A cell takes about 100 bytes, and the page service refuses a change of more than 8 MB.
 */
export const MAX_FILLED = 20_000;
/** On the first table of a copy: how many empty cells were put before its first. */
export const CELLS_BEFORE = "data-cells-before";

const isCell = (e: Element): boolean => e.nodeName === "TD" || e.nodeName === "TH";
const spanOf = (cell: Element, name: string): number => {
  const raw = cell.getAttribute(name) ?? "";
  return /^\d{1,9}$/.test(raw.trim()) ? Math.max(Number(raw), 1) : 1;
};

/** What a cell can hold of these blocks, as paragraphs, and the blocks it can't, such as pictures and tables. */
export function forCell(schema: Schema, blocks: readonly PMNode[]): { paragraphs: PMNode[]; rest: PMNode[] } {
  const { paragraph, mention } = schema.nodes;
  const paragraphs: PMNode[] = [];
  const rest: PMNode[] = [];
  const add = (block: PMNode): void => {
    switch (block.type.name) {
      case "paragraph":
        paragraphs.push(block);
        break;
      case "heading":
        paragraphs.push(paragraph!.create(null, block.content));
        break;
      case "code":
        for (const line of block.textContent.split("\n")) paragraphs.push(paragraph!.create(null, line === "" ? null : schema.text(line)));
        break;
      case "divider":
        break;
      case "pageLink":
        paragraphs.push(paragraph!.create(null, mention!.create({ kind: "page", targetId: block.attrs["pageId"] })));
        break;
      case "linkCard": {
        const href = block.attrs["url"] as string;
        paragraphs.push(paragraph!.create(null, schema.text((block.attrs["title"] as string | null) || href, [schema.marks["link"]!.create({ href })])));
        break;
      }
      case "table":
        rest.push(block);
        break;
      default:
        if (block.isLeaf) rest.push(block);
        else block.forEach(add);
    }
  };
  blocks.forEach(add);
  return { paragraphs, rest };
}

/** The table's own rows, not those of a table in one of its cells. */
function rowsOf(table: Element): Element[] {
  const rows: Element[] = [];
  for (const child of table.children) {
    if (child.nodeName === "TR") rows.push(child);
    else if (/^T(HEAD|BODY|FOOT)$/.test(child.nodeName)) rows.push(...[...child.children].filter((e) => e.nodeName === "TR"));
  }
  return rows;
}

/** Gives the cells of a table that merged ones cover cells of their own, empty, and leaves out columns no cell starts in. */
function fill(rows: readonly Element[]): void {
  type Cell = { element: Element; column: number; columns: number };
  /** Cells that reach into the rows below. */
  let reaching: Array<Cell & { rows: number }> = [];
  const placed: Cell[][] = [];
  const starts = new Set<number>();
  let cells = 0;
  let covered = 0;
  for (const row of rows) {
    const taken = [...reaching].sort((a, b) => a.column - b.column);
    covered += taken.length;
    if (covered > MAX_FILLED) return asLines(rows);
    const here: Cell[] = taken.map(({ element, column, columns }) => ({ element, column, columns }));
    let column = 0;
    let next = 0;
    for (const element of [...row.children].filter(isCell)) {
      while (next < taken.length && taken[next]!.column <= column) {
        column = Math.max(column, taken[next]!.column + taken[next]!.columns);
        next++;
      }
      const cell = { element, column, columns: spanOf(element, "colspan") };
      here.push(cell);
      starts.add(column);
      cells++;
      reaching.push({ ...cell, rows: spanOf(element, "rowspan") });
      column += cell.columns;
    }
    placed.push(here);
    reaching = reaching.map((c) => ({ ...c, rows: c.rows - 1 })).filter((c) => c.rows > 0);
  }
  const columns = [...starts].sort((a, b) => a - b);
  if (columns.length * rows.length > Math.max(MAX_FILLED, cells)) return asLines(rows);
  for (const [index, row] of rows.entries()) {
    const here = placed[index]!.sort((a, b) => a.column - b.column);
    const full: Element[] = [];
    let next = 0;
    for (const column of columns) {
      while (next < here.length && here[next]!.column + here[next]!.columns <= column) next++;
      const at = here[next];
      const covering = at !== undefined && at.column <= column ? at.element : null;
      full.push(covering !== null && at!.column === column && covering.parentNode === row ? covering : row.ownerDocument.createElement(covering?.nodeName ?? "td"));
    }
    row.replaceChildren(...full);
  }
}

/** A table too large to fill: each row is a line, its cells apart by tabs. */
function asLines(rows: readonly Element[]): void {
  const table = rows[0]!.closest("table")!;
  for (const row of rows) {
    const line = table.ownerDocument.createElement("p");
    for (const end of row.querySelectorAll("p, div, li, br")) end.after(" ");
    line.textContent = [...row.children].map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim()).join("\t");
    table.before(line);
  }
  table.remove();
}

/** Whether a table around others is there for layout, as in an email: hardly any of its cells hold just text. */
function isLayout(table: Element): boolean {
  const rows = rowsOf(table).map((row) => [...row.children].filter(isCell));
  const cells = rows.flat();
  const plain = cells.filter((cell) => cell.querySelector("table") === null && (cell.textContent ?? "").trim() !== "").length;
  return rows.length < 2 || !rows.some((row) => row.length > 1) || plain * 2 <= cells.length;
}

/** Puts every table under `root` in our shape. */
export function shapeTables(root: ParentNode, schema: Schema, options: ParseOptions): void {
  const parser = DOMParser.fromSchema(schema);
  const serializer = DOMSerializer.fromSchema(schema);
  // What the cells of a table for layout hold goes one after the other.
  for (const table of root.querySelectorAll("table")) {
    if (table.querySelector("table") === null || !isLayout(table)) continue;
    const parts: Element[] = [];
    for (const child of table.children) if (child.nodeName === "CAPTION") parts.push(asDiv(child));
    for (const row of rowsOf(table)) for (const cell of row.children) if (cell.hasChildNodes()) parts.push(asDiv(cell));
    table.replaceWith(...parts);
  }
  // From the last, so that a table in another's cell is in shape before it is moved below that one.
  for (const table of [...root.querySelectorAll("table")].reverse()) {
    for (const child of [...table.children]) if (child.nodeName === "CAPTION") table.before(asDiv(child));
    const rows = rowsOf(table);
    if (!rows.some((row) => [...row.children].some(isCell))) {
      table.remove();
      continue;
    }
    const below: Node[] = [];
    for (const cell of rows.flatMap((row) => [...row.children])) {
      if (cell.children.length === 0) continue;
      const blocks = parser.parse(cell, { ...options, topNode: schema.topNodeType.create() }).children;
      if (blocks.every((block) => block.type.name === "paragraph")) continue;
      const { paragraphs, rest } = forCell(schema, blocks);
      cell.replaceChildren(...paragraphs.filter((p) => p.childCount > 0).map((p) => serializer.serializeNode(p)));
      below.push(...rest.map((block) => serializer.serializeNode(block)));
    }
    table.after(...below);
    fill(rows);
  }
}

function asDiv(element: Element): Element {
  const div = element.ownerDocument.createElement("div");
  div.append(...element.childNodes);
  return div;
}

/** Reads pasted HTML by the schema's rules, once its tables are in our shape. `onRead` hears of the cells put before a copy's. */
export function clipboardParser(schema: Schema, onRead: (cellsBefore: number) => void): DOMParser {
  const parser = DOMParser.fromSchema(schema);
  return Object.assign(Object.create(parser) as DOMParser, {
    parseSlice(given: Node, options: ParseOptions = {}): Slice {
      let dom = given as HTMLElement;
      // ProseMirror starts inside the table when only rows or cells were copied.
      const around = dom.closest("table");
      const root = around?.parentElement ?? dom;
      const before = Number(root.querySelector("table")?.getAttribute(CELLS_BEFORE));
      onRead(Number.isInteger(before) && before > 0 ? before : 0);
      shapeTables(root, schema, { preserveWhitespace: options.preserveWhitespace ?? false });
      // Gone, or with something beside it now: read all of it.
      if (around !== null && (around.parentElement !== root || root.children.length > 1)) dom = root;
      return parser.parseSlice(dom, options);
    },
  });
}
