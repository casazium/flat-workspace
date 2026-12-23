import { commentFromText, commentMentions, commentToText, parseComment } from "@workspace/editor";
import { anchorFromSelection, commentsState, setActiveThread, setThreads, type NewAnchor } from "@workspace/editor/tiptap";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { CommentWrites, Thread } from "../rows/comments.ts";
import { editDraft, EMPTY_DRAFT, pickPerson, queryAt, suggestPeople, type Draft, type Person } from "./commentDraft.ts";
import type { mountEditor } from "@workspace/editor/tiptap";

type Editor = ReturnType<typeof mountEditor>;

/**
 * A page's comments beside its text (M5 PR 1; docs/design/m5-comments.md, "Comments"): open threads first, then the
 * resolved ones when asked for. Anyone who may comment starts threads on the selection, replies, resolves and reopens;
 * authors edit and delete their own comments, and owners and admins delete anyone's on workspace pages.
 */
export type CommentsPanelProps = {
  pageId: string;
  workspaceId: string;
  /** The reader's user id. */
  me: string;
  /** The page's threads, as the device has them; re-read by the caller on every change. */
  threads: readonly Thread[];
  writes: CommentWrites;
  /** The page's editor once it is mounted: the panel draws its threads there and reads the selection. */
  editor: Editor | null;
  mayComment: boolean;
  /** Counts presses of the selection toolbar's Comment (M6 PR 1): each one starts a thread on the selection. */
  startAsked?: number;
  /** An owner or admin on a workspace page: may delete anyone's comment. */
  moderator: boolean;
  /** A person's name by user id; a person the device doesn't know is "Someone". */
  nameOf: (userId: string) => string | undefined;
  /** The thread chosen in the page, by clicking its highlight. */
  selected: string | null;
  onSelected: (threadId: string | null) => void;
  onError: (message: string) => void;
  /** Who a comment may mention (M5 PR 2). */
  people?: readonly Person[];
  /** Told who a comment just sent newly mentions. */
  onMentioned?: (userIds: string[]) => void;
  /** A thread to open once it is here: the one a notification is about. */
  focus?: string | null;
};
const NOBODY: readonly Person[] = [];

export const when = (at: string) => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};
const quoted = (text: string) => `“${text.length > 80 ? `${text.slice(0, 80)}…` : text}”`;

/** Where the panel reads a page's threads, and hears that the device's rows changed. */
export type ThreadSource = { threads: (pageId: string) => Promise<Thread[]>; onChange: (listener: () => void) => () => void };

/** A page's threads, read again on every change to the device's rows; null until the first read, or with nothing to read. */
export function useThreads(source: ThreadSource | null, pageId: string): Thread[] | null {
  const [threads, setList] = useState<Thread[] | null>(null);
  useEffect(() => {
    if (source === null) return;
    let live = true;
    const read = () =>
      void source.threads(pageId).then(
        (next) => {
          if (live) setList(next);
        },
        () => {},
      );
    read();
    const stop = source.onChange(read);
    return () => {
      live = false;
      stop();
    };
  }, [source, pageId]);
  return threads;
}

/** A comment's text, a line for each paragraph, mentions as `@` and a name; null for a body that isn't a comment. */
export function bodyText(body: object | null, nameOf: (userId: string) => string | undefined): string | null {
  if (body === null) return null;
  return draftOf(body, nameOf)?.text ?? null;
}

/** A comment as a draft to show or edit, its mentions marked; null for a body that isn't a comment. */
function draftOf(body: object | null, nameOf: (userId: string) => string | undefined): Draft | null {
  if (body === null) return null;
  try {
    return commentToText(parseComment(body), (_kind, id) => nameOf(id) ?? "someone");
  } catch {
    return null;
  }
}
const mentionsOf = (body: object | null): string[] => {
  try {
    return commentMentions(parseComment(body));
  } catch {
    return [];
  }
};

/** The ids of the threads whose text is gone from the page, as one string so a re-render can tell when it changes. */
const unplacedOf = (editor: Editor | null): string => {
  if (editor === null) return "";
  const gone: string[] = [];
  for (const [id, at] of commentsState(editor.state).placed) if (at === null) gone.push(id);
  return gone.sort().join(" ");
};

