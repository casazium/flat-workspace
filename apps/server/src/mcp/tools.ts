import { fromJsonSchema, McpServer, type CallToolResult, type ToolAnnotations } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { PRODUCT_ID } from "../product.ts";
import { CSV, READ_TOOLS } from "../agent/specs.ts";
import {
  createDatabase,
  createPage,
  createRow,
  editPage,
  getDatabase,
  getPage,
  getRows,
  listPages,
  movePage,
  renamePage,
  search,
  summarizeRows,
  ToolError,
  trashPage,
  trashRow,
  updateRow,
  whoami,
  type Caller,
  type ToolDeps,
  type ToolLevel,
} from "../agent/tools.ts";

/**
 * The tools the MCP server offers (docs/design/m6-ai-mcp.md, "The MCP server"; M6 PR 3b; decision 0084): the same
 * functions chat uses (apps/server/src/agent/tools.ts), each run as the token's person with the token's level. Unlike
 * chat's, a write here is made at once: the person chose the tool and gave it a write-level token.
 *
 * Descriptions are fixed text and results are data: a page's text comes back inside a JSON result with its page's id,
 * never as words addressed to the model. A token sees only the tools its level allows (the spec lets the list vary by
 * the authorization a request carries), so a client never offers its model a tool that would only be refused.
 */

const id = (what: string) => ({ type: "string", minLength: 1, maxLength: 200, description: what });
const markdown = (what: string) => ({ type: "string", maxLength: 200_000, description: what });
const title = { type: "string", maxLength: 1_000, description: "The title, one line." };
const cells = {
  type: "object",
  description: "Stored values by property id, as get_database names them: text as a string, a number, true or false, a select's option id, a date as YYYY-MM-DD.",
  additionalProperties: true,
};
const hash = { type: "string", pattern: "^[0-9a-f]{16}$" };
const idempotencyKey = {
  type: "string",
  pattern: "^[A-Za-z0-9_-]{8,100}$",
  description: "A key of your own for this change, 8 to 100 letters, digits, - or _. Sending the same call with the same key again does nothing twice.",
};
const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

type Spec = {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly schema: Record<string, unknown>;
  readonly level: ToolLevel;
  readonly annotations: ToolAnnotations;
};

/** Nothing reaches outside the workspace. */
const CLOSED = { openWorldHint: false } as const;
const READING = { ...CLOSED, readOnlyHint: true } as const;
const TITLES: Record<string, string> = { search: "Search", list_pages: "List pages", get_page: "Read a page", get_database: "Read a database", get_rows: "Read rows", summarize_rows: "Work out figures over rows" };

