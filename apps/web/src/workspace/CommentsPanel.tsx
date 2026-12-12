import { commentFromText, parseComment } from "@workspace/editor";
import { anchorFromSelection, commentsState, setActiveThread, setThreads, type NewAnchor } from "@workspace/editor/tiptap";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { CommentWrites, Thread } from "../rows/comments.ts";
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
  /** An owner or admin on a workspace page: may delete anyone's comment. */
  moderator: boolean;
  /** A person's name by user id; a person the device doesn't know is "Someone". */
  nameOf: (userId: string) => string | undefined;
  /** The thread chosen in the page, by clicking its highlight. */
  selected: string | null;
  onSelected: (threadId: string | null) => void;
  onError: (message: string) => void;
};

const when = (at: string) => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};
const quoted = (text: string) => `“${text.length > 80 ? `${text.slice(0, 80)}…` : text}”`;

/** Where the panel reads a page's threads, and hears that the device's rows changed. */
export type ThreadSource = { threads: (pageId: string) => Promise<Thread[]>; onChange: (listener: () => void) => () => void };

/** A page's threads, read again on every change to the device's rows; empty until the first read. */
export function useThreads(source: ThreadSource, pageId: string): Thread[] {
  const [threads, setList] = useState<Thread[]>([]);
  useEffect(() => {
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
  let doc;
  try {
    doc = parseComment(body);
  } catch {
    return null;
  }
  const lines: string[] = [];
  doc.forEach((paragraph) => {
    let line = "";
    paragraph.forEach((node) => {
      if (node.isText) line += node.text as string;
      else if (node.type.name === "mention") line += `@${nameOf(String(node.attrs["targetId"])) ?? "someone"}`;
      else line += "\n";
    });
    lines.push(line);
  });
  return lines.join("\n");
}

/** The ids of the threads whose text is gone from the page, as one string so a re-render can tell when it changes. */
const unplacedOf = (editor: Editor | null): string => {
  if (editor === null) return "";
  const gone: string[] = [];
  for (const [id, at] of commentsState(editor.state).placed) if (at === null) gone.push(id);
  return gone.sort().join(" ");
};

export function CommentsPanel({ pageId, workspaceId, me, threads, writes, editor, mayComment, moderator, nameOf, selected, onSelected, onError }: CommentsPanelProps) {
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
      open.map((t) => ({ id: t.id, blockId: t.blockId, start: t.start, end: t.end })),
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

  const choose = (thread: Thread) => {
    onSelected(thread.id);
    const at = editor === null ? undefined : commentsState(editor.state).placed.get(thread.id);
    if (editor === null || at === undefined || at === null) return;
    const dom = editor.view.domAtPos(at.from).node;
    (dom instanceof Element ? dom : dom.parentElement)?.scrollIntoView({ block: "center" });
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
          onSubmit={async (text) => {
            const id = await writes.start(pageId, workspaceId, anchor, commentFromText(text).toJSON(), me);
            setAnchor(null);
            onSelected(id);
          }}
          onError={onError}
        />
      )}
      {threads.length === 0 ? (
        <p className="empty">No comments yet.</p>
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
                    <CommentItem key={c.id} comment={c} me={me} moderator={moderator} nameOf={nameOf} writes={writes} onError={onError} />
                  ))}
                </ol>
                {mayComment ? (
                  <div className="thread-actions">
                    {t.resolvedAt === null ? (
                      <Composer label="Reply" submit="Reply" compact onSubmit={async (text) => void (await writes.reply(t.id, commentFromText(text).toJSON(), me))} onError={onError} />
                    ) : null}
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
      {resolved.length === 0 ? null : (
        <label className="show-resolved">
          <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Show resolved ({resolved.length})
        </label>
      )}
    </aside>
  );
}

type CommentItemProps = { comment: Thread["comments"][number]; me: string; moderator: boolean; nameOf: (userId: string) => string | undefined; writes: CommentWrites; onError: (message: string) => void };

function CommentItem({ comment, me, moderator, nameOf, writes, onError }: CommentItemProps) {
  const [editing, setEditing] = useState(false);
  const mine = comment.authorId === me;
  const text = bodyText(comment.body, nameOf);
  const author = comment.authorId === null ? "Someone" : (nameOf(comment.authorId) ?? "Someone");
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
          initial={text ?? ""}
          onCancel={() => setEditing(false)}
          onSubmit={async (next) => {
            await writes.edit(comment.id, commentFromText(next).toJSON());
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
  initial?: string;
  compact?: boolean;
  onSubmit: (text: string) => Promise<void>;
  onCancel?: () => void;
  onError: (message: string) => void;
};

/** A comment's text box: plain text, one paragraph a line. Empty text isn't sent. */
export function Composer({ label, submit, initial = "", compact = false, onSubmit, onCancel, onError }: ComposerProps) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const send = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() === "" || busy) return;
    setBusy(true);
    void onSubmit(text)
      .then(() => setText(""))
      .catch((error: unknown) => onError(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false));
  };
  return (
    <form className={compact ? "composer compact" : "composer"} onSubmit={send}>
      <textarea
        aria-label={label}
        placeholder={label}
        value={text}
        rows={compact ? 1 : 3}
        maxLength={10_000}
        autoFocus={!compact}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(e);
          if (e.key === "Escape") onCancel?.();
        }}
      />
      <button type="submit" disabled={text.trim() === "" || busy}>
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
