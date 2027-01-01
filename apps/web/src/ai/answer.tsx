import { Fragment, type ReactNode } from "react";

/**
 * A chat answer's words as the panel shows them (decision 0144). The model works with ids and may write them, and may
 * mark a name bold though it is asked not to. Pages are shown by title, as links in the app; a proposal's id, which
 * means nothing to a person, is left out; bold is bold, italics are italic, and a list's stars are dashes (decision
 * 0194). Everything else stays as written, as text: no other Markdown is rendered, so nothing in an answer becomes an
 * image, a link to elsewhere or a script (decision 0082).
 */
export type AnswerView = {
  /** A page's title now; undefined for one the app doesn't know. */
  titleOf: (pageId: string) => string | undefined;
  pageHref: (pageId: string) => string;
  open: (pageId: string) => void;
  /** Whether a proposal's card is shown under this answer. */
  hasCard?: (proposalId: string) => boolean;
  /** Whether more words may come: an id or a mark cut short at the end waits for the rest. */
  writing?: boolean;
  /** What the person asked in this conversation: their own AI app has the same tools, and they may ask about those by name. */
  asked?: string;
};

/** A card's id, or the short one the model knows a new page's card by. */
const PROPOSAL = "pr_(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\\d{1,2})(?![\\w-])";
/** Bold that is a proposal's id and nothing else. */
const ONLY_PROPOSAL = new RegExp(`^\`?${PROPOSAL}\`?$`, "i");
/** A space of any kind on one line: models write narrow and unbroken ones too. */
const SPACE = String.raw`[^\S\n]`;
/** What may stand before an id in its brackets: "(page ID: p_…)". */
const LABEL = String.raw`(?:(?:page|row|database|proposal|proposed)${SPACE}+)?(?:id\b:?${SPACE}*)?`;
/** Italics hold no bold; a star in a line of code inside them is the code's. */
const ITALIC = String.raw`\*(?=[^\s*])((?:[^*${"`"}\n]|${"`"}[^${"`"}\n]{1,200}${"`"}){0,1000}?(?:[^\s*${"`"}]|${"`"}[^${"`"}\n]{1,200}${"`"}))\*(?!\*)`;
/** In order: a block of code, a page link, bold, italics, code, an id in brackets, a proposal's id, a page's id. */
const PART = new RegExp(
  [
    "```[^]*?(?:```|$)",
    String.raw`\[([^\]\n]{1,500})\]\((?:fw-page:((?:[^()\n]|\([^()\n]{0,100}\)){1,200})|(p_[\w-]{1,64}))\)`,
    String.raw`\*\*(?=[^\s*])([^\n]{0,1000}?[^\s*]\*?)\*\*(?!\*)`,
    ITALIC,
    "`(?!(?:pr?_|fw-page:)[\\w-]+`)[^`\\n]+`",
    String.raw`${SPACE}?[(（]${LABEL}${"`?"}(?:fw-page:)?(${PROPOSAL}|p_[\w-]{1,64})${"`?"}[)）]`,
    String.raw`${"`?"}(${PROPOSAL})${"`?"}`,
    String.raw`${"`?"}(?:fw-page:)?(p_[\w-]{1,64})${"`?"}`,
  ].join("|"),
  "gi",
);
/** Whether an id the app doesn't know is one it made, and not a name in someone's code. */
const isMade = (id: string) => /^p_[\w-]{16,}$/.test(id) && /[A-Z0-9]/.test(id);
/** What an id isn't part of: a word, a path or an address goes on. */
const JOINED = /[\w/\\=#?&.@%-]/;

/** What comes just after one star that stands for itself: "COUNT(*)", "“*”", "10%*, up from 8%*". */
const ALONE = /[)\]}”’»|,.;:!?、。，）]/;
/**
 * Whether the `stars` at `at` can start bold (two) or italics (one): not in a sum, a path, or a pattern for files, as
 * `**` + `/*.ts` is.
 */