export function CommentsPanel({ pageId, workspaceId, me, threads, writes, editor, mayComment, moderator, nameOf, selected, onSelected, onError, people = NOBODY, onMentioned = () => {}, focus = null, startAsked = 0 }: CommentsPanelProps) {
  const [showResolved, setShowResolved] = useState(false);
  const [anchor, setAnchor] = useState<NewAnchor | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [unplaced, setUnplaced] = useState("");
  const list = useRef<HTMLOListElement>(null);
  const open = threads.filter((t) => t.resolvedAt === null);
  const resolved = threads.filter((t) => t.resolvedAt !== null);

  // The page shows its open threads; a thread chosen in the panel or the page is marked in both.
  const drawn = open.map((t) => `${t.id}:${t.blockId}:${t.start}:${t.end}`).join(" ");
  useEffect(() => {
    if (editor === null || editor.isDestroyed) return;
    setThreads(
      editor,
      open.map((t) => ({ id: t.id, blockId: t.blockId, start: t.start, end: t.end, quote: t.quote })),
    );
    setUnplaced(unplacedOf(editor));
    // `drawn` stands for `open`: the threads are drawn again only when an anchor changes.
  }, [editor, drawn]);
  useEffect(() => {
    if (editor === null || editor.isDestroyed) return;
    setActiveThread(editor, selected);
    if (selected !== null) list.current?.querySelector(`[data-thread="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [editor, selected]);
  // Edits move and remove the commented text: keep "On text that was removed" current.
  useEffect(() => {
    if (editor === null) return;
    const update = () => setUnplaced(unplacedOf(editor));
    editor.on("update", update);
    return () => void editor.off("update", update);
  }, [editor]);

  const act = (work: () => Promise<unknown>) => () => void work().catch((e: unknown) => onError(e instanceof Error ? e.message : String(e)));

  const startThread = () => {
    setHint(null);
    const found = editor === null || editor.isDestroyed ? null : anchorFromSelection(editor.state);
    if (found === null) return setHint("Select text in the page to comment on it.");
    setAnchor(found);
  };

  // Only a press made while the panel is up starts one: a panel mounted again later (after History, say) doesn't act
  // on a press it has already answered.
  const answered = useRef(startAsked);
  useEffect(() => {
    if (startAsked === answered.current) return;
    answered.current = startAsked;
    if (mayComment) startThread();
  }, [startAsked]);

  const choose = (thread: Thread) => {
    onSelected(thread.id);
    const at = editor === null ? undefined : commentsState(editor.state).placed.get(thread.id);
    if (editor === null || at === undefined || at === null) return;
    const dom = editor.view.domAtPos(at.from).node;
    (dom instanceof Element ? dom : dom.parentElement)?.scrollIntoView({ block: "center" });
  };

  // A notification's thread, opened once: when it and the page's text are both here.
  const focused = useRef<string | null>(null);
  const toFocus = focus === null ? undefined : threads.find((t) => t.id === focus);
  useEffect(() => {
    if (toFocus === undefined || focused.current === toFocus.id) return;
    if (toFocus.resolvedAt !== null) setShowResolved(true);
    choose(toFocus);
    if (editor !== null) focused.current = toFocus.id;
  }, [toFocus?.id, editor]);
  // Its card may appear only after that, when it was resolved and the resolved ones weren't shown.
  useEffect(() => {
    if (selected !== null) list.current?.querySelector(`[data-thread="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [showResolved]);

  const send = async (draft: Draft, write: (body: object) => Promise<unknown>, before: readonly string[] = []) => {
    const doc = commentFromText(draft.text, draft.mentions);
    await write(doc.toJSON() as object);
    const added = commentMentions(doc).filter((id) => !before.includes(id));
    if (added.length > 0) onMentioned(added);
  };
  const shown = [...open, ...(showResolved ? resolved : [])];
  return (
    <aside className="comments" aria-label="Comments">
      <header>
        <h2>Comments</h2>
        {mayComment ? (
          // Pressing the button mustn't take the selection from the page before it is read.
          <button type="button" className="link" onMouseDown={(e) => e.preventDefault()} onClick={startThread}>
            Comment
          </button>
        ) : null}
      </header>
      {hint === null ? null : (
        <p className="hint" role="status">
          {hint}
        </p>
      )}
      {anchor === null ? null : (
        <Composer
          label={anchor.quote.trim() === "" ? "New comment" : `New comment on ${quoted(anchor.quote)}`}
          submit="Comment"
          onCancel={() => setAnchor(null)}
          onSubmit={(draft) =>
            send(draft, async (body) => {
              const id = await writes.start(pageId, workspaceId, anchor, body, me);
              setAnchor(null);
              onSelected(id);
            })
          }
          people={people}
          onError={onError}
        />
      )}
      {threads.length === 0 ? (
        <p className="empty">No comments yet.{mayComment ? " Select some text, then choose Comment." : ""}</p>
      ) : (
        <ol ref={list} className="threads">
          {shown.map((t) => {
            const gone = unplaced.split(" ").includes(t.id);
            return (
              <li
                key={t.id}
                data-thread={t.id}
                className={["thread", t.id === selected ? "active" : "", t.resolvedAt !== null ? "resolved" : ""].filter((c) => c !== "").join(" ")}
                aria-label={`Thread on ${quoted(t.quote)}`}
              >
                <button type="button" className="quote" onClick={() => choose(t)}>
                  {t.resolvedAt !== null ? <span className="tag">Resolved</span> : null}
                  {gone ? <span className="tag">On text that was removed</span> : null}
                  {t.quote.trim() === "" ? "A block" : quoted(t.quote)}
                </button>
                <ol className="thread-comments">
                  {t.comments.map((c) => (
                    <CommentItem key={c.id} comment={c} me={me} moderator={moderator} nameOf={nameOf} writes={writes} people={people} send={send} onError={onError} />
                  ))}
                </ol>
                {mayComment ? (
                  <div className="thread-actions">
                    {t.resolvedAt === null ? <Reply people={people} onSubmit={(draft) => send(draft, (body) => writes.reply(t.id, body, me))} onError={onError} /> : null}
                    <button type="button" className="link" onClick={act(() => writes.resolve(t.id, t.resolvedAt === null))}>
                      {t.resolvedAt === null ? "Resolve" : "Reopen"}
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      {threads.length > 0 && shown.length === 0 ? <p className="empty">No open comments.</p> : null}
      {resolved.length === 0 ? null : (
        <label className="show-resolved">
          <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Show resolved ({resolved.length})
        </label>
      )}
    </aside>
  );
}

/** A thread's Reply, and its form once pressed (decision 0131). Closed, it gives the keyboard back to the button. */
function Reply({ people, onSubmit, onError }: Pick<ComposerProps, "people" | "onSubmit" | "onError">) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const was = useRef(false);
  useEffect(() => {
    // Unless the reader has gone on to something else while it was sent.
    if (was.current && !open && (document.activeElement === null || document.activeElement === document.body)) button.current?.focus();
    was.current = open;
  }, [open]);
  if (!open) {
    return (
      <button ref={button} type="button" className="link" onClick={() => setOpen(true)}>
        Reply
      </button>
    );
  }
  return (
    <Composer
      label="Reply"
      submit="Send"
      compact
      {...(people === undefined ? {} : { people })}
      onCancel={() => setOpen(false)}
      onSubmit={async (draft) => {
        await onSubmit(draft);
        setOpen(false);
      }}
      onError={onError}
    />
  );
}

type CommentItemProps = { comment: Thread["comments"][number]; me: string; moderator: boolean; nameOf: (userId: string) => string | undefined; writes: CommentWrites; people: readonly Person[]; send: (draft: Draft, write: (body: object) => Promise<unknown>, before?: readonly string[]) => Promise<void>; onError: (message: string) => void };

function CommentItem({ comment, me, moderator, nameOf, writes, people, send, onError }: CommentItemProps) {
  const [editing, setEditing] = useState(false);
  const mine = comment.authorId === me;
  const text = bodyText(comment.body, nameOf);
  // A comment's author is gone only with their account (M7 PR 4); one the device doesn't know is "Someone".
  const author = comment.authorId === null ? "A deleted account" : (nameOf(comment.authorId) ?? "Someone");
  return (
    <li className="comment">
      <p className="byline">
        <strong>{mine ? "You" : author}</strong> <time dateTime={comment.createdAt}>{when(comment.createdAt)}</time>
        {comment.editedAt === null ? null : <span className="edited"> (edited)</span>}
      </p>
      {editing ? (
        <Composer
          label="Edit comment"
          submit="Save"
          initial={draftOf(comment.body, nameOf) ?? EMPTY_DRAFT}
          people={people}
          onCancel={() => setEditing(false)}
          onSubmit={async (next) => {
            await send(next, (body) => writes.edit(comment.id, body), mentionsOf(comment.body));
            setEditing(false);
          }}
          onError={onError}
        />
      ) : (
        <p className="body">{text ?? "This comment can't be shown."}</p>
      )}
      {editing ? null : (
        <p className="comment-actions">
          {mine && text !== null ? (
            <button type="button" className="link" onClick={() => setEditing(true)}>
              Edit
            </button>
          ) : null}
          {mine || moderator ? (
            <button type="button" className="link" onClick={() => void writes.remove(comment.id).catch((e: unknown) => onError(e instanceof Error ? e.message : String(e)))}>
              Delete
            </button>
          ) : null}
        </p>
      )}
    </li>
  );
}

type ComposerProps = {
  label: string;
  submit: string;
  initial?: Draft;
  compact?: boolean;
  /** Who "@" offers. */
  people?: readonly Person[];
  onSubmit: (draft: Draft) => Promise<void>;
  onCancel?: () => void;
  onError: (message: string) => void;
};

/**
 * A comment's text box: plain text, one paragraph a line, where "@" lists the people to mention as it does in a page.
 * Empty text isn't sent.
 */
export function Composer({ label, submit, initial = EMPTY_DRAFT, compact = false, people = NOBODY, onSubmit, onCancel, onError }: ComposerProps) {
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  // Where the list was closed with Escape; it stays closed while that "@" is typed on.
  const [closed, setClosed] = useState<number | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const at = caret === null ? null : queryAt(draft, caret);
  const found = at === null || at.from === closed ? [] : suggestPeople(people, at.query);
  const chosen = Math.min(index, found.length - 1);
  const send = (e: FormEvent | KeyboardEvent) => {
    e.preventDefault();
    if (draft.text.trim() === "" || busy) return;
    setBusy(true);
    void onSubmit(draft)
      .then(() => setDraft(EMPTY_DRAFT))
      .catch((error: unknown) => onError(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false));
  };
  const pick = (person: Person) => {
    if (at === null) return;
    const next = pickPerson(draft, at, person);
    setDraft(next.draft);
    setCaret(null);
    // The text box holds the new text only after it renders.
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return send(e);
    if (found.length > 0 && at !== null && !e.nativeEvent.isComposing) {
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (step !== 0 || e.key === "Enter" || e.key === "Tab" || e.key === "Escape") e.preventDefault();
      if (step !== 0) return setIndex((chosen + step + found.length) % found.length);
      if (e.key === "Enter" || e.key === "Tab") return pick(found[chosen]!);
      if (e.key === "Escape") return setClosed(at.from);
    }
    // Escape is the box's while it has something to drop: it drops it, and what holds the box (a phone's sheet)
    // doesn't close with it.
    if (e.key === "Escape" && (onCancel !== undefined || draft.text !== "")) {
      e.preventDefault();
      if (onCancel === undefined) setDraft(EMPTY_DRAFT);
      else onCancel();
    }
  };
  return (
    <form className={compact ? "composer compact" : "composer"} onSubmit={send}>
      <textarea
        ref={box}
        aria-label={label}
        placeholder={label}
        value={draft.text}
        rows={compact ? 1 : 3}
        maxLength={10_000}
        autoFocus
        onChange={(e) => {
          const { value, selectionStart } = e.target;
          const next = editDraft(draft, value, selectionStart);
          setDraft(next);
          setCaret(selectionStart);
          setIndex(0);
          if (queryAt(next, selectionStart)?.from !== closed) setClosed(null);
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart === e.currentTarget.selectionEnd ? e.currentTarget.selectionStart : null)}
        onBlur={() => setCaret(null)}
        onKeyDown={onKeyDown}
      />
      {found.length === 0 ? null : (
        <ul className="people" role="listbox" aria-label="Mention">
          {found.map((p, i) => (
            // Pressing a name mustn't take the caret from the text before it is read.
            <li key={p.id} role="option" aria-selected={i === chosen} onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setIndex(i)} onClick={() => pick(p)}>
              {p.name}
            </li>
          ))}
        </ul>
      )}
      <button type="submit" disabled={draft.text.trim() === "" || busy}>
        {submit}
      </button>
      {onCancel === undefined ? null : (
        <button type="button" className="link" onClick={onCancel}>
          Cancel
        </button>
      )}
    </form>
  );
}
