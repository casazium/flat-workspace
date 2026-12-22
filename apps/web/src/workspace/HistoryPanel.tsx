import { diffVersion, parseDoc, type BlockChange, type VersionDiff } from "@workspace/editor";
import { mountVersion, type AttachmentSource, type RefStore } from "@workspace/editor/tiptap";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Api, PageVersion, VersionBody, VersionKind } from "./api.ts";
import { when, type CommentsPanelProps } from "./CommentsPanel.tsx";

/**
 * A page's history (M5 PR 4; docs/design/m5-comments.md, "Page history"; decision 0068), beside the page for people who
 * can edit it: the versions the server keeps, one shown in the page's place with what changed since marked, and
 * putting it back. The page itself stays open underneath, so what others write meanwhile counts in the comparison.
 */
export const KIND_LABELS: Record<VersionKind, string | null> = {
  edits: null,
  restore: "Before a version was restored",
  import: "Before a re-import",
  repair: "Before a repair",
  agent: "Changed by AI",
};
/** What a version's label says: for an agent's, how it was reached, and the API token's name. */
export function kindLabel(version: Pick<PageVersion, "kind" | "agent">): string | null {
  if (version.kind !== "agent" || version.agent === undefined) return KIND_LABELS[version.kind];
  if (version.agent.via === "chat") return "Changed by AI in chat";
  return version.agent.name === null ? "Changed by an AI tool" : `Changed by an AI tool (${version.agent.name})`;
}
export type HistoryApi = Pick<Api, "versions" | "version" | "restoreVersion">;
type EditorRef = CommentsPanelProps["editor"];

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Who edited, for one line: "You, Ben and 2 others". Someone this person may not know of is counted, not named.
 * Authors whose accounts were deleted are one entry, after the names: "a deleted account", "2 deleted accounts".
 */
export function editedBy(authors: PageVersion["authors"], me: string): string {
  const names = authors.flatMap((a) => (a.id === me ? ["You"] : a.name !== null && a.name.trim() !== "" ? [a.name] : [])).sort((a, b) => Number(b === "You") - Number(a === "You"));
  const deleted = authors.filter((a) => a.id !== me && (a.name === null || a.name.trim() === "") && a.deleted === true).length;
  // Each entry with how many authors it stands for.
  const entries: Array<[string, number]> = [...names.map((n): [string, number] => [n, 1]), ...(deleted === 0 ? [] : [[deleted === 1 ? "a deleted account" : `${deleted} deleted accounts`, deleted] as [string, number]])];
  const counted = entries.reduce((sum, [, n]) => sum + n, 0);
  const shown = entries.length + (authors.length > counted ? 1 : 0) > 3 ? entries.slice(0, 2) : entries;
  const rest = authors.length - shown.reduce((sum, [, n]) => sum + n, 0);
  const parts = [...shown.map(([label]) => label), ...(rest === 0 ? [] : [shown.length === 0 ? (rest === 1 ? "Someone" : `${rest} people`) : `${rest} other${rest === 1 ? "" : "s"}`])];
  // Only our own words are capitalized at the start of the line; a person's name is shown as they wrote it.
  if (shown[0] !== undefined && shown[0][0] === "a deleted account") parts[0] = "A deleted account";
  return parts.length < 2 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

const COUNTED: ReadonlyArray<[BlockChange, string]> = [
  ["changed", "changed"],
  ["removed", "removed"],
  ["added", "added"],
  ["moved", "moved"],
];
/** What happened to the page since the version, in a line; null when its text is the same. */
export function summaryOf({ marks }: VersionDiff): string | null {
  const parts = COUNTED.flatMap(([change, word]) => {
    const n = marks.filter((m) => m.change === change).length;
    return n === 0 ? [] : [`${n} ${word}`];
  });
  return parts.length === 0 ? null : `Blocks since then: ${parts.join(", ")}.`;
}

/** How long the page must be quiet before an open version is compared with it again. */
const COMPARE_MS = 400;

/** The version beside the page as the editor has it now; null for one whose body this app can't read. */
function useDiff(version: VersionBody, editor: EditorRef): VersionDiff | null {
  const [edits, setEdits] = useState(0);
  useEffect(() => {
    if (editor === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setEdits((n) => n + 1), COMPARE_MS);
    };
    editor.on("update", later);
    return () => {
      clearTimeout(timer);
      editor.off("update", later);
    };
  }, [editor]);
  return useMemo(() => {
    try {
      const was = parseDoc(version.doc);
      return diffVersion(was, editor === null || editor.isDestroyed ? was : parseDoc(editor.getJSON()));
    } catch {
      return null;
    }
  }, [version, editor, edits]);
}

