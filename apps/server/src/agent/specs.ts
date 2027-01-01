import type { ToolSpec } from "@workspace/ai";
import { MAX_WHERE, OPERATORS, WHERE_EXAMPLE } from "./cells.ts";
import { HELP_TOOL } from "./help.ts";
import { MAX_CSV, MAX_TABLE_COLUMNS, MAX_TABLE_ROWS } from "./table.ts";

/**
 * The tools as a model reads them (docs/design/m6-ai-mcp.md, "One layer of tools, two front doors"; decision 0082):
 * fixed text and schemas, the same bytes on every request, so the prompt cache holds and the model's thinking stays
 * its own between rounds. Chat offers the readers and seven writers; each writer's call becomes a proposal the person
 * applies or not (apps/server/src/ai/chat.ts). Moving and trashing are not offered in chat (question 6).
 */

const id = (what: string) => ({ type: "string", minLength: 1, maxLength: 200, description: what });
const cursor = { type: "string", maxLength: 500, description: "The `next` a list returned, for the page after it." };
const markdown = (what: string) => ({ type: "string", maxLength: 200_000, description: what });
const title = { type: "string", maxLength: 1_000, description: "The title, one line." };
const cells = {
  type: "object",
  description: "Values by property name, such as {\"Status\": \"Done\"}: text as a string, a number, true or false, a select's option by its name, a person by theirs, a date as YYYY-MM-DD.",
  additionalProperties: true,
};
/** Which rows are meant, as the server finds them: a model that picks them out of a list misses some (decision 0181). */
const where = {
  type: "array",
  maxItems: MAX_WHERE,
  // Written out here: some models are shown nothing of what `items` says.
  description: `Only the rows that meet all of these conditions, such as ${WHERE_EXAMPLE}. Each has a property by its name (or "title" for the row's title), an operator (${OPERATORS.join(", ")}) and a value: an option or a person by name, a date as YYYY-MM-DD, a plain number, true or false. Leave out for every row.`,
  items: {
    type: "object",
    properties: {
      property: { type: "string", minLength: 1, maxLength: 200 },
      operator: { type: "string", enum: [...OPERATORS] },
      value: { type: ["string", "number", "boolean"], description: "What to compare with. Leave out for empty and not empty." },
    },
    required: ["property", "operator"],
    additionalProperties: false,
  },
};
const hash = { type: "string", pattern: "^[0-9a-f]{16}$" };
const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

export const READ_TOOLS: readonly ToolSpec[] = [
  {
    name: "search",
    description: "Finds pages and rows in the workspace by their words. Returns each match's id, title, kind and a snippet.",
    schema: object({ query: { type: "string", minLength: 1, maxLength: 500 } }, ["query"]),
  },
  {
    name: "list_pages",
    description: "Lists the pages and databases under a page, or at the top of the workspace when no parent is given, a hundred at a time.",
    schema: object({ parentId: id("The page whose subpages to list."), cursor }, []),
  },
  {
    name: "get_page",
    description:
      "Reads a page's text as Markdown, with its top-level blocks' ids and hashes: name those to change a part of the page. `lost` lists what the Markdown can't show. Mentions are [@Name](fw-mention:user/ID), links to pages [Title](fw-page:ID).",
    schema: object({ pageId: id("The page to read.") }, ["pageId"]),
  },
  {
    name: "get_database",
    description: "Reads a database's properties: their ids, names and types, and a select's options with their ids.",
    schema: object({ databaseId: id("The database.") }, ["databaseId"]),
  },
  {
    name: "get_rows",
    description:
      "Reads a database's rows with their stored values by property id, up to a hundred at a time; `total` is how many there are. With `where`, only the rows that fit, such as those of one person or due before a day. For a sum, an average, the lowest, the highest or a count use summarize_rows instead. Formulas, rollups and relations are worked out on people's devices and aren't here.",
    schema: object({ databaseId: id("The database."), where, cursor }, ["databaseId"]),
  },
  {
    name: "summarize_rows",
    description:
      "Works out figures over every row of a database, however many: how many rows there are, and with `property` its sum, average, lowest and highest (numbers), earliest and latest (dates), how many are checked (checkboxes), or how many have a value (the others). With `groupBy`, the same for the rows of each value of another property, such as each status. With `where`, only of the rows that fit.",
    schema: object(
      {
        databaseId: id("The database."),
        property: id("The property to work out, by its name or id. Leave out to count rows only."),
        groupBy: id("The property whose values to group the rows by, by its name or id. Leave out for the whole database."),
        where,
      },
      ["databaseId"],
    ),
  },
];

/** The table of a new database, as chat and connected tools are told to write it (decision 0158). */
export const CSV = {
  type: "string",
  maxLength: MAX_CSV,
  description: `The whole table as CSV: a first line of column names, then a line for each row, at most ${MAX_TABLE_ROWS} rows and ${MAX_TABLE_COLUMNS} columns. The first column names each row. Quote a value that has a comma. Dates as YYYY-MM-DD, numbers without units.`,
};