const starts = (text: string, at: number, stars: number) => {
  const [before, after] = [text[at - 1] ?? " ", text[at + stars] ?? " "];
  if (stars === 1 && (ALONE.test(after) || (/["']/.test(after) && after === before))) return false;
  return !/[\w/\\*)\]`.=]/.test(before) && !/^(?:[\s/\\*]|\.[a-z])/.test(text.slice(at + stars, at + stars + 2));
};

/** The words without an id, a link or a mark that is still being written at their end. */
function settled(text: string): string {
  const at = Math.max(0, text.length - 700);
  const tail = text
    .slice(at)
    .replace(/\[[^\]\n]{1,500}\](?:\((?:fw-page:[^)\n]{0,200}|[fp][\w:-]*)?)?$/, "")
    .replace(UNFINISHED, "$1")
    .replace(/\*+$/, (marks, i: number, all: string) => (/\S/.test(all[i - 1] ?? " ") ? marks : ""))
    .replace(/([^*])\*$/, "$1")
    .replace(/(^|\n)[^\S\n]*\*[^\S\n]*$/, "$1");
  const whole = text.slice(0, at) + tail;
  if (whole.split("```").length % 2 === 0) return whole;
  // Bold, or italic, from its first mark, not only once the last one comes.
  const from = whole.lastIndexOf("\n") + 1;
  const line = whole.slice(from).replace(/`[^`]*`/g, (code) => " ".repeat(code.length));
  const canStart = (at: number, stars: number) => at >= 0 && at + stars < line.length && starts(whole, from + at, stars);
  const two = line.split("**").length % 2 === 0 ? line.lastIndexOf("**") : -1;
  const one = line
    .replaceAll("**", "  ")
    .replace(new RegExp(ITALIC, "g"), (found, _words, at: number) => (starts(whole, from + at, 1) ? " ".repeat(found.length) : found))
    .lastIndexOf("*");
  const [bold, italic] = [canStart(two, 2), canStart(one, 1) && one > two];
  if (!bold && !italic) return whole;
  // Code still open in italics is closed with them, or its star would be the code's.
  const code = italic && line.lastIndexOf("`") > one ? "`" : "";
  const words = code === "" ? whole.trimEnd() : whole.trimEnd().replace(/\s*`$/, "");
  return `${words}${words.length > from + line.lastIndexOf("`") ? code : ""}${italic ? "*" : ""}${bold ? "**" : ""}`;
}
const UNFINISHED = new RegExp(String.raw`(^|[\s"“'*:(（])(?:${SPACE}*[(（]${LABEL})?${"`?"}(?:fw-[page]{0,4}|fw-page:(?:p[\w-]*)?|pr?_[\w-]*)${"`?"}$`, "i");

/** Code, which stays as written; or a space narrower than a letter's gap, outside a number. */
const NARROW = /```[^]*?(?:```|$)|`[^`\n]+`|[\u2006-\u200a\u202f]/g;
/**
 * Narrow spaces as wide as any other (decision 0144): "is\u202f5" looks like "is5". One between two digits stays, as it
 * holds a number together; after a number or before a mark, the line still doesn't break there.
 */
const widened = (text: string): string =>
  text.replace(NARROW, (found, at: number) => {
    if (found.startsWith("`")) return found;
    const [before, after] = [text[at - 1] ?? "", text[at + 1] ?? ""];
    if (/\d/.test(before)) return /\d/.test(after) ? found : "\u00a0";
    return /[!?;:%»]/.test(after) ? "\u00a0" : " ";
  });

