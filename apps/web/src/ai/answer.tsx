import { Fragment, type ReactNode } from "react";

/**
 * A chat answer's words as the panel shows them (decision 0144). The model works with ids and may write them, and may
 * mark a name bold though it is asked not to. Pages are shown by title, as links in the app; a proposal's id, which
 * means nothing to a person, is left out; and bold is bold. Everything else stays as written, as text: no Markdown is
 * rendered, so nothing in an answer becomes an image, a link to elsewhere or a script (decision 0082).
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
};

/** A card's id, or the short one the model knows a new page's card by. */
const PROPOSAL = "pr_(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\\d{1,2})(?![\\w-])";
/** Bold that is a proposal's id and nothing else. */
const ONLY_PROPOSAL = new RegExp(`^\`?${PROPOSAL}\`?$`, "i");
/** A space of any kind on one line: models write narrow and unbroken ones too. */
const SPACE = String.raw`[^\S\n]`;
/** What may stand before an id in its brackets: "(page ID: p_…)". */
const LABEL = String.raw`(?:(?:page|row|database|proposal)${SPACE}+)?(?:id\b:?${SPACE}*)?`;
/** In order: a block of code, a page link, bold, code, an id in brackets, a proposal's id, a page's id. */
const PART = new RegExp(
  [
    "```[^]*?(?:```|$)",
    String.raw`\[([^\]\n]{1,500})\]\((?:fw-page:((?:[^()\n]|\([^()\n]{0,100}\)){1,200})|(p_[\w-]{1,64}))\)`,
    String.raw`\*\*(?=[^\s*])([^\n]{0,1000}?[^\s*])\*\*(?!\*)`,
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

/** Whether two stars at `at` can start bold: not in a sum, a path, or a pattern for files, as `**` + `/*.ts` is. */
const startsBold = (text: string, at: number) => !/[\w/\\*)\]`.=]/.test(text[at - 1] ?? " ") && !/^(?:[\s/\\*]|\.[a-z])/.test(text.slice(at + 2, at + 4));

/** The words without an id, a link or a mark that is still being written at their end. */
function settled(text: string): string {
  const at = Math.max(0, text.length - 700);
  const tail = text
    .slice(at)
    .replace(/\[[^\]\n]{1,500}\](?:\((?:fw-page:[^)\n]{0,200}|[fp][\w:-]*)?)?$/, "")
    .replace(UNFINISHED, "$1")
    .replace(/\*+$/, (marks, i: number, all: string) => (/\S/.test(all[i - 1] ?? " ") ? marks : ""))
    .replace(/([^*])\*$/, "$1");
  const whole = text.slice(0, at) + tail;
  // Bold from its first mark, not only once the last one comes.
  const from = whole.lastIndexOf("\n") + 1;
  const line = whole.slice(from).replace(/`[^`]*`/g, (code) => " ".repeat(code.length));
  const open = line.lastIndexOf("**");
  return line.split("**").length % 2 === 0 && open + 2 < line.length && startsBold(whole, from + open) ? `${whole.trimEnd()}**` : whole;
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

export function answerText(text: string, view: AnswerView): ReactNode[] {
  const wide = widened(text);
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
    const [whole, label, marked, plain, strong, bracketed, proposal, bare] = m;
    const at = m.index;
    const joined = JOINED.test(text[at - 1] ?? " ");
    const linked = marked ?? plain;
    let shown: ReactNode[] | null = null;
    // Short, it may be anything: a new page's card only where there are that many.
    const cardId = proposal ?? bracketed ?? (strong !== undefined && ONLY_PROPOSAL.test(strong) ? strong.replaceAll("`", "") : undefined);
    const other = cardId !== undefined && /^pr_\d{1,2}$/i.test(cardId) && view.hasCard?.(cardId.toLowerCase()) !== true;
    let from = at;
    if (linked !== undefined) {
      const words = label!.replaceAll("**", "");
      // A page that is only proposed, by its title or its card's id: there is nothing to open yet. An imported page's id
      // has no underscore.
      if (marked !== undefined && named(marked) === undefined && !/^p(?:_[\w-]{1,62}|[\w-]{22})$/.test(marked)) shown = /^`?pr?_[\w-]+`?$/.test(words) ? ["the card below"] : [<Fragment key={at}>{parts(words, view)}</Fragment>];
      else if (marked !== undefined || named(linked) !== undefined || isMade(linked)) shown = [link(at, linked, /^`?p_[\w-]+`?$/.test(words) ? (named(linked) ?? "page") : words)];
    } else if (strong !== undefined) {
      if (startsBold(text, at) && !/[\w*/]/.test(text[at + whole.length] ?? " ")) shown = [<strong key={at}>{parts(strong, view)}</strong>];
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
        const told = says(text.slice(Math.max(0, at - title.length - 20), at), title) || text.slice(Math.max(0, at - 90), at).replace(/\*+$/, "").endsWith(`](fw-page:${bracketed})`);
        shown = told ? [] : [open, link(at, bracketed, title), close];
      } else if (isMade(bracketed) && !called) shown = [];
    } else if (bare !== undefined && !joined) {
      const title = named(bare);
      if (title !== undefined) shown = [link(at, bare, title)];
    }
    if (shown === null) {
      // Not what it looked like: as written, though what is in it may be. Code is as written throughout.
      if (whole.startsWith("`") && bare === undefined && proposal === undefined) continue;
      re.lastIndex = at + (strong !== undefined ? 2 : 1);
      continue;
    }
    if (from > last) out.push(text.slice(last, from));
    out.push(...shown);
    last = at + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