export const WRITE_TOOLS: readonly ToolSpec[] = [
  {
    name: "create_page",
    description: "Proposes a new page with a title and Markdown text, under a page, or at the top of the workspace when no parent is given; or, with `private`, at the top of the person's Private pages.",
    schema: object({ title, markdown: markdown("The page's whole text, written out, not a note of what it will hold."), parentId: id("The page to put it under."), private: { type: "boolean", description: "Make it in the person's Private pages, seen only by them." } }, [
      "title",
      "markdown",
    ]),
  },
  {
    name: "create_database",
    description: "Proposes a new database (a table of rows with named columns), filled with rows.",
    schema: object({ title: { ...title, minLength: 1, description: "The database's title, one line." }, csv: CSV, parentId: id("The page to put it under."), private: { type: "boolean", description: "Make it in the person's Private pages, seen only by them." } }, [
      "title",
      "csv",
    ]),
  },
  {
    name: "rename_page",
    description: "Proposes a new title for a page or a database: the whole title, exactly as the person gave it. The title is not part of the page's text. For a database's row use update_row.",
    schema: object({ pageId: id("The page or database."), title: { ...title, minLength: 1 } }, ["pageId", "title"]),
  },
  {
    name: "append_to_page",
    description: "Proposes adding Markdown to a page: at its end, or after one of its top-level blocks, named by its id and hash from get_page.",
    schema: object({ pageId: id("The page."), markdown: markdown("What to add, written out, not a note of what will go there."), after: id("The block it goes after; leave out for the end."), hash }, ["pageId", "markdown"]),
  },
  {
    name: "update_page",
    description:
      "Proposes replacing a run of a page's top-level blocks, from one block to another (the same block for one), with Markdown. Name the blocks by id and give the hash of every block in the run, in order, as get_page gave them. Empty Markdown takes the blocks out.",
    schema: object({ pageId: id("The page."), from: id("The first block replaced."), to: id("The last block replaced."), hashes: { type: "array", items: hash, minItems: 1, maxItems: 2_000 }, markdown: markdown("What goes in their place.") }, [
      "pageId",
      "from",
      "to",
      "hashes",
      "markdown",
    ]),
  },
  {
    name: "create_row",
    description: "Proposes a new row in a database, with a title and stored values.",
    schema: object({ databaseId: id("The database."), title, cells }, ["databaseId"]),
  },
  {
    name: "update_row",
    description: "Proposes changing a row's title or some of its values; values not named stay as they are.",
    schema: object({ rowId: id("The row."), title, cells }, ["rowId"]),
  },
];

/**
 * Calendars and holidays, which the app works out (decision 0208). Chat's only: what the first comes to is a new page,
 * or a change to one, and is proposed as that.
 */
export const CALENDAR_TOOLS: readonly ToolSpec[] = [
  {
    name: "public_holidays",
    description: "The public holidays of the United States in a year, with their dates and weekdays.",
    schema: object({ year: { type: "integer", description: "Leave out for this year." } }, []),
  },
  {
    name: "add_calendar",
    description:
      "Proposes a month's calendar as a table, drawn by the app with every date under its right weekday: on a new page, or with `pageId` on that page. When that page already has the month's calendar, it is drawn again in its place, and what is written on its days stays. Use it to put notes or holidays on a calendar, too: give only what is new.",
    schema: object(
      {
        month: { type: "string", description: 'The month, as YYYY-MM, such as "2027-01".' },
        months: { type: "integer", minimum: 1, maximum: 12, description: "How many months, from that one on, all on one page. Leave out for one; 12 for a year. One that is on the page already is drawn again by a call of its own." },
        pageId: id("The page to put it on, which has to be there already. Leave out for a new page: this makes it, so don't propose one first."),
        title: { ...title, description: "A new page's title. Leave out to name it by the month." },
        parentId: id("The page to put a new page under."),
        private: { type: "boolean", description: "Make a new page in the person's Private pages, seen only by them." },
        holidays: { type: "string", enum: ["US", "none"], description: 'Give "US" to have the app put the public holidays of the United States on it. Never put those in notes.' },
        notes: {
          type: "array",
          maxItems: 200,
          description: 'What goes on its days, such as [{"date": "2027-01-18", "text": "Team lunch"}]. A date is YYYY-MM-DD, or a rule: "third Monday", "last Friday", "every Tuesday". Where the person said a weekday, give the rule, never a date you worked out.',
          items: { type: "object", properties: { date: { type: "string" }, text: { type: "string", maxLength: 200 } }, required: ["date", "text"], additionalProperties: false },
        },
        weekStart: { type: "string", enum: ["Sunday", "Monday"], description: "The day weeks begin on. Leave out for Sunday." },
        language: { type: "string", maxLength: 20, description: 'The language the person writes in, such as "es", for its months and weekdays. Leave out for English.' },
      },
      ["month"],
    ),
  },
];

/** Chat reads rows by names; a connected app, which writes cells by id, by the ids (decision 0181). */
const NAMED: readonly ToolSpec[] = READ_TOOLS.map((t) => (t.name === "get_rows" ? { ...t, description: t.description.replace("their stored values by property id", "their values by property name") } : t));
/** Chat's tools, readers first, in a fixed order. */
export const CHAT_TOOLS: readonly ToolSpec[] = [...NAMED, HELP_TOOL, ...CALENDAR_TOOLS, ...WRITE_TOOLS];
/** The same for a tab opened before chat could make databases, which can't show one's card. */
export const OLDER_CHAT_TOOLS: readonly ToolSpec[] = CHAT_TOOLS.filter((t) => t.name !== "create_database");

export const WRITE_NAMES: ReadonlySet<string> = new Set(WRITE_TOOLS.map((t) => t.name));