export type VersionViewProps = { version: VersionBody; title: string; editor: EditorRef; refs: RefStore; openPage: (pageId: string) => void; attachments: AttachmentSource; restoring: boolean; /** Why the last restore was refused. */ problem: string | null; onRestore: () => void };

/** One version, read-only, in the page's place. */
export function VersionView({ version, title, editor, refs, openPage, attachments, restoring, problem, onRestore }: VersionViewProps) {
  const host = useRef<HTMLDivElement>(null);
  const opener = useRef(openPage);
  opener.current = openPage;
  const diff = useDiff(version, editor);
  useEffect(() => {
    if (host.current === null || diff === null) return;
    const view = mountVersion({ element: host.current, diff, refs, openPage: (id) => opener.current(id), attachments });
    return () => view.destroy();
  }, [diff, refs, attachments]);
  const summary = diff === null ? null : summaryOf(diff);
  const renamed = version.title !== null && version.title !== title;
  return (
    <section className="version-view" aria-label="Old version">
      <div className="version-bar">
        <p role="status">
          The page as it was on <time dateTime={version.takenAt}>{when(version.takenAt)}</time>.{" "}
          {diff === null ? "This version can't be shown." : (summary ?? (renamed ? "Its text is the same now." : "It's the same now."))}
        </p>
        <button type="button" className="primary" onClick={onRestore} disabled={restoring || diff === null || (summary === null && !renamed)}>
          {restoring ? "Restoring…" : "Restore this version"}
        </button>
      </div>
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      {renamed ? <p className="version-title">Titled “{version.title!.trim() === "" ? "Untitled" : version.title}”</p> : null}
      <div ref={host} className="editor version" />
    </section>
  );
}

export type HistoryPanelProps = {
  pageId: string;
  me: string;
  api: HistoryApi;
  /** The version shown in the page's place, or null for the page itself. */
  shown: VersionBody | null;
  onShow: (version: VersionBody | null) => void;
  /** Counts restores, so the list is read again after one. */
  restored: number;
  onClose: () => void;
};

export function HistoryPanel({ pageId, me, api, shown, onShow, restored, onClose }: HistoryPanelProps) {
  const [list, setList] = useState<{ versions: PageVersion[]; more: boolean } | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The latest thing asked for: an answer to an earlier one is dropped.
  const asked = useRef<string | null>(null);

  useEffect(() => {
    let live = true;
    api.versions(pageId).then(
      (found) => live && setList(found),
      (error: unknown) => live && setProblem(message(error)),
    );
    return () => {
      live = false;
    };
  }, [api, pageId, restored]);

  const older = async () => {
    setProblem(null);
    try {
      const next = await api.versions(pageId, list!.versions.at(-1)!.id);
      setList((now) => ({ versions: [...now!.versions, ...next.versions.filter((v) => !now!.versions.some((w) => w.id === v.id))], more: next.more }));
    } catch (error) {
      setProblem(message(error));
    }
  };
  const show = async (id: string | null) => {
    asked.current = id;
    setProblem(null);
    setOpening(id);
    if (id === null) return onShow(null);
    try {
      const version = await api.version(pageId, id);
      if (asked.current === id) onShow(version);
    } catch (error) {
      if (asked.current === id) setProblem(message(error));
    }
    if (asked.current === id) setOpening(null);
  };

  return (
    <aside className="history" aria-label="Page history">
      <header>
        <h2>History</h2>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </header>
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      {list === null ? (
        problem === null ? <p className="empty">Loading…</p> : null
      ) : (
        <ol className="versions">
          <li>
            <button type="button" aria-current={shown === null ? "true" : undefined} onClick={() => void show(null)}>
              The page now
            </button>
          </li>
          {list.versions.map((v) => (
            <li key={v.id}>
              <button type="button" aria-current={shown?.id === v.id ? "true" : undefined} aria-busy={opening === v.id} onClick={() => void show(v.id)}>
                <time dateTime={v.takenAt}>{when(v.takenAt)}</time>
                {kindLabel(v) === null ? null : <span className="kind">{kindLabel(v)}</span>}
                {v.authors.length === 0 ? null : <span className="authors">{editedBy(v.authors, me)}</span>}
              </button>
            </li>
          ))}
        </ol>
      )}
      {list?.more === true ? (
        <button type="button" className="link" onClick={() => void older()}>
          Show older versions
        </button>
      ) : null}
      {list !== null && list.versions.length === 0 ? <p className="empty">No earlier versions yet. One is kept about every ten minutes of editing.</p> : null}
    </aside>
  );
}
