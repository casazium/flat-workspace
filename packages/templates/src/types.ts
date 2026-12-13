/**
 * How a template is written (M1b PR 4; docs/design/m1b-workspace.md, "Templates"; decision 0075). A template is our
 * own document, property and view types with local names in place of ids, and placeholders for the day and the
 * person; `instantiate` turns it into what a copy writes, with new ids.
 */

/** Text in a template's body: plain, or a placeholder filled in when it's copied. */
export type Inline =
  | string
  | { readonly bold: string }
  | { readonly link: string; readonly href: string }
  /** The person making the copy, as a mention. */
  | { readonly me: true }
  /** A day as a mention: the person's today, plus `offset` days. */
  | { readonly day: number };

/** A block of a template's body. Ids are given when it's copied. */
export type Block =
  | { readonly type: "paragraph"; readonly text: readonly Inline[] }
  | { readonly type: "heading"; readonly level: 1 | 2 | 3; readonly text: readonly Inline[] }
  | { readonly type: "bullets"; readonly items: readonly (readonly Inline[])[] }
  | { readonly type: "numbered"; readonly items: readonly (readonly Inline[])[] }
  | { readonly type: "todo"; readonly text: readonly Inline[]; readonly checked?: boolean }
  | { readonly type: "toggle"; readonly text: readonly Inline[]; readonly body: readonly Block[] }
  | { readonly type: "quote"; readonly text: readonly Inline[] }
  | { readonly type: "callout"; readonly icon: string; readonly text: readonly Inline[] }
  | { readonly type: "divider" }
  /** A table: the first row is its header. Every row has the same number of cells. */
  | { readonly type: "table"; readonly rows: readonly (readonly (readonly Inline[])[])[] }
  /** A link to another page of the same template, by its key. */
  | { readonly type: "pageLink"; readonly page: string };

export type Option = { readonly key: string; readonly name: string };

/** A database's property, under a key the template's views, rows and formulas use. */
export type TemplateProperty =
  | { readonly key: string; readonly name: string; readonly type: "text" | "date" | "checkbox" | "person" | "url" }
  | { readonly key: string; readonly name: string; readonly type: "number"; readonly format?: "plain" | "percent" | "currency" }
  | { readonly key: string; readonly name: string; readonly type: "select" | "multiSelect"; readonly options: readonly Option[] }
  /** A link to another database of the template, two-way when `backlink` names the property there that links back. */
  | { readonly key: string; readonly name: string; readonly type: "relation"; readonly database: string; readonly backlink?: string }
  /** `target` is a property of the related database, or "title" for its rows' names. */
  | { readonly key: string; readonly name: string; readonly type: "rollup"; readonly relation: string; readonly target: string; readonly aggregate: "count" | "sum" | "average" | "min" | "max" | "showAll" }
  /** `formula` is written as a person types it, naming properties in brackets. */
  | { readonly key: string; readonly name: string; readonly type: "formula"; readonly formula: string };

/** A view. Its sorts name a property's key, or "title"; a board groups by a select's key. */
export type TemplateView = {
  readonly name: string;
  readonly type: "table" | "board";
  readonly groupBy?: string;
  readonly sorts?: readonly { readonly property: string; readonly direction: "asc" | "desc" }[];
  readonly hidden?: readonly string[];
};

/**
 * A cell as a template writes it: text, a number or a checkbox as itself; an option by its key; a person as "me"; a
 * date as the person's today plus `day` days.
 */
export type Cell = string | number | boolean | { readonly option: string } | { readonly options: readonly string[] } | { readonly person: "me" } | { readonly day: number };

export type TemplateRow = {
  readonly key: string;
  readonly title: string;
  readonly cells?: Readonly<Record<string, Cell>>;
  /** Relation property key to the keys of the rows it links to, in the related database. */
  readonly links?: Readonly<Record<string, readonly string[]>>;
  readonly body?: readonly Block[];
};

export type TemplatePage =
  | { readonly kind: "page"; readonly key: string; readonly title: string; readonly body: readonly Block[]; readonly children?: readonly TemplatePage[] }
  | {
      readonly kind: "database";
      readonly key: string;
      readonly title: string;
      readonly properties: readonly TemplateProperty[];
      readonly views: readonly TemplateView[];
      readonly rows: readonly TemplateRow[];
    };

export type Template = {
  /** Stable: a request names a template by it. */
  readonly id: string;
  readonly name: string;
  /** One line for the picker. */
  readonly description: string;
  readonly page: TemplatePage;
};
