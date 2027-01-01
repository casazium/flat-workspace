import { MAX_TITLE } from "../agent/tools.ts";
import { read } from "./tables.ts";

/**
 * A tool call's input as the model meant it (decision 0140). Small models fill in every field of a tool, so one they
 * mean to leave out comes as "" or "None", and a yes or no comes as text. Read as written, the first is refused as a
 * block or a page named nothing, and the second would put a page meant for the person alone in the workspace.
 *
 * Only for chat, where the person sees what a change comes to before it is made. Only the fields named here: a blank
 * where something is required is still refused, and a blank text can be what was meant.
 */

/** The ids and cursors each tool lets a caller leave out. */
const MAY_LEAVE_OUT: Readonly<Record<string, readonly string[]>> = {
  list_pages: ["parentId", "cursor"],
  get_rows: ["cursor", "where"],
  summarize_rows: ["property", "groupBy", "where"],
  create_page: ["parentId"],
  create_database: ["parentId"],
  append_to_page: ["after"],
  add_calendar: ["pageId", "parentId", "title"],
};

const IDS = ["parentId", "pageId", "databaseId", "rowId"] as const;

const saysNothing = (value: unknown): boolean => value === null || (typeof value === "string" && /^(none|null)?$/i.test(value.trim()));

export function given(tool: string, input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const meant: Record<string, unknown> = { ...input };
  // An id as it is written in a link, which is how answers name pages.
  for (const field of IDS) if (typeof meant[field] === "string") meant[field] = (/^(?:\[[^\]]*\]\()?fw-page:([\w-]+)\)?$/.exec(meant[field].trim())?.[1] ?? meant[field]).trim();
  for (const field of Object.hasOwn(MAY_LEAVE_OUT, tool) ? MAY_LEAVE_OUT[tool]! : []) if (saysNothing(meant[field])) delete meant[field];
  if (tool === "get_rows" || tool === "summarize_rows") meant["where"] = conditions(meant["where"]);
  // Any other text stays, a blank too, and is refused: a page or a database is never made in the workspace on a guess.
  if ((tool === "create_page" || tool === "create_database" || tool === "add_calendar") && typeof meant["private"] === "string") {
    const said = meant["private"].trim().toLowerCase();
    if (said === "true" || said === "yes") meant["private"] = true;
    else if (said === "false" || said === "no") meant["private"] = false;
  }
  // Models write narrow and unbroken spaces, which look the same and which a search for the title wouldn't find.
  // A page named by its title goes by the same.
  for (const field of ["title", "parentId"]) if (typeof meant[field] === "string") meant[field] = meant[field].replace(/[\u00a0\u2000-\u200a\u202f\u205f]/g, " ");
  // Before a title said again is looked for: its line ends at the first break.
  if (typeof meant["markdown"] === "string") meant["markdown"] = breaksInCells(withBreaks(meant["markdown"]));
  if (tool === "create_page" && typeof meant["title"] === "string" && typeof meant["markdown"] === "string") meant["markdown"] = withoutTitle(meant["title"], meant["markdown"]);
  if (tool === "update_row") {
    // A blank title beside new values is one left out; on its own it clears the row's title, as asked.
    if (hasValues(meant["cells"])) {
      if (saysNothing(meant["title"])) delete meant["title"];
    } else if (saysNothing(meant["cells"])) delete meant["cells"];
  }
  return meant;
}

/** Conditions as a list: a small model writes one alone, or all of them as text. Anything else is refused as it came. */
function conditions(where: unknown): unknown {
  let read = where;
  if (typeof read === "string") {
    try {
      read = JSON.parse(read);
    } catch {
      return where;
    }
  }
  if (typeof read === "object" && read !== null && !Array.isArray(read) && Object.hasOwn(read, "property")) read = [read];
  return Array.isArray(read) ? read.map(condition) : where;
}

/** Other words for the operators, as models write them. */
const OPERATOR: Readonly<Record<string, string>> = { "==": "=", equals: "=", equal: "=", is: "=", eq: "=", "<>": "!=", not: "!=", "is not": "!=", "not equals": "!=", ne: "!=", neq: "!=", before: "<", lt: "<", lte: "<=", after: ">", gt: ">", gte: ">=", "is empty": "empty", "is not empty": "not empty" };