export const MCP_TOOLS: readonly Spec[] = [
  {
    name: "whoami",
    title: "Who am I",
    description: "Says who the token acts as: the person, the workspace, their role, and what the token may do (read; write; trash).",
    schema: object({}, []),
    level: "read",
    annotations: READING,
  },
  ...READ_TOOLS.map((t) => ({ name: t.name, title: TITLES[t.name]!, description: t.description, schema: t.schema as Record<string, unknown>, level: "read" as const, annotations: READING })),
  {
    name: "create_page",
    title: "Make a page",
    description:
      "Makes a page with a title and Markdown text, under a page, or at the top of the workspace when no parent is given; or, with `private`, at the top of the person's Private pages. Says what of the Markdown couldn't be kept.",
    schema: object(
      { title, markdown: markdown("The page's text."), parentId: id("The page to put it under."), private: { type: "boolean", description: "Make it in the person's Private pages, seen only by them." }, idempotencyKey },
      ["title", "markdown"],
    ),
    level: "write",
    annotations: { ...CLOSED, destructiveHint: false },
  },
  {
    name: "create_database",
    title: "Make a database",
    description:
      "Makes a database, a table of rows with named columns, filled with rows: under a page, or at the top of the workspace when no parent is given; or, with `private`, at the top of the person's Private pages. All of it is made, or nothing. Columns get their types from their values: text, number, date, checkbox, select or link. Returns its id; read it with get_database and get_rows.",
    schema: object(
      { title: { ...title, minLength: 1, description: "The database's title, one line." }, csv: CSV, parentId: id("The page to put it under."), private: { type: "boolean", description: "Make it in the person's Private pages, seen only by them." }, idempotencyKey },
      ["title", "csv"],
    ),
    level: "write",
    annotations: { ...CLOSED, destructiveHint: false },
  },
  {
    name: "rename_page",
    title: "Rename a page",
    description: "Changes the title of a page or a database. The title is not part of the page's text. For a database's row use update_row.",
    schema: object({ pageId: id("The page or database."), title: { ...title, minLength: 1 }, idempotencyKey }, ["pageId", "title"]),
    level: "write",
    annotations: { ...CLOSED, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "append_to_page",
    title: "Add to a page",
    description: "Adds Markdown to a page: at its end, or after one of its top-level blocks, named by its id and hash from get_page. Says what of the Markdown couldn't be kept.",
    schema: {
      ...object({ pageId: id("The page."), markdown: markdown("What to add."), after: id("The block it goes after; leave out for the end."), hash, idempotencyKey }, ["pageId", "markdown"]),
      dependentRequired: { after: ["hash"] },
    },
    level: "write",
    annotations: { ...CLOSED, destructiveHint: false },
  },
  {
    name: "update_page",
    title: "Change part of a page",
    description:
      "Replaces a run of a page's top-level blocks, from one block to another (the same block for one), with Markdown. Name the blocks by id and give the hash of every block in the run, in order, as get_page gave them; refused, with nothing changed, if they changed since. Empty Markdown takes the blocks out.",
    schema: object(
      {
        pageId: id("The page."),
        from: id("The first block replaced."),
        to: id("The last block replaced."),
        hashes: { type: "array", items: hash, minItems: 1, maxItems: 2_000 },
        markdown: markdown("What goes in their place."),
        idempotencyKey,
      },
      ["pageId", "from", "to", "hashes", "markdown"],
    ),
    level: "write",
    annotations: { ...CLOSED, destructiveHint: true },
  },
  {
    name: "create_row",
    title: "Add a row",
    description: "Adds a row to a database, with a title and stored values.",
    schema: object({ databaseId: id("The database."), title, cells, idempotencyKey }, ["databaseId"]),
    level: "write",
    annotations: { ...CLOSED, destructiveHint: false },
  },
  {
    name: "update_row",
    title: "Change a row",
    description: "Changes a row's title or some of its values; values not named stay as they are.",
    schema: object({ rowId: id("The row."), title, cells, idempotencyKey }, ["rowId"]),
    level: "write",
    annotations: { ...CLOSED, destructiveHint: true },
  },
  {
    name: "move_page",
    title: "Move a page",
    description: "Moves a page, with its subpages, under another page, or to the top of the workspace when no parent is given.",
    schema: object({ pageId: id("The page to move."), parentId: id("The page to put it under."), idempotencyKey }, ["pageId"]),
    level: "write",
    annotations: { ...CLOSED, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "trash_page",
    title: "Move a page to the trash",
    description: "Moves a page, with its subpages, to the trash, where people can restore it.",
    schema: object({ pageId: id("The page."), idempotencyKey }, ["pageId"]),
    level: "trash",
    annotations: { ...CLOSED, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "trash_row",
    title: "Move a row to the trash",
    description: "Moves a database row to the trash, where people can restore it.",
    schema: object({ rowId: id("The row."), idempotencyKey }, ["rowId"]),
    level: "trash",
    annotations: { ...CLOSED, destructiveHint: true, idempotentHint: true },
  },
];

const RANK: Record<ToolLevel, number> = { read: 0, write: 1, trash: 2 };

/** The tools a token at this level may call, in a fixed order. */
export const toolsFor = (level: ToolLevel): readonly Spec[] => MCP_TOOLS.filter((t) => RANK[t.level] <= RANK[level]);

/** A key for a write that came without one: that call isn't protected from being made twice, but it can be made. */
const keyOr = (value: unknown) => (value === undefined ? `mcp_${randomUUID()}` : value);

/** Runs one tool for a caller, as the shared tools take it; returns plain data or throws a ToolError. */
export async function runTool(deps: ToolDeps, caller: Caller, name: string, input: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "whoami":
      return whoami(deps, caller);
    case "search":
      return search(deps, caller, { query: input["query"] });
    case "list_pages":
      return listPages(deps, caller, { parentId: input["parentId"], cursor: input["cursor"] });
    case "get_page":
      return getPage(deps, caller, { pageId: input["pageId"] });
    case "get_database":
      return getDatabase(deps, caller, { databaseId: input["databaseId"] });
    case "get_rows":
      return getRows(deps, caller, { databaseId: input["databaseId"], where: input["where"], cursor: input["cursor"] });
    case "summarize_rows":
      return summarizeRows(deps, caller, { databaseId: input["databaseId"], property: input["property"], groupBy: input["groupBy"], where: input["where"] });
    case "create_page":
      return createPage(deps, caller, {
        parentId: input["parentId"] ?? null,
        title: input["title"],
        markdown: input["markdown"],
        private: input["private"],
        idempotencyKey: keyOr(input["idempotencyKey"]),
      });
    case "create_database":
      return createDatabase(deps, caller, { parentId: input["parentId"] ?? null, title: input["title"], csv: input["csv"], private: input["private"], idempotencyKey: keyOr(input["idempotencyKey"]) });
    case "rename_page":
      return renamePage(deps, caller, { pageId: input["pageId"], title: input["title"], idempotencyKey: keyOr(input["idempotencyKey"]) });
    case "append_to_page":
    case "update_page": {
      const place =
        name === "update_page"
          ? { from: input["from"], to: input["to"], hashes: input["hashes"] }
          : input["after"] === undefined
            ? "end"
            : { after: input["after"], hashes: [input["hash"]] };
      return editPage(deps, caller, { pageId: input["pageId"], place, markdown: input["markdown"], ...(input["idempotencyKey"] === undefined ? {} : { idempotencyKey: input["idempotencyKey"] }) });
    }
    case "create_row":
      return createRow(deps, caller, { databaseId: input["databaseId"], title: input["title"] ?? "", cells: input["cells"] ?? {}, idempotencyKey: keyOr(input["idempotencyKey"]) });
    case "update_row":
      return updateRow(deps, caller, {
        rowId: input["rowId"],
        ...(input["title"] === undefined ? {} : { title: input["title"] }),
        cells: input["cells"] ?? {},
        idempotencyKey: keyOr(input["idempotencyKey"]),
      });
    case "move_page":
      return movePage(deps, caller, { pageId: input["pageId"], parentId: input["parentId"] ?? null, idempotencyKey: keyOr(input["idempotencyKey"]) });
    case "trash_page":
      return trashPage(deps, caller, { pageId: input["pageId"], idempotencyKey: keyOr(input["idempotencyKey"]) });
    case "trash_row":
      return trashRow(deps, caller, { rowId: input["rowId"], idempotencyKey: keyOr(input["idempotencyKey"]) });
    default:
      throw new ToolError("invalid", "there is no such tool");
  }
}

/** Something went wrong that isn't the caller's to fix; logged, and said without detail. */
export type Failed = (tool: string, error: unknown) => void;

/** One MCP server for one request, with the caller's tools. */
export function serverFor(deps: ToolDeps, caller: Caller, version: string, failed: Failed): McpServer {
  const server = new McpServer({ name: PRODUCT_ID, version }, { logger: {}, maxToolInputElements: 5_000 });
  // A token's tools never change while it's in use, so there's nothing to listen for: said before any tool is added,
  // so the SDK doesn't advertise a change notification that would keep a listening stream open.
  server.server.registerCapabilities({ tools: { listChanged: false } });
  for (const spec of toolsFor(caller.level)) {
    server.registerTool(
      spec.name,
      { title: spec.title, description: spec.description, inputSchema: fromJsonSchema<Record<string, unknown>>(spec.schema), annotations: spec.annotations },
      async (args): Promise<CallToolResult> => {
        try {
          const value = await runTool(deps, caller, spec.name, args ?? {});
          return { content: [{ type: "text", text: JSON.stringify(value) }] };
        } catch (error) {
          if (error instanceof ToolError) return { content: [{ type: "text", text: error.message }], isError: true };
          failed(spec.name, error);
          return { content: [{ type: "text", text: "Something went wrong on the server; nothing more is known. Try again shortly." }], isError: true };
        }
      },
    );
  }
  return server;
}
