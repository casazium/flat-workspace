import { MAX_EARLIER, shortInput, type EarlierProposal } from "@workspace/ai/earlier";
import { MAX_MESSAGE } from "@workspace/ai/prompts";
import { useEffect, useId, useReducer, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { beyondChat, claimsChange, onlyAsks } from "@workspace/ai/claims";
import { useStill } from "../ui/still.ts";
import { knownFigures, learnFigures, restyled } from "./figures.ts";
import { useOnline } from "../workspace/online.ts";
import { answerText } from "./answer.tsx";
import { NewTable, wrongCount } from "./NewTable.tsx";
import { Working } from "./Working.tsx";
import { SERVER_AWAY, type AiStatus, type ApplyRequest, type ChatLine, type ChatMessage, type ChatProposal, type ChatRequest } from "../workspace/api.ts";

/**
 * Chat (M6 PR 2c; docs/design/m6-ai-mcp.md, "Chat"; decision 0082). The person asks about the workspace; the answer
 * streams in with the pages it read. A change the model wants is shown as a proposal and made only when the person
 * clicks Apply, as their own change, then. The conversation lives here, in this tab: the server keeps none of it.
 */
export type ChatPanelProps = {
  /**
   * Closed but kept: the conversation and its proposals stay for when it opens again (on a phone the page is out of
   * reach behind the panel, so a person closes it to look, then comes back to Apply).
   */
  hidden?: boolean;
  /** What the server says about AI here; null while it hasn't said. */
  status: AiStatus | null;
  /** Whether there's a connection; the browser's word when not given. */
  online?: boolean | undefined;
  /** The page open beside the chat, sent with each question; null where none is. */
  pageId: string | null;
  /** Whether that page is one of the reader's own Private pages. */
  privatePage: boolean;
  /** A sheet over the screen, on a phone, rather than a panel beside the page. */
  narrow: boolean;
  ask: (request: ChatRequest, signal: AbortSignal, onLine: (line: ChatLine) => void) => Promise<void>;
  apply: (request: ApplyRequest) => Promise<Record<string, string>>;
  allowPrivate: () => Promise<void>;
  /** A page's address, for links to it. */
  pageHref: (pageId: string) => string;
  onOpenPage: (pageId: string) => void;
  /** A page's title as the sidebar has it now, for an answer that names it by id; undefined where it isn't there. */
  titleOf?: (pageId: string) => string | undefined;
  onClose: () => void;
  /** Asks the server about AI again: an answer was refused because AI was turned off or its key stopped working. */
  onStale?: () => void;
  /** Whether an answer is being written, as it starts and ends, for a sign of it while the panel is closed. */
  onWorking?: (working: boolean) => void;
};

/** The earlier conversation the server takes: at most this many messages and characters, the latest kept. */
export const MAX_SENT_MESSAGES = 60;
export const MAX_SENT_CHARS = 200_000;
/** One earlier answer as sent back, at most (the server takes twice a question's length). */
const MAX_SENT_ANSWER = MAX_MESSAGE * 2;

/** Refusals that mean what the app was told about AI here is out of date. */
const STALE = new Set(["off", "plan", "not-set-up", "key-broken", "key", "private"]);
/**
 * What a tool did. Said as done: reading takes a moment, and what the person waits for after it is the model, for up to
 * a minute.
 */
const STEP: Record<string, string> = {
  search: "Searched the workspace. Thinking",
  list_pages: "Looked through the pages. Thinking",
  get_page: "Read a page. Thinking",
  get_database: "Read a database. Thinking",
  get_rows: "Read rows. Thinking",
  summarize_rows: "Worked out the figures. Thinking",
  public_holidays: "Looked up the holidays. Thinking",
  app_help: "Looked up how the app works. Thinking",
};
/** Between a card and the words that go with it, which can take as long as the card did. */
const AFTER_CARD = "Finishing the answer";
const UNAVAILABLE: Record<string, string> = {
  guest: "Guests can't use AI in this workspace.",
  off: "AI is off in this workspace.",
  plan: "The workspace's plan has no managed AI: an admin can set the workspace's own key or AI service.",
  "not-set-up": "AI isn't available here.",
  "key-broken": "The workspace's AI key stopped working: an admin must save a new one.",
};

type ProposalState = "open" | "applying" | "applied" | "discarded" | "changed" | "failed" | "replaced";
type Proposed = { proposal: ChatProposal; state: ProposalState; key: string; problem: string | null; made: string | null; /** The same text put elsewhere, which the person can switch to. */ other: ChatProposal | null };
type Answer = { role: "assistant"; text: string; step: string | null; cites: Array<{ pageId: string; title: string }>; proposals: Proposed[]; problem: string | null; done: boolean; /** What it was asked, and with which page open. */ asked?: Asked; /** It asked for a Private page the person hasn't allowed. */ privateOff?: boolean; /** It was asked for by "Ask for it as a change". */ again?: boolean };
/** `sent` is the open page as the server was told it: null for a Private one the person hasn't allowed. */
type Asked = { pageId: string | null; sent: string | null; text: string };
type Entry = { role: "user"; text: string } | Answer;

const newId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
/** What went wrong, for the person; `again` says how to try again once a server that is away is back. */
function messageOf(e: unknown, again: string): string {
  if ((e as { status?: number }).status === 0) return "Chat needs a connection. Try again once you're online.";
  const message = e instanceof Error ? e.message : String(e);
  return message === SERVER_AWAY ? `The server can't be reached right now. ${again}` : message;
}

/** The heading a text starts with. */
const HEADING = /^\s*#{1,6} +([^\s][^\n]{0,199}?)(?: +#+)? *(?:\n|$)/;

/**
 * Text for the end of a page, as a page of its own (decision 0142): small models add to the open page what was asked for
 * as a new one. It is as Private as the page the text was for, and has the text's first heading for a title.
 * `from` is that page: Apply refuses to put the text where others see it if the page has become Private since.
 */
export function asNewPage(p: ChatProposal): ChatProposal | null {
  const v = p.preview;
  if (p.tool !== "edit_page" || p.input["place"] !== "end" || !("removed" in v) || v.private === undefined || v.markdown.trim() === "") return null;
  const text = String(p.input["markdown"]);
  // A # that is text ("\#") reads as a heading's on the card.
  const heading = text.trimStart().split("\n", 1)[0]!.includes("\\#") ? "" : (HEADING.exec(v.markdown)?.[1] ?? "");
  // One with marks in it (a link, bold) would show them in a title.
  const title = /[\\`*_~[\]<>&]/.test(heading) ? "" : heading;
  // Said once: the heading that became the title goes from the text, unless it is all there is.
  const said = title !== "" && HEADING.exec(text)?.[1] === title;
  // Not the spaces before its next line: they may mean code there.
  const rest = (of: string) => (said && of.replace(HEADING, "").trim() !== "" ? of.replace(HEADING, "").replace(/^(?:[ \t]*\r?\n)+/, "") : of);
  return { id: p.id, tool: "create_page", input: { parentId: null, title, markdown: rest(text), private: v.private, from: p.input["pageId"] }, preview: { parent: null, private: v.private, title, markdown: rest(v.markdown) } };
}

/** A new page or database under a page, at the top instead: small models put one under the open page unasked. As Private as it was. */
export function atTop(p: ChatProposal): ChatProposal | null {
  const v = p.preview;
  if ((p.tool !== "create_page" && p.tool !== "create_database") || !("parent" in v) || v.parent === null) return null;
  // One inside a page that isn't made yet was for no page that could have become Private since.
  const { under, ...input } = p.input;
  return { ...p, input: { ...input, parentId: null, private: v.private, ...(under === undefined ? { from: p.input["parentId"] } : {}) }, preview: { ...v, parent: null } };
}

/** The card of the page a new one goes inside, when that page was proposed in the same answer (decision 0173). */
const outerId = (p: ChatProposal): string | null => (typeof p.input["under"] === "string" ? p.input["under"] : null);
/** A page to go inside another, once that one is made: under it by its id. */
function insideMade(p: ChatProposal, made: string): ChatProposal {
  const { under: _under, ...input } = p.input;
  const v = p.preview;
  return { ...p, input: { ...input, parentId: made }, preview: "parent" in v && v.parent !== null ? { ...v, parent: { ...v.parent, id: made } } : v };
}
const waits = (p: Proposed) => p.state === "open" || p.state === "failed";
/** The cards still to apply that go inside `root`, at any depth, each after the one it goes inside. */
function insideOf(root: Proposed, list: readonly Proposed[]): Proposed[] {
  const inside = new Set([root.proposal.id]);
  return list.filter((p) => {
    const outer = outerId(p.proposal);
    if (outer === null || !inside.has(outer) || !waits(p)) return false;
    inside.add(p.proposal.id);
    return true;
  });
}

/** What switching a card to `to` is called. */
function switchLabel(to: ChatProposal, from: ChatProposal): string {
  const v = to.preview;
  if (to.tool === "edit_page" && "page" in v) return `Add it to “${v.page.title || "Untitled"}” instead`;
  if (from.tool === "edit_page" || !("parent" in v)) return "Make it a new page instead";
  return v.parent !== null ? `Put it in “${v.parent.title || "Untitled"}” instead` : `Put it at the top of ${v.private ? "your Private pages" : "the workspace"} instead`;
}

/** An answer's proposals with one more. One it replaces stays where it was, without its buttons, so the person sees what became of it. */
const withProposal = (list: readonly Proposed[], proposal: ChatProposal, replaces: string | undefined): Proposed[] => [
  ...list.map((p): Proposed => (p.proposal.id === replaces ? { ...p, state: "replaced" } : p)),
  { proposal, state: "open", key: newId("apply"), problem: null, made: null, other: asNewPage(proposal) ?? atTop(proposal) },
];

/** Whether an answer has the card of this id. The model knows the cards of its new pages as pr_1, pr_2 and so on (decision 0174). */
const hasCard = (a: Answer, id: string): boolean => {
  const nth = /^pr_(\d{1,2})$/.exec(id)?.[1];
  return a.proposals.some((p) => p.proposal.id === id) || (nth !== undefined && Number(nth) >= 1 && a.proposals.filter((p) => p.proposal.tool === "create_page").length >= Number(nth));
};

/** Sent when the person wanted a change and the answer only wrote it. */
export const ASK_FOR_CHANGE = "Make that a change I can apply: propose it with your tools, rather than writing it in your answer.";

/** Sent when a page changed before Apply. */
const ASK_AGAIN = "The page changed before I could apply your change. Read it again and propose the change again.";

/** The same for a database, whose table the server read otherwise than its card shows. */
const ASK_TABLE_AGAIN = "The database on that card couldn't be made as it was shown. Propose it again, with the same columns and as many rows.";

/** A question about a table, whose answer may be too long for having too many rows. */
const ABOUT_TABLE = /\b(?:tables?|databases?|rows?|columns?)\b/i;

/** What an answer proposed, as the server takes it back. A title that was corrected is left out: its correction is there. */
const proposedBy = (a: Answer): EarlierProposal[] =>
  a.proposals.flatMap((p): EarlierProposal[] => {
    const short = shortInput(p.proposal.input);
    if (p.state === "replaced" || short === null) return [];
    return [{ tool: p.proposal.tool, input: short.input, state: p.state, ...(short.cut ? { cut: true } : {}), ...(p.made === null ? {} : { made: p.made }) }];
  });

/** Whether a change proposed in these was applied, or still can be: "I added it" may be said of that one (decision 0170). */
const stands = (entries: readonly Entry[]) => entries.some((e) => e.role === "assistant" && e.proposals.some((p) => p.state !== "discarded" && p.state !== "replaced"));

/** The conversation as the server takes it back: the words and what was proposed, the latest that fit. */
export function sentMessages(entries: readonly Entry[]): ChatMessage[] {
  let left = MAX_EARLIER;
  // From the latest back, so the proposals that go are the latest ones.
  const proposals = entries.map((): EarlierProposal[] => []);
  for (let i = entries.length - 1; i >= 0 && left > 0; i--) {
    const e = entries[i]!;
    if (e.role === "assistant") left -= (proposals[i] = proposedBy(e).slice(-left)).length;
  }
  const all = entries.flatMap((e, i): ChatMessage[] => {
    // A question whose answer came to nothing (refused, stopped, lost) is left out: asked again, it isn't sent twice.
    const next = entries[i + 1];
    if (e.role === "user" && next?.role === "assistant" && next.text.trim() === "" && proposals[i + 1]!.length === 0) return [];
    const text = e.role === "user" ? e.text : e.text.slice(0, MAX_SENT_ANSWER);
    if (proposals[i]!.length > 0) return [{ role: e.role, text, proposals: proposals[i]! }];
    return text.trim() === "" ? [] : [{ role: e.role, text }];
  });
  const kept: ChatMessage[] = [];
  let chars = 0;
  for (let i = all.length - 1; i >= 0 && kept.length < MAX_SENT_MESSAGES; i--) {
    const m = all[i]!;
    chars += m.text.length + (m.proposals === undefined ? 0 : JSON.stringify(m.proposals).length);
    if (chars > MAX_SENT_CHARS) break;
    kept.unshift(all[i]!);
  }
  // The server takes a conversation that ends with the person; one that starts with an answer is read as earlier.
  return kept;
}

/** The titles this conversation has told of, by page: those of pages read, and of pages and rows its cards are about. */
export function titlesIn(entries: Entry[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const e of entries) {
    if (e.role !== "assistant") continue;
    for (const { proposal, made } of e.proposals) {
      const v = proposal.preview;
      const about = "database" in v ? [v.database, v.row] : "parent" in v ? [v.parent] : [v.page];
      for (const it of about) if (it !== null) titles.set(it.id, it.title);
      if ((proposal.tool === "create_page" || proposal.tool === "create_database") && made !== null && "title" in v) titles.set(made, v.title ?? "");
    }
    for (const c of e.cites) titles.set(c.pageId, c.title);
  }
  return titles;
}

/** What a proposal does, in a line. */
export function proposalTitle(p: ChatProposal): string {
  const v = p.preview;
  if (p.tool === "edit_page" && "removed" in v) return v.removed === null ? `Add to “${v.page.title || "Untitled"}”` : `Change “${v.page.title || "Untitled"}”`;
  if (p.tool === "rename_page" && "page" in v && "title" in v) return `Rename “${v.page.title || "Untitled"}” to “${v.title}”`;
  if ((p.tool === "create_page" || p.tool === "create_database") && "parent" in v) {
    const where = v.parent !== null ? ` in “${v.parent.title || "Untitled"}”` : v.private ? " in your Private pages" : " at the top of the workspace";
    return `New ${p.tool === "create_page" ? "page" : "database"} “${v.title || "Untitled"}”${where}`;
  }
  if ("database" in v) return v.row === null ? `New row in “${v.database.title || "Untitled"}”` : `Change “${v.row.title || "Untitled"}” in “${v.database.title || "Untitled"}”`;
  return "A change";
}

/** Phones write curly quotes for straight ones. */
const plainQuotes = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
const WORD = /[\p{L}\p{N}]/u;
/** Scripts written without spaces between words, where a title has no edge to look for. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * Whether `said` names a page by its title, as whole words. It is said of fewer titles than the server finds (decision
 * 0142), since a warning too many costs less than one too few: a title of one word counts only with its capitals, so
 * "make this page shorter" names neither "Page" nor "page"; and none counts beside another capitalised word, which is
 * likely a longer title: "the Launch Plan page" doesn't name "Plan". Scripts without capitals go by the words alone.
 */
function names(said: string, title: string): boolean {
  let [text, find] = [plainQuotes(said), plainQuotes(title.trim())];
  const given = text;
  if ([...find].length < 2) return false;
  if (/\s/.test(find)) [text, find] = [text.toLowerCase(), find.toLowerCase()];
  else if (find === find.toLowerCase() && find !== find.toUpperCase()) return false;
  const joined = (edge: string, next: string) => WORD.test(next) && !UNSPACED.test(edge) && !UNSPACED.test(next);
  for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + 1)) {
    const end = at + find.length;
    if (joined(find[0]!, text[at - 1] ?? " ") || joined(find.at(-1)!, text[end] ?? " ")) continue;
    // A capital at the start of a sentence is no name: "Shorten Plan".
    if (/[^\s.!?:][^\S\n]+\p{Lu}[\p{L}\p{N}]* $/u.test(given.slice(Math.max(0, at - 60), at)) || /^ \p{Lu}/u.test(given.slice(end, end + 3))) continue;
    return true;
  }
  return false;
}

/**
 * The title of the page, database or row a proposal changes, where that isn't the page that was open when the person
 * asked; null where it is, where none was open, or where they named it themselves (decision 0145). A model may take
 * "this page" for one the conversation was about before. A new page goes by the one it is put under.
 */
export function elsewhere(p: ChatProposal, asked: Pick<Asked, "pageId" | "text">): string | null {
  // Nor is a page inside one proposed beside it anywhere else than was asked.
  if (asked.pageId === null || outerId(p) !== null) return null;
  const v = p.preview;
  const about = "database" in v ? [v.row, v.database].filter((it) => it !== null) : "parent" in v ? (v.parent === null ? [] : [v.parent]) : [v.page];
  if (about.length === 0 || about.some((it) => it.id === asked.pageId) || names(asked.text, about[0]!.title)) return null;
  return about[0]!.title.trim() || "Untitled";
}

/** Where an applied proposal's change can be seen. */
const madeAt = (p: ChatProposal, result: Record<string, string>): string | null => result["pageId"] ?? result["rowId"] ?? ("page" in p.preview ? p.preview.page.id : null);

export function ChatPanel({ hidden = false, status, online: given, pageId, privatePage, narrow, ask, apply, allowPrivate, pageHref, onOpenPage, titleOf, onClose, onStale, onWorking }: ChatPanelProps) {
  const browserOnline = useOnline();
  const online = given ?? browserOnline;
  const [chatId, setChatId] = useState(() => newId("chat"));
  const [entries, setEntries] = useState<Entry[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [allowing, setAllowing] = useState(false);
  const [allowProblem, setAllowProblem] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  /** The figures this chat was given: a later answer may repeat one. */
  const figures = useRef(knownFigures());
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  /** Counts the lines the working indicator adds, which the log scrolls for. */
  const [lines, grow] = useReducer((n: number) => n + 1, 0);
  // What the log shows, still while something in it is pressed: words that come over a card, or a scroll to the newest,
  // would move its Apply from under the press, and the click be lost (decision 0171).
  const [shown, working, shownLines] = useStill([entries, busy, lines], log);
  /** Whether the log follows the answer: it does until the person scrolls up to read, and again once back at the end. */
  const following = useRef(true);
  /** Keeps the end of the conversation in sight, unless the person scrolled away from it. */
  const follow = () => {
    const el = log.current;
    if (el !== null && following.current) el.scrollTop = el.scrollHeight;
  };
  useEffect(() => {
    if (!hidden) input.current?.focus();
  }, [hidden]);
  useEffect(() => () => controller.current?.abort(), []);
  // Opened again too: out of sight it has no height to scroll.
  useEffect(follow, [shown, working, shownLines, hidden]);

  /** The latest `onWorking`, so that a new function from the owner isn't a change to tell of. */
  const tell = useRef(onWorking);
  tell.current = onWorking;
  useEffect(() => {
    if (!busy) return;
    tell.current?.(true);
    return () => tell.current?.(false);
  }, [busy]);

  const available = status?.available === true && online;
  /** A Private page goes with the question only where the person allowed it, or the workspace's own AI isn't used. */
  const privateHeld = status?.privateAsked === true && !status.privateAllowed;
  const consentNeeded = privatePage && privateHeld;
  const sentPage = consentNeeded ? null : pageId;

  // As shown: what it offers stands under the log, and would take room from it during a press.
  const last = shown.at(-1);
  /** The latest answer couldn't make a Private page: allowing it is offered here, whichever page is open. */
  const refusedPrivate = last?.role === "assistant" && last.done && last.privateOff === true && status?.privateAsked === true && !status.privateAllowed;

  /** Changes the answer being written: always the last entry. */
  const update = (change: (a: Answer) => Answer) =>
    setEntries((list) => {
      const last = list.at(-1);
      return last === undefined || last.role !== "assistant" ? list : [...list.slice(0, -1), change(last)];
    });

  /** `about`: for a button that asks again, what its answer was asked, whose page and words still say which page is meant. */
  async function send(text: string, about?: Asked, again = false) {
    const words = text.trim();
    if (words === "" || busy || !available) return;
    // Its page may be told by now, if Private pages were allowed since; the server checks it either way.
    const sent = about === undefined || about.pageId === pageId ? sentPage : privateHeld ? about.sent : about.pageId;
    const about_: Asked = { pageId, text: words, ...about, sent };
    const asked: Entry[] = [...entries, { role: "user", text: words }];
    setEntries([...asked, { role: "assistant", text: "", step: null, cites: [], proposals: [], problem: null, done: false, asked: about_, ...(again ? { again } : {}) }]);
    setDraft("");
    setBusy(true);
    const abort = new AbortController();
    controller.current = abort;
    following.current = true;
    // Where this round's words began: a restart drops what came since. A round ends where the model used a tool, and
    // the next round's words start a paragraph of their own.
    let round = 0;
    let between = false;
    let heard = false;
    let text_ = "";
    /** An answer that claimed a change, while it is asked for again: the whole of it, and what came before its last round. */
    let first: { whole: string; before: string } | null = null;
    try {
      await ask({ chatId, pageId: sent, messages: sentMessages(asked), ...(stands(entries) ? { stands: true } : {}) }, abort.signal, (line) => {
        heard = true;
        if (line.type !== "text" && line.type !== "restart" && !between) {
          round = text_.length;
          between = true;
        }
        if (line.type === "text") {
          if (between && text_.trim() !== "" && !/\s$/.test(text_)) text_ += "\n\n";
          between = false;
          text_ += line.text;
          const text = restyled(text_, figures.current);
          update((a) => ({ ...a, text, step: null }));
        } else if (line.type === "restart") {
          // The round's words start again, a paragraph of their own as before.
          // Asked for again twice (decision 0182), it is still the first that comes back.
          if (line.claim === "again") first ??= { whole: text_, before: text_.slice(0, round) };
          text_ = line.claim === "back" && first !== null ? first.before : text_.slice(0, round);
          round = text_.length;
          between = true;
          const text = restyled(text_, figures.current);
          update((a) => ({ ...a, text }));
        } else if (line.type === "figures") {
          learnFigures(figures.current, line.written);
        } else if (line.type === "step") {
          update((a) => ({ ...a, step: STEP[line.tool] ?? "Preparing a change" }));
        } else if (line.type === "cite") {
          update((a) => ({
            ...a,
            step: `Read “${line.title.trim() || "Untitled"}”. Thinking`,
            cites: a.cites.some((c) => c.pageId === line.pageId) ? a.cites : [...a.cites, { pageId: line.pageId, title: line.title }],
          }));
        } else if (line.type === "proposal") {
          first = null;
          update((a) => ({ ...a, step: AFTER_CARD, proposals: withProposal(a.proposals, line.proposal, line.replaces) }));
        } else if (line.type === "private") {
          update((a) => ({ ...a, privateOff: true }));
        } else if (line.type === "error") {
          if (STALE.has(line.code)) onStale?.();
          update((a) => ({ ...a, problem: line.message, step: null }));
        } else {
          update((a) => ({ ...a, step: null, problem: line.stop === "limit" ? (a.problem ?? `The answer reached its length limit.${ABOUT_TABLE.test(about_.text) ? " Ask for fewer rows or columns." : ""}`) : line.stop === "refusal" ? (a.problem ?? "The model declined to answer that.") : a.problem }));
        }
      });
    } catch (e) {
      // Stopped, or cut off, while it was asked for again: the first answer was whole.
      const whole = (first as { whole: string } | null)?.whole;
      if (whole !== undefined) update((a) => ({ ...a, text: restyled(whole, figures.current) }));
      if (!abort.signal.aborted && STALE.has((e as { code?: string }).code ?? "")) onStale?.();
      // Refused before the answer began: the question goes back in the box, to send again as it was.
      if (!heard && !abort.signal.aborted) setDraft((d) => (d === "" ? words : d));
      update((a) => ({ ...a, problem: abort.signal.aborted ? "Stopped." : messageOf(e, "Ask again in a minute."), step: null }));
    } finally {
      update((a) => ({ ...a, done: true, step: null }));
      setBusy(false);
      controller.current = null;
    }
  }

  const setProposal = (id: string, change: Partial<Proposed>) =>
    setEntries((list) => list.map((e) => (e.role !== "assistant" ? e : { ...e, proposals: e.proposals.map((p) => (p.proposal.id === id ? { ...p, ...change } : p)) })));

  /** Only while the card is open: once Apply was sent, the first change may have been made. */
  const switchTo = (p: Proposed, other: ChatProposal) => setProposal(p.proposal.id, { proposal: other, other: p.proposal });

  /** Applies a card, and gives the id of what it made or changed; null when it couldn't. `outer`: the page it goes inside, once made. */
  async function applyOne(p: Proposed, outer: string | null = null): Promise<string | null> {
    // Kept so: tried again after a lost answer, it is the same request.
    const proposal = outer === null || outerId(p.proposal) === null ? p.proposal : insideMade(p.proposal, outer);
    setProposal(p.proposal.id, { proposal, state: "applying", problem: null });
    try {
      // The same key on every try: a retry after a lost answer makes the change once.
      const result = await apply({ chatId, tool: proposal.tool, input: proposal.input, idempotencyKey: p.key });
      const made = madeAt(proposal, result);
      setProposal(p.proposal.id, { state: "applied", made });
      return made;
    } catch (e) {
      const status_ = (e as { status?: number }).status;
      if (status_ === 409) setProposal(p.proposal.id, { state: "changed" });
      else setProposal(p.proposal.id, { state: "failed", problem: messageOf(e, "Press Apply again in a minute: the change is only made once.") });
      return null;
    }
  }

  /** A page and those inside it, outer ones first. Where one can't be made, those inside it stay as they were. */
  async function applyAll(root: Proposed, inside: readonly Proposed[], rootOuter: string | null) {
    for (const p of inside) setProposal(p.proposal.id, { state: "applying", problem: null });
    const made = new Map<string, string | null>([[root.proposal.id, await applyOne(root, rootOuter)]]);
    for (const p of inside) {
      const outer = made.get(outerId(p.proposal)!) ?? null;
      if (outer === null) setProposal(p.proposal.id, { state: "open" });
      made.set(p.proposal.id, outer === null ? null : await applyOne(p, outer));
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(draft);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(draft);
    }
  };
  const applying = entries.some((e) => e.role === "assistant" && e.proposals.some((p) => p.state === "applying"));
  const fresh = () => {
    setEntries([]);
    figures.current = knownFigures();
    setChatId(newId("chat"));
    input.current?.focus();
  };

  const titles = titlesIn(shown);
  let notice: ReactNode = null;
  if (status === null) notice = <p role="status">Checking AI…</p>;
  else if (!status.available) notice = <p role="status">{UNAVAILABLE[status.reason ?? "off"] ?? UNAVAILABLE["off"]}</p>;
  else if (!online) notice = <p role="status">Chat needs a connection. Try again once you're online.</p>;

  return (
    <aside
      className={narrow ? "chat-panel sheet" : "chat-panel"}
      hidden={hidden}
      aria-label="Chat"
      {...(narrow ? { role: "dialog", "aria-modal": true } : {})}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) {
          if (busy) controller.current?.abort();
          else onClose();
        }
      }}
    >
      <header>
        <h2>Chat</h2>
        <button type="button" className="link" onClick={fresh} disabled={busy || applying || entries.length === 0}>
          New chat
        </button>
        <button type="button" className="link" aria-label="Close chat" onClick={onClose}>
          Close
        </button>
      </header>
      <div
        className="chat-log"
        aria-live="polite"
        ref={log}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {shown.length === 0 ? <p className="hint">Ask about your pages and databases, or ask for a change. Changes are only proposed: nothing changes until you apply it.</p> : null}
        {shown.map((entry, i) =>
          entry.role === "user" ? (
            <p key={i} className="chat-you">
              <span className="visually-hidden">You: </span>
              {entry.text}
            </p>
          ) : (
            <div key={i} className="chat-answer" aria-busy={!entry.done}>
              {entry.text === "" ? null : <p className="chat-text">{answerText(entry.text, { titleOf: (id) => titleOf?.(id) ?? titles.get(id), pageHref, open: onOpenPage, hasCard: (id) => hasCard(entry, id), writing: !entry.done, asked: shown.slice(0, i).map((e) => (e.role === "user" ? e.text : "")).join("\n") })}</p>}
              {entry.cites.length === 0 ? null : (
                <p className="chat-cites">
                  Read:{" "}
                  {entry.cites.map((c, j) => (
                    <span key={c.pageId}>
                      {j === 0 ? null : ", "}
                      <a
                        href={pageHref(c.pageId)}
                        onClick={(e) => {
                          e.preventDefault();
                          onOpenPage(c.pageId);
                        }}
                      >
                        {c.title.trim() === "" ? "Untitled" : c.title}
                      </a>
                    </span>
                  ))}
                </p>
              )}
              {entry.proposals.map((p) => {
                const outer = entry.proposals.find((o) => o.proposal.id === outerId(p.proposal));
                const inside = entry.done ? insideOf(p, entry.proposals) : [];
                return (
                  <ProposalCard
                    key={p.proposal.id}
                    p={p}
                    outer={outerId(p.proposal) === null || outer?.made ? null : { title: proposalName(outer?.proposal), gone: outer === undefined || outer.state === "discarded" || outer.state === "changed" }}
                    inside={inside.length}
                    insideTables={inside.some((i) => i.proposal.tool === "create_database")}
                    insideSaid={inside.some((i) => saidPrivate(i.proposal))}
                    onApplyAll={() => void applyAll(p, inside, outer?.made ?? null)}
                    other={entry.asked === undefined || entry.proposals.some((o) => o.made !== null && o.made === p.proposal.input["parentId"]) ? null : elsewhere(p.proposal, entry.asked)}
                    writing={!entry.done}
                    onApply={() => void applyOne(p, outer?.made ?? null)}
                    onDiscard={() => setProposal(p.proposal.id, { state: "discarded" })}
                    onSwitch={(other) => switchTo(p, other)}
                    asked={entry.asked?.text ?? ""}
                    onAgain={() => void send(p.proposal.tool === "create_database" ? ASK_TABLE_AGAIN : ASK_AGAIN, entry.asked)}
                    busy={busy}
                    pageHref={pageHref}
                    onOpenPage={onOpenPage}
                  />
                );
              })}
              {/* Read from what the server sent, not from the model's words, which may claim a change it never proposed. */}
              {i === shown.length - 1 && entry.done && entry.text !== "" && entry.problem === null && entry.proposals.length === 0 && entry.privateOff === true ? (
                // Not "Ask for it as a change": asked again in those words, the page could be offered to the workspace.
                <p className="chat-nothing">This answer didn't propose anything, because chat needs your permission to make a Private page.{refusedPrivate ? "" : " It has it now, so ask again."}</p>
              ) : i === shown.length - 1 && entry.done && entry.text !== "" && entry.problem === null && entry.proposals.length === 0 && (entry.again === true || (beyondChat(entry.asked?.text ?? "") && !claimsChange(entry.text))) ? (
                // Asked for as a change already, or one chat has no tool for: the button would only come to the same.
                <p className="chat-nothing">Chat couldn't make this change. It can make pages, databases and rows, and change pages and rows. It can't change a database's columns or views, or how things look.</p>
              ) : i === shown.length - 1 && entry.done && entry.text !== "" && entry.problem === null && entry.proposals.length === 0 && (claimsChange(entry.text) || !onlyAsks(entry.asked?.text ?? "")) ? (
                <p className="chat-nothing">
                  {claimsChange(entry.text) && !stands(shown.slice(0, i)) ? "Nothing was added or changed, whatever this answer says." : "This answer didn't propose or make any changes."}{" "}
                  <button type="button" className="link" disabled={busy || !available} onClick={() => {
                    // The button goes with the line; without this the focus would go with it, and Escape with the focus.
                    input.current?.focus();
                    void send(ASK_FOR_CHANGE, entry.asked, true);
                  }}>
                    Ask for it as a change
                  </button>
                </p>
              ) : null}
              {entry.problem === null ? null : (
                <p className="problem" role="alert">
                  {entry.problem}
                </p>
              )}
            </div>
          ),
        )}
        {/* Outside the answer, which is marked busy: a screen reader may say nothing of what is in there until it's done. */}
        {working && last?.role === "assistant" ? <Working doing={last.step ?? (last.text === "" ? "Thinking" : "Working")} onGrow={grow} /> : null}
      </div>
      {notice}
      {(consentNeeded || refusedPrivate) && available ? (
        <div className="chat-private">
          <p>
            {consentNeeded
              ? "This is one of your Private pages. Your workspace's admins chose where AI requests go, so it isn't sent with your questions unless you allow it. You can take that back in Settings, under AI."
              : "Your workspace's admins chose where AI requests go, so chat can't read or make Private pages for you unless you allow it. You can take that back in Settings, under AI."}
          </p>
          <button
            type="button"
            disabled={allowing}
            onClick={() => {
              setAllowing(true);
              setAllowProblem(null);
              allowPrivate().then(
                () => setAllowing(false),
                (e: unknown) => {
                  setAllowing(false);
                  setAllowProblem(messageOf(e, "Try again in a minute."));
                },
              );
            }}
          >
            Allow AI on my Private pages
          </button>
          {allowProblem === null ? null : (
            <p className="problem" role="alert">
              {allowProblem}
            </p>
          )}
        </div>
      ) : null}
      <form onSubmit={submit}>
        <textarea
          ref={input}
          aria-label="Message"
          placeholder="Ask about your workspace…"
          value={draft}
          maxLength={MAX_MESSAGE}
          rows={3}
          disabled={!available}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
        />
        <div className="actions">
          {busy ? (
            <button type="button" onClick={() => controller.current?.abort()}>
              Stop
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!available || draft.trim() === ""}>
              Send
            </button>
          )}
        </div>
      </form>
      {status?.where === null || status?.where === undefined ? null : <p className="hint ai-where">{status.where}</p>}
    </aside>
  );
}

/** The title a new page's card gives it. */
const proposalName = (p: ChatProposal | undefined): string => (p !== undefined && "title" in p.preview ? p.preview.title?.trim() : "") || "Untitled";

/** Whether chat called this new page Private, though it goes where others see it (decision 0174). */
const saidPrivate = ({ preview: v }: ChatProposal): boolean => "saidPrivate" in v && v.saidPrivate === true && !v.private;

type CardProps = { p: Proposed; /** The page it goes inside, while that isn't made: `gone` when it won't be. */ outer: { title: string; gone: boolean } | null; /** How many cards still to apply go inside this one. */ inside: number; /** Whether one of those is a database. */ insideTables: boolean; /** Whether chat called one of those Private, though others will see it. */ insideSaid: boolean; onApplyAll: () => void; /** What the person asked for, in their words. */ asked: string; /** The title of the page it changes, where that isn't the one open when it was asked for. */ other: string | null; busy: boolean; /** Whether the answer it came in is still being written. */ writing: boolean; onApply: () => void; onDiscard: () => void; onSwitch: (other: ChatProposal) => void; onAgain: () => void; pageHref: (pageId: string) => string; onOpenPage: (pageId: string) => void };

function ProposalCard({ p, outer, inside, insideTables, insideSaid, onApplyAll, asked, other, busy, writing, onApply, onDiscard, onSwitch, onAgain, pageHref, onOpenPage }: CardProps) {
  const v = p.proposal.preview;
  const title = proposalTitle(p.proposal);
  const warning = useId();
  const wrong = "table" in v ? wrongCount(asked, v.table.count) : null;
  const wrongId = useId();
  const outerNote = useId();
  const seenNote = useId();
  const said = waits(p) && saidPrivate(p.proposal);
  const saidInside = inside > 0 && outer === null && waits(p) && insideSaid;
  const section = useRef<HTMLElement>(null);
  const warns = other !== null && (p.state === "open" || p.state === "applying" || p.state === "failed");
  // Until its answer is finished, a new title may still be replaced by a corrected one, whose Apply can land just where
  // this one's was: neither can be pressed before then (decision 0133).
  const held = writing && p.proposal.tool === "rename_page";
  // The second click of a double one may land here on a card that came with the first, and hasn't been read.
  const once = (act: () => void) => (e: MouseEvent) => {
    if (e.detail < 2) act();
  };
  return (
    <section ref={section} tabIndex={-1} className={`proposal ${p.state}`} aria-label={`Proposed: ${title}`}>
      <h3>{title}</h3>
      {warns ? (
        <p id={warning} className="elsewhere">
          Check the page: this is for “{other}”, not the page you had open when you asked.
        </p>
      ) : null}
      {said || saidInside ? (
        <p id={seenNote} className="elsewhere">
          {said ? "Chat called this page Private, but others will see it here." : "Chat called a page inside this one Private, but others will see it here."}
        </p>
      ) : null}
      {"removed" in v && v.removed !== null ? (
        <>
          <p className="hint">Takes out</p>
          <pre className="removed">{v.removed}</pre>
          <p className="hint">Puts in</p>
        </>
      ) : null}
      {"markdown" in v && v.markdown !== "" ? <pre>{v.markdown}</pre> : null}
      {"table" in v ? <NewTable table={v.table} wrong={wrong} wrongId={wrongId} /> : null}
      {"cells" in v ? (
        <dl>
          {v.title === null ? null : (
            <div>
              <dt>Title</dt>
              <dd>{v.title}</dd>
            </div>
          )}
          {v.cells.map((c) => (
            <div key={c.propertyId}>
              <dt>{c.name}</dt>
              <dd>{c.shown}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {/* Beside the model's words, which may say it is done already. */}
      {p.state === "open" ? <p className="hint">{held ? "Nothing has changed. You can apply this once the answer is finished." : "Nothing changes until you press Apply."}</p> : null}
      {outer !== null && waits(p) ? (
        <p id={outerNote} className="hint">
          {outer.gone ? `This was to go inside “${outer.title}”, which isn't being made.` : `This goes inside “${outer.title}”: apply that one first.`}
        </p>
      ) : null}
      {p.state === "open" || p.state === "failed" || p.state === "applying" ? (
        <div className="actions">
          <button type="button" onClick={once(onApply)} disabled={held || outer !== null || p.state === "applying"} aria-describedby={[warns ? warning : "", said ? seenNote : "", outer !== null && waits(p) ? outerNote : "", wrong === null ? "" : wrongId].join(" ").trim() || undefined}>
            {p.state === "applying" ? "Applying…" : "Apply"}
          </button>
          {inside > 0 && outer === null && waits(p) ? (
            <button type="button" aria-describedby={said || saidInside ? seenNote : undefined} onClick={once(() => {
                // The button goes as the cards are applied, and the focus with it.
                section.current?.focus({ preventScroll: true });
                onApplyAll();
              })}
            >
              Apply all {inside + 1}{insideTables ? "" : " pages"}
            </button>
          ) : null}
          <button type="button" className="link" onClick={once(onDiscard)} disabled={held || p.state === "applying"}>
            Discard
          </button>
          {p.state === "open" && p.other !== null ? (
            <button type="button" className="link" onClick={once(() => onSwitch(p.other!))}>
              {switchLabel(p.other, p.proposal)}
            </button>
          ) : null}
        </div>
      ) : null}
      {p.state === "applied" ? (
        <p role="status">
          Applied.{" "}
          {p.made === null ? null : (
            <a
              href={pageHref(p.made)}
              onClick={(e) => {
                e.preventDefault();
                onOpenPage(p.made!);
              }}
            >
              Open it
            </a>
          )}
        </p>
      ) : null}
      {p.state === "replaced" ? <p role="status">Replaced by a newer one below.</p> : null}
      {p.state === "discarded" ? <p role="status">Discarded.</p> : null}
      {p.state === "changed" ? (
        <p role="alert">
          {p.proposal.tool === "create_database" ? "This table would now be made differently than it's shown, so nothing was made. Asking again may bring different rows." : "The page changed since this was proposed, so nothing was changed."}{" "}
          <button type="button" className="link" onClick={onAgain} disabled={busy}>
            Ask again
          </button>
        </p>
      ) : null}
      {p.problem === null ? null : (
        <p className="problem" role="alert">
          {p.problem}
        </p>
      )}
    </section>
  );
}