/** Models write other hyphens in an id than it has, and then nothing knows it. */
const HYPHENS = "\u2010-\u2013\u2212";
const HYPHENED = new RegExp(`\\b(?:pr_[0-9a-f]{8}(?:[${HYPHENS}-][0-9a-f]{4}){3}[${HYPHENS}-][0-9a-f]{12}|p_[\\w${HYPHENS}-]{22})(?![\\w-])`, "gi");
const HYPHENED_SO_FAR = new RegExp(`\\bpr?_[\\w${HYPHENS}-]+$`, "i");
const plainHyphens = (id: string) => id.replace(new RegExp(`[${HYPHENS}]`, "g"), "-");
/** Chat's tools, which a person doesn't know by name. */
const marked = (names: string) => `(?:\\*{1,2}|\`)?(?:${names})(?:\\*{1,2}|\`)?(?![\\w-])`;
const NAMES = "list_pages|get_page|get_database|get_rows|summarize_rows|app_help|create_page|create_database|create_row|update_row|update_page|append_to_page|rename_page|add_calendar|public_holidays";
const TOOL = marked(`search|${NAMES}`);
/** "search" is a word too: "using get_rows, search found nothing". After another, it is a tool where nothing follows it. */
const NEXT_TOOL = `(?:${marked(NAMES)}|\`search\`|search(?=\\s*(?:[.,;:!?)]|$|\\n)))`;
const TOOLS = String.raw`${TOOL}(?:(?:,${SPACE}and|,|${SPACE}and)${SPACE}${NEXT_TOOL})*`;
/** "(get_rows)", and "using `get_rows` and `search`": what was done is said without them. */
const TOOLS_USED = [
  new RegExp(String.raw`${SPACE}?[(](?:(?:using|via|with|from|by)${SPACE})?${TOOLS}[)]`, "g"),
  new RegExp(String.raw`${SPACE}(?:and${SPACE}ran|using|via|with|through|by${SPACE}(?:calling|running|using))${SPACE}(?:the${SPACE})?${TOOLS}(?:${SPACE}(?:tools?|functions?|calls?)\b)?`, "g"),
];
const ABOUT_TOOLS = /\b(?:mcp|api|tools?)\b|\w_\w/i;
/** A card's id where a sentence speaks of it as one, in the ways models do; and what is said in its place, "$3" being the id. */
const CARD_ID = String.raw`((?:\*{1,2}|${"`"})?${PROPOSAL}(?:\*{1,2}|${"`"})?)`;
const THING = "(?:page|row|database|proposal|proposed)";
const ID_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  // "a page with ID pr_1"; "proposed under the ID pr_1"; "buy cake – id pr_…". Not the first of several.
  [new RegExp(String.raw`(${SPACE}with${SPACE}(?:the${SPACE}|an${SPACE})?|${SPACE}[–—-]${SPACE})(${THING}${SPACE})?id:?${SPACE}${CARD_ID}(?!,?${SPACE}?(?:and|or)?${SPACE}[*${"`"}]*pr_)`, "gi"), ""],
  [new RegExp(String.raw`(\bproposed)${SPACE}under()${SPACE}(?:the${SPACE}|an${SPACE})?(?:${THING}${SPACE})?id:?${SPACE}${CARD_ID}`, "gi"), "$1"],
  // "The change is proposed as ID pr_…"; "The new row has id pr_…".
  [new RegExp(String.raw`(${SPACE}as)${SPACE}(${THING}${SPACE})?(?:id:?${SPACE})?${CARD_ID}`, "gi"), "$1 $3"],
  [new RegExp(String.raw`(${SPACE})has${SPACE}(${THING}${SPACE})?id:?${SPACE}${CARD_ID}`, "gi"), "$1is $3"],
  // "Its ID is pr_1".
  [new RegExp(String.raw`(\bit)s${SPACE}(${THING}${SPACE})?id${SPACE}is:?${SPACE}${CARD_ID}`, "gi"), "$1 is $3"],
  // "The proposed ID is pr_1".
  [new RegExp(String.raw`(\bpropos)ed${SPACE}id(${SPACE}is:?${SPACE}|:${SPACE})${CARD_ID}`, "gi"), "$1al$2$3"],
  // "The new page id is pr_1"; "Page ID: pr_1"; "The proposal ID for the table is pr_…". In brackets, all of it goes below.
  [new RegExp(String.raw`((?:^|[^(\w])${THING})${SPACE}id((?:${SPACE}for${SPACE}[^.\n]{1,60}?)?${SPACE}is:?${SPACE}|:${SPACE})${CARD_ID}`, "gi"), "$1$2$3"],
  // "for the proposed database ID pr_…"; "It goes under database ID pr_…".
  [new RegExp(String.raw`(\bthe${SPACE}(?:new${SPACE}|proposed${SPACE})?(?:page|row|database))${SPACE}id()${SPACE}${CARD_ID}`, "gi"), "$1"],
  [new RegExp(String.raw`()()\b(?:page|row|database)${SPACE}id${SPACE}${CARD_ID}`, "gi"), "$3"],
  // "It has an ID of pr_…".
  [new RegExp(String.raw`(${SPACE})(?:an?|the)${SPACE}id()(?:${SPACE}of|:)?${SPACE}${CARD_ID}`, "gi"), "$1$3"],
];
/** What stays as written: a block of code, code in a line, and a link with its title. */
const KEPT = /```[^]*?(?:```|$)|`[^`\n]+`|\[[^\]\n]{1,500}\]\([^\n)]{1,250}\)/g;
/** Code in a line that is only a tool or an id, as a model marks them: that is no code to a person. */
const ONLY_NAMED = new RegExp(`^(?:${TOOL}|\`(?:pr|p)_[\\w-]+\`)$`);
/** The words without what only the model knows: its tools, and ids as ids (decision 0188). */
function untechnical(text: string, view: AnswerView): string {
  // Short, it may be anything: a new page's card only where there are that many.
  const isCard = (id: string) => !/^pr_\d{1,2}$/i.test(id) || view.hasCard?.(id.toLowerCase()) === true;
  const used = ABOUT_TOOLS.test(view.asked ?? "") ? [] : TOOLS_USED;
  const tidy = (words: string): string => {
    let out = words;
    for (const tools of used) out = out.replace(tools, (whole) => (whole.includes("_") ? "" : whole));
    for (const [said, instead] of ID_WORDS)
      out = out.replace(said, (whole: string, one: string, two: string | undefined, id: string) => (isCard(id.replace(/[*`]/g, "")) ? instead.replace(/\$([123])/g, (_, n: string) => [one, two ?? "", id][Number(n) - 1]!) : whole));
    return out;
  };
  let known = text.replace(/```[^]*?(?:```|$)|[^]+?(?=```|$)/g, (part) => (part.startsWith("```") ? part : part.replace(HYPHENED, plainHyphens)));
  if (view.writing === true) known = known.slice(0, -60) + known.slice(-60).replace(HYPHENED_SO_FAR, plainHyphens);
  let out = "";
  let from = 0;
  for (const kept of known.matchAll(KEPT)) {
    if (ONLY_NAMED.test(kept[0])) continue;
    out += tidy(known.slice(from, kept.index)) + kept[0];
    from = kept.index + kept[0].length;
  }
  return out + tidy(known.slice(from));
}

/** A list whose lines start with stars, with the dashes the others have. A block of code stays as written. */
const LISTED = /```[^]*?(?:```|(?![^]))|^([^\S\n]*)\*(?=[^\S\n]+(?!\*(?:\s|$))\S)/gm;
const dashed = (text: string): string => text.replace(LISTED, (found, indent: string | undefined) => (indent === undefined ? found : `${indent}-`));

export function answerText(text: string, view: AnswerView): ReactNode[] {
  const wide = dashed(untechnical(widened(text), view));
  return parts(view.writing === true ? settled(wide) : wide, view);
}

/** To compare a title by: models write curly quotes for straight ones, and marks around it. */
const sayable = (words: string) => words.replace(/[‘’]/g, "'").replace(/[\s*"'`”]+$/, "").replace(/\s/g, " ").toLowerCase();
/** Whether `title` stands at the end of `before`, as a name of its own and not the end of a longer word. */
function says(before: string, title: string): boolean {
  const [words, name] = [sayable(before), sayable(title)];
  return words.endsWith(name) && !/[\p{L}\p{N}]$/u.test(words.slice(0, words.length - name.length));
}

function parts(text: string, view: AnswerView): ReactNode[] {
  const out: ReactNode[] = [];
  const link = (at: number, pageId: string, label: string) => (
    <a
      key={at}
      href={view.pageHref(pageId)}
      onClick={(e) => {
        e.preventDefault();
        view.open(pageId);
      }}
    >
      {label}
    </a>
  );
  const named = (pageId: string) => {
    const title = view.titleOf(pageId);
    return title === undefined ? undefined : title.trim() || "Untitled";
  };
  const re = new RegExp(PART);
  let last = 0;
  /** How much of the words before a proposal's id goes with it, where they said "proposal" or "proposal ID" already; 0 for none. */
  const saidBefore = (at: number) => /\bproposal((?:[^\S\n]id)?[^\S\n])$/i.exec(text.slice(Math.max(last, at - 20), at))?.[1]!.length ?? 0;
  /**
   * Writes the words up to a proposal's id at `at` without calling it one: "The proposal ID is pr_…" says "The proposal
   * is", and "(ID pr_…, below)" starts "(".
   */
  const beforeId = (at: number) => {
    const before = text.slice(Math.max(last, at - 24), at);
    const id = /(\bproposal)([^\S\n]id)(?::[^\S\n]?|[^\S\n]is:?[^\S\n])$/i.exec(before) ?? /([(（])(id:?[^\S\n]*)$/i.exec(before);
    if (id === null) return;
    const start = at - id[0].length + id[1]!.length;
    if (start > last) out.push(text.slice(last, start));
    last = start + id[2]!.length;
  };
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const [whole, label, marked, plain, bold, italic, bracketed, proposal, bare] = m;
    const strong = bold ?? italic;
    const stars = bold !== undefined ? 2 : 1;
    const at = m.index;
    const joined = JOINED.test(text[at - 1] ?? " ");
    const linked = marked ?? plain;
    let shown: ReactNode[] | null = null;
    // Short, it may be anything: a new page's card only where there are that many.
    const cardId = proposal ?? bracketed ?? (strong !== undefined && ONLY_PROPOSAL.test(strong) ? strong.replaceAll("`", "") : undefined);
    const other = cardId !== undefined && /^pr_\d{1,2}$/i.test(cardId) && view.hasCard?.(cardId.toLowerCase()) !== true;
    let from = at;
    if (linked !== undefined) {
      const words = label!.replaceAll("**", "").replace(/^\*([^*]+)\*$/, "$1");
      // A page that is only proposed, by its title or its card's id: there is nothing to open yet. An imported page's id
      // has no underscore.
      if (marked !== undefined && named(marked) === undefined && !/^p(?:_[\w-]{1,62}|[\w-]{22})$/.test(marked)) shown = /^`?pr?_[\w-]+`?$/.test(words) ? ["the card below"] : [<Fragment key={at}>{parts(words, view)}</Fragment>];
      else if (marked !== undefined || named(linked) !== undefined || isMade(linked)) shown = [link(at, linked, /^`?p_[\w-]+`?$/.test(words) ? (named(linked) ?? "page") : words)];
    } else if (strong !== undefined) {
      if (starts(text, at, stars) && !/[\w*/]/.test(text[at + whole.length] ?? " ")) shown = [bold !== undefined ? <strong key={at}>{parts(strong, view)}</strong> : <em key={at}>{parts(strong, view)}</em>];
      if (shown !== null && ONLY_PROPOSAL.test(strong) && !other) {
        if (saidBefore(at) > 0) [shown, from] = [[], at - saidBefore(at)];
        else beforeId(at);
      }
    } else if (other) {
      shown = null;
    } else if (proposal !== undefined) {
      // Bare, it may be all a sentence says: "I made pr_…".
      if (!joined) {
        shown = [view.hasCard?.(proposal.toLowerCase()) === true ? "the card below" : "the proposal"];
        beforeId(at);
      }
      // "The proposal pr_… waits": said already, so the space before the id goes with it.
      if (saidBefore(at) > 0) [shown, from] = [[], at - saidBefore(at)];
    } else if (bracketed !== undefined) {
      const title = named(bracketed);
      const [open, close] = [whole.slice(0, whole.search(/[(（]/) + 1), whole.at(-1)!];
      const called = open.length === 1 && /\w/.test(text[at - 1] ?? " ");
      if (/^pr_/i.test(bracketed)) shown = [];
      else if (title !== undefined) {
        // Said once, where the title or a link to the page stands just before it.
        const before = text.slice(Math.max(0, at - title.length - 20), at);
        const told = says(before, title) || says(before.replace(/\s(?:page|database|table|row)$/i, ""), title) || text.slice(Math.max(0, at - 90), at).replace(/\*+$/, "").endsWith(`](fw-page:${bracketed})`);
        shown = told ? [] : [open, link(at, bracketed, title), close];
      } else if (isMade(bracketed) && !called) shown = [];
    } else if (bare !== undefined && !joined) {
      const title = named(bare);
      if (title !== undefined) shown = [link(at, bare, title)];
    }
    if (shown === null) {
      // Not what it looked like: as written, though what is in it may be. Code is as written throughout.
      if (whole.startsWith("`") && bare === undefined && proposal === undefined) continue;
      re.lastIndex = at + stars;
      continue;
    }
    if (from > last) out.push(text.slice(last, from));
    out.push(...shown);
    last = at + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
