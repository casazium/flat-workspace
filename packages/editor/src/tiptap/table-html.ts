import { DOMParser, DOMSerializer, type Node as PMNode, type ParseOptions, type Schema, type Slice } from "@tiptap/pm/model";

/**
 * Tables in pasted HTML (decision 0204). Our tables have rows of one width, and cells of paragraphs only. HTML's have
 * merged cells, lists and pictures in cells, captions, and tables inside tables. Read as they are, merged cells give
 * rows of different widths, which the page service refuses, and a list in a cell cuts the table in two. So the pasted
 * elements are put in our shape before the schema's rules read them.
 */

/** As many columns or rows as one cell may span, as in HTML itself. */
const MAX_SPAN = 1_000;
/** The most cells a table may have once its gaps are filled, unless it came with more: past it, its rows become lines. */
export const MAX_FILLED = 100_000;
/** What a cell can't hold as it is. Anything else in it is read as paragraphs. */
const NOT_IN_CELLS = "ul, ol, li, h1, h2, h3, h4, h5, h6, pre, hr, blockquote, details, [data-type]:not(span)";

const isCell = (e: Element): boolean => e.nodeName === "TD" || e.nodeName === "TH";
const spanOf = (cell: Element, name: string): number => {
  const raw = cell.getAttribute(name) ?? "";
  return /^\d{1,9}$/.test(raw.trim()) ? Math.min(Math.max(Number(raw), 1), MAX_SPAN) : 1;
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
  for (const [index, row] of rows.entries()) {
    const taken = reaching.filter((c) => c.rows > 0).sort((a, b) => a.column - b.column);
    const here: Cell[] = taken.map(({ element, column, columns }) => ({ element, column, columns }));
    let column = 0;
    let next = 0;
    for (const element of [...row.children].filter(isCell)) {
      while (next < taken.length && taken[next]!.column <= column) {
        column = Math.max(column, taken[next]!.column + taken[next]!.columns);
        next++;
      }
      // A cell never runs over one that reaches down from above.
      const room = next < taken.length ? taken[next]!.column - column : MAX_SPAN;
      const cell = { element, column, columns: Math.min(spanOf(element, "colspan"), room) };
      here.push(cell);
      starts.add(column);
      cells++;
      const down = Math.min(spanOf(element, "rowspan"), rows.length - index) - 1;
      if (down > 0) reaching.push({ ...cell, rows: down + 1 });
      column += cell.columns;
    }
    placed.push(here);
    reaching = reaching.map((c) => ({ ...c, rows: c.rows - 1 })).filter((c) => c.rows > 0);
  }
  const columns = [...starts].sort((a, b) => a - b);
  if (columns.length * rows.length > Math.max(MAX_FILLED, cells)) {
    asLines(rows);
    return;
  }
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
    line.textContent = [...row.children].map((c) => (c.textContent ?? "").trim()).join("\t");
    table.before(line);
  }
  table.remove();
}

/** Puts every table under `root` in our shape. */
export function shapeTables(root: ParentNode, schema: Schema, options: ParseOptions): void {
  const parser = DOMParser.fromSchema(schema);
  const serializer = DOMSerializer.fromSchema(schema);
  // A table around others is there for layout, as in an email: what its cells hold goes one after the other.
  for (const table of root.querySelectorAll("table")) {
    if (table.querySelector("table") === null) continue;
    const parts: Element[] = [];
    for (const child of table.children) if (child.nodeName === "CAPTION") parts.push(asDiv(child));
    for (const row of rowsOf(table)) for (const cell of row.children) if (cell.hasChildNodes()) parts.push(asDiv(cell));
    table.replaceWith(...parts);
  }
  for (const table of root.querySelectorAll("table")) {
    for (const child of [...table.children]) if (child.nodeName === "CAPTION") table.before(asDiv(child));
    const rows = rowsOf(table);
    if (!rows.some((row) => [...row.children].some(isCell))) {
      table.remove();
      continue;
    }
    for (const cell of rows.flatMap((row) => [...row.children])) {
      if (cell.querySelector(NOT_IN_CELLS) === null) continue;
      const { paragraphs, rest } = forCell(schema, parser.parse(cell, { ...options, topNode: schema.topNodeType.create() }).children);
      cell.replaceChildren(...paragraphs.filter((p) => p.childCount > 0).map((p) => serializer.serializeNode(p)));
      for (const block of rest) table.after(serializer.serializeNode(block));
    }
    fill(rows);
  }
}

function asDiv(element: Element): Element {
  const div = element.ownerDocument.createElement("div");
  div.append(...element.childNodes);
  return div;
}

/** Reads pasted HTML by the schema's rules, once its tables are in our shape. */
export function clipboardParser(schema: Schema): DOMParser {
  const parser = DOMParser.fromSchema(schema);
  return Object.assign(Object.create(parser) as DOMParser, {
    parseSlice(dom: Node, options: ParseOptions = {}): Slice {
      if ("querySelector" in dom) shapeTables(dom as unknown as ParentNode, schema, { preserveWhitespace: options.preserveWhitespace ?? false });
      return parser.parseSlice(dom as HTMLElement, options);
    },
  });
}