function condition(one: unknown): unknown {
  if (typeof one !== "object" || one === null || !("operator" in one) || typeof one.operator !== "string") return one;
  const said = one.operator.trim().toLowerCase().replaceAll("_", " ");
  return { ...one, operator: Object.hasOwn(OPERATOR, said) ? OPERATOR[said] : said };
}

/**
 * Where a "\n" written out is very likely a line break that was escaped twice. Elsewhere it may be what the text is
 * about, a folder ("C:\new") or a formula ("\neq").
 */
const LIKELY = new RegExp(
  [
    // At the start of the text, before a heading, bold words, an item or a sentence. Not a folder's name.
    /^\s*(?:\\n)+(?![^\s\\]*\\(?!(?:r\\)?n(?:[^\p{Ll}]|$)))(?=#{1,6} \S|\*\*\S|[-*+] \[[ xX]\] |(?:(?:[-*+>•]|\d{1,3}[.)]) )?["'“‘„«(¿¡]*\p{Lu}|[*_]\p{Lu}|\[[^\]\\]{1,200}\]\(|\p{Extended_Pictographic})/u,
    // An empty line after a word or a mark that ends something. Scripts without spaces say "\n\n" in a sentence just so.
    /(?:(?![\p{Ps}\p{Pi}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\\/"'])[\p{L}\p{N}\p{P}\p{Extended_Pictographic}]|[\p{L}\p{P}]["'])\\n\\n(?=[^\s\\/(])/u,
    /[.!?] \\n\\n ?(?=\p{Lu})/u,
    // Before a mark that starts a block, or bold words.
    /[^\s\\/]\\n(?=(?:#{1,6}|[-*+>•]|\d{1,3}[.)]) \S|\||```|~~~|---|\*\*\S)/u,
    // After a heading that the text starts with.
    /^\s*#{1,6} [^\\]*[^\s\\:/]\\n(?=[^\s\\\p{Ll}])/u,
    // Between two sentences, or before a link.
    /[.!?]\\n(?=\p{Lu}|\p{Extended_Pictographic}|\[[^\]\\]{1,200}\]\()|[。！？।؟]\\n(?=\p{L})/u,
  ]
    .map((r) => r.source.replaceAll("\\\\n", "(?:\\\\r)?\\\\n"))
    .join("|"),
  "gu",
);
/** Code in a line, which says what it says; or a break, with the tabs that set in the line after it. */
const CODE_OR_BREAK = /(?<!`)(`{1,2})(?!`)[^`\n]+\1(?!`)|(?<!\\)(\\+)(?:r\2n|n)((?:\\t)*)/g;
/** Names in formulas that start as a break does; and those that a word after a break may be too. */
const FORMULA = /^(?:abla|earrow|eqq?|geq|leq|otin|subseteq|supseteq|vdash|warrow|(?:Left|Right|Leftright)arrow|V[Dd]ash)(?!\p{L})/u;
const FORMULA_OR_WORD = /^(?:cong|e|eg|ot|u)(?!\p{L})/u;
/** As much of a line as is looked at for what a break in it belongs to. */
const LOOK_BACK = 200;

/** The marks that end a quote, by the one that starts it. German has “ at the end, and « too. */
const ENDS: Readonly<Record<string, string>> = { '"': '"', "'": "'", "“": "”", "„": "“”", "«": "»", "»": "«" };
/** An apostrophe that a word starts with: the '90s, get 'em. */
const SHORTENED = /^(?:\d\ds?|em|til|tis|twas|cause)(?![\p{L}\p{N}])/iu;

/** The mark of the quote that is open at the end of some text, given the one open at its start: `("One`, and not `5" wide`. */
function quoteAfter(open: string | null, text: string, from: number, to: number): string | null {
  for (let i = from; i < to; i++) {
    const mark = text[i]!;
    if (open !== null) {
      if (ENDS[open]!.includes(mark)) open = null;
    } else if (Object.hasOwn(ENDS, mark) && (i === 0 || /[\s([{=,:]/.test(text[i - 1]!) || /\\n$/.test(text.slice(Math.max(0, i - 2), i))) && /\S/.test(text[i + 1] ?? "") && !(mark === "'" && SHORTENED.test(text.slice(i + 1, i + 8)))) open = mark;
  }
  return open;
}

/** Whether a "\n" is part of what its line says, by the line before it and what comes after. */
function meantAsWritten(line: string, after: string): boolean {
  // "The \n character", and not the spaces that end a line or start one.
  if (/ $/.test(line) && /^ \S/.test(after)) return true;
  // "Split at \n, then": no line starts with a mark that goes on or ends.
  if (/^[,;.:)\]](?=\s|\\|$)/.test(after)) return true;
  if (FORMULA.test(after) || (FORMULA_OR_WORD.test(after) && (/[\s({=^_]$/.test(line) || line.split("$").length % 2 === 0))) return true;
  const word = line.slice(line.lastIndexOf(" ") + 1);
  // `s/a\nb/c/`, and a folder on a drive or a server, whose names may have spaces.
  return (/^["']?s\//.test(word) && /^\S*\//.test(after)) || (/^\p{Ll}/u.test(after) && (/(?:^|[\s("'])[a-z]:(?:\\|$)/i.test(line) || word.startsWith("\\\\")));
}

/**
 * Text whose line breaks a small model escaped twice, so that they came as "\n" in words, with real ones (decision
 * 0178). Only text without a real break: one that has them more likely says "\n" because it means to. A table's are
 * made real where it is read.
 */
function withBreaks(text: string): string {
  if (!text.includes("\\n") || /[\r\n]/.test(text.trim())) return text;
  // Escaped a third time, each has two backslashes, and none has one.
  const written = /(?<!\\)\\n/.test(text) ? text : text.replace(/\\\\(?=[nrt"])/g, "\\");
  const likely = new Set([...written.matchAll(LIKELY)].map((m) => m.index + m[0].indexOf("\\")));
  let sure = false;
  let start = 0;
  /** The quote that is open, as far as the line has been read. */
  let open: string | null = null;
  let read = 0;
  const mended = written.replace(CODE_OR_BREAK, (it, marks: string | undefined, slashes: string, tabs: string, at: number) => {
    const end = at + it.length;
    open = quoteAfter(open, written, read, at);
    read = end;
    if (marks !== undefined) return it;
    // Code in a block, that writes a break itself.
    if (slashes.length % 2 === 0) return it.replaceAll("\\\\", "\\");
    if (open !== null || meantAsWritten(written.slice(Math.max(start, at - LOOK_BACK), at), written.slice(end - tabs.length, end + 80))) return it;
    sure ||= likely.has(at);
    start = end;
    // A formula's row ends in two of its own.
    return `${slashes.slice(1)}\n${"\t".repeat(tabs.length / 2)}`;
  });
  return sure ? mended : text;
}

/** The same in a cell, where code may have any number of marks. */
const CODE_OR_BREAK_IN_CELL = /(?<!`)(`+)(?!`)[^`]+\1(?!`)|(?<!\\)\\(?:r\\n|n)(?:\\t)*/g;
/** What begins a line in a cell, and not the rest of a folder's name. */
const STARTS_LINE = /^(?:\\n)*["'“‘„«(¿¡*_~`[]*(?:[\p{Lu}\p{Lo}\p{N}\p{Extended_Pictographic}•→]|[*+-] )/u;
/** As much after a break as is looked at. */
const LOOK_AHEAD = 80;

/** Where a cell's words begin and end, without the spaces and breaks around them. */
function wordsIn(cell: string): { from: number; to: number } {
  const from = /^(?:\s|\\r\\n|\\n)*/.exec(cell)![0].length;
  let to = cell.length;
  for (;;) {
    if (to > from && /\s/.test(cell[to - 1]!)) to--;
    else if (to - 2 >= from && cell.startsWith("\\n", to - 2)) to -= to - 4 >= from && cell.startsWith("\\r", to - 4) ? 4 : 2;
    else return { from, to };
  }
}

/** Whether a break in a cell is part of a folder's name, or of what a program writes. */
function inName(before: string, after: string): boolean {
  const [start, end] = [/\S*$/.exec(before.slice(-LOOK_AHEAD))![0], /^\S*/.exec(after)![0]];
  // A drive, a server, or more of the folders after it; "%d\n".
  if (/^["'(]?(?:[a-z]:|\\\\)/i.test(start) || /\\(?![nrt\\|])\p{L}/u.test(end) || /%[a-z]$/i.test(start)) return true;
  // ~\notes, ..\new; and a pattern, such as [\n\r]+ or \n{2}.
  if (/^(?:~|\.{1,2}|%\w+%)$/.test(start) || /[[/^|(]$/.test(before) || /^(?:[?{\]/]|\+(?! \S)|\*(?![ *\p{L}]))/u.test(after)) return true;
  // docs\new, alone in its cell.
  return /\p{L}$/u.test(start) && /^\p{Ll}/u.test(end) && !/\s\S/.test(after);
}

/**
 * The same in a table's cells (decision 0207). The text around them has real breaks, one after each row, so nothing is
 * told by those; but a cell can't have one, so a break in it is written out or as `<br>`, which is what it becomes.
 * At least one in the table must be before what begins a line; one at either end of a cell is what the cell says.
 */
function breaksInCells(text: string): string {
  if (!text.includes("\\n")) return text;
  const lines = text.split("\n");
  for (const { start, end } of read(lines).tables) {
    let sure = false;
    const mended = lines.slice(start, end).map((line) =>
      line
        .split(/(?<!\\)\|/)
        .map((cell) => {
          if (!cell.includes("\\n")) return cell;
          const { from, to } = wordsIn(cell);
          let open: string | null = null;
          let seen = 0;
          let begins = 0;
          return cell.replace(CODE_OR_BREAK_IN_CELL, (it, marks: string | undefined, at: number) => {
            const past = at + it.length;
            open = quoteAfter(open, cell, seen, at);
            seen = past;
            if (marks !== undefined || at < from || at >= to) return it;
            const [before, after] = [cell.slice(Math.max(begins, at - LOOK_BACK), at), cell.slice(past, past + LOOK_AHEAD)];
            if (open !== null || meantAsWritten(before, after) || inName(before, after)) return it;
            sure ||= STARTS_LINE.test(after);
            begins = past;
            return "<br>";
          });
        })
        .join("|"),
    );
    if (sure) lines.splice(start, end - start, ...mended);
  }
  return lines.join("\n");
}

/** A title or a heading's words, to compare: models write curly quotes for straight ones, and marks around a name. */
const plain = (words: string) =>
  words.normalize("NFC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/^[\s*_`]+|[*_`]+$/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/** A heading's line may be longer than the title by its marks. */
const MARKS = 40;

/** A new page's text without headings at its start that only say its title again: the page shows that above its text (decision 0146). */
function withoutTitle(title: string, markdown: string): string {
  // Refused later; comparing it could take seconds.
  if (title.length > MAX_TITLE) return markdown;
  const name = plain(title);
  let text = markdown;
  for (;;) {
    const from = /^(?:[ \t]*\r?\n)*/.exec(text)![0].length;
    const end = text.indexOf("\n", from);
    const line = text.slice(from, end === -1 ? undefined : end).trimEnd();
    const words = line.length > title.length + MARKS ? undefined : /^ {0,3}#{1,6}[ \t]+(.*)$/.exec(line)?.[1];
    // Without closing marks, which stand apart: "# Plan #" is Plan, and "# C#" is C#.
    if (words === undefined || name === "" || plain(words.replace(/[ \t]+#+$/, "")) !== name) return text;
    text = end === -1 ? "" : text.slice(end + 1).replace(/^(?:[ \t]*\r?\n)+/, "");
  }
}

const hasValues = (cells: unknown): boolean => typeof cells === "object" && cells !== null && Object.keys(cells).length > 0;
