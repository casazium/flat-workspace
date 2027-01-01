import { Comments, editingExtensions, mountEditor, RefStore, type AttachmentSource } from "@workspace/editor/tiptap";
import { LinkOfferButton } from "./LinkOffer.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Y from "yjs";
import { hasContent, isValidBody, paintPreview, recoverText, takeOver, type LocalCopy, type OpenLocal } from "../offline/local.ts";
import type { Connect, PageConnection } from "./connection.ts";
import { MentionMenu } from "./MentionMenu.tsx";
import { SlashMenu } from "./SlashMenu.tsx";
import { TableControls } from "./TableControls.tsx";

type Editor = ReturnType<typeof mountEditor>;

/**
 * One page's body (M1 plan, steps 5 and 8). With a local copy, the page opens at once from it: a static first paint,
 * then the editor, while apps/sync catches up; edits made offline wait in the copy. Without one, the editor mounts
 * once the server's body has synced. "Saved" always comes from the server's persisted acknowledgement.
 */
export type EditorState = "connecting" | "offline" | "saving" | "saved" | "view-only" | "no-access" | "rejected" | "blocked" | "signed-out" | "invalid";

export const STATE_LABEL: Record<EditorState, string> = {
  connecting: "Connecting…",
  offline: "Offline. Your edits are kept on this device and sync when you reconnect.",
  saving: "Saving…",
  saved: "Saved",
  "view-only": "View only. You can read this page but not change it.",
  "no-access": "You don't have access to this page.",
  rejected: "The server refused an edit again. Reload the page to continue.",
  blocked: "The server is taking no edits to this page for a few minutes: too many were refused, or too many came at once. Reload the page then. Edits not yet saved are kept if this device keeps pages for offline use.",
  "signed-out": "Your session has ended. Sign in again to keep editing.",
  invalid: "This page's content can't be shown.",
};

/** The states said in a word or two; the others are something to read, and to do something about. */
export const SHORT_STATES: ReadonlySet<EditorState> = new Set(["connecting", "saving", "saved"]);
const PROBLEMS: ReadonlySet<EditorState> = new Set(["no-access", "rejected", "blocked", "signed-out", "invalid"]);
/** The class of the line that says how a page is saved. */
export const stateClass = (state: EditorState): string => (PROBLEMS.has(state) ? "save-state problem" : state === "offline" ? "save-state offline" : "save-state");

/** A token expiring mid-session closes the socket; reopen with a new one, but don't loop if every reopen fails. */
export const MAX_REOPENS = 3;
/**
 * Quiet reconnects allowed for refusals of a page this device hasn't changed since it opened, before such a refusal is
 * handled like any other (M2 PR 14c).
 */
export const MAX_STALE_REFUSALS = 3;
/** Recoveries allowed within this many milliseconds of the last one, before the page stops and asks for a reload. */
export const RECOVERY_WINDOW_MS = 60_000;

/** Why text from this device is being offered back. */
export const RECOVERED_BECAUSE = {
  refused: "Some edits on this device couldn't be saved, so the page was reloaded from the server.",
  full: "The last edit was too large to save, or the page is full (32 MB), so the page was reloaded from the server. To add more, delete something or move part of it to another page.",
  "access-changed": "Your access to this page changed before some edits on this device were saved, so the page was reloaded from the server.",
  updated: "The app was updated, and edits made on this device before that can't be added to the page by the new version.",
} as const;
/** `copies`: the stored copies the text is from, deleted once the person is done with it. */
type Recovery = { text: string; because: keyof typeof RECOVERED_BECAUSE; copies?: string[] };

function stateOf(connection: PageConnection, online: boolean, local: boolean): EditorState {
  switch (connection.status) {
    case "open":
      if (connection.readOnly) return "view-only";
      return connection.saved ? "saved" : "saving";
    case "denied":
    case "revoked":
      return "no-access";
    case "rejected":
    case "too-large":
      return "rejected";
    case "blocked":
      return "blocked";
    case "expired":
      return "signed-out";
    default:
      return local && !online ? "offline" : "connecting";
  }
}

/** The local copy to use for this page: its name (by user, schema and page) and how to open it. */
/**
 * `mark`: records whether the copy holds edits the server hasn't saved (M2 PR 13d), so a sign-in by someone else on
 * the device spares it. `older`: the page's copies from a version of the app with another schema that hold such edits,
 * to take into this one. `unsent`: whether a copy is marked as holding them.
 */
export type LocalOption = { name: string; open: OpenLocal; mark?: (name: string, unsent: boolean) => void; older?: (name: string) => string[]; unsent?: (name: string) => boolean };

/**
 * `onNoAccess`: the server closed the page because access to it is gone (4403), so the app can reconcile (M2 PR 10a).
 * `lost`: it held words the server never had, which are gone from here now (decision 0164).
 */
/** `labels`: what each state says, where a page shown elsewhere (a read-only link's, M2 PR 12c) words it differently. */
export type PageEditorProps = {
  pageId: string;
  connect: Connect;
  refs?: RefStore;
  openPage?: (pageId: string) => void;
  local?: LocalOption;
  onNoAccess?: (lost: boolean) => void;
  labels?: Partial<Record<EditorState, string>>;
  /** Told how the page is saved, by someone who says so in a place of their own; without it, a line over the text does. */
  onState?: (state: EditorState) => void;
  /** Where images and files are read from and, where the reader may add them, uploaded to (M4 PR 1). */
  attachments?: AttachmentSource;
  /** The page's comments (M5 PR 1): told of the editor as it mounts and goes, and of a highlight clicked in the page. */
  comments?: { onEditor: (editor: Editor | null) => void; onSelect: (threadId: string) => void };
  /** Told of each person picked from the "@" list (M5 PR 2). */
  onMention?: (userId: string) => void;
  /** Reads a link card's title (M1b PR 3); absent where the page can't ask, as for a link's viewer. Only an editable page asks. */
  linkTitle?: (url: string) => Promise<string | null>;
  /** Whether the slash menu offers Ask AI (M6 PR 1): asked as the menu opens, so AI switched on or off needs no remount. */
  aiSlash?: () => boolean;
};

const NO_REFS = new RefStore();
const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;

export function PageEditor({ pageId, connect, refs = NO_REFS, openPage = () => {}, local, onNoAccess, labels, onState, attachments, comments, onMention, linkTitle, aiSlash }: PageEditorProps) {
  const aiHook = useRef(aiSlash);
  aiHook.current = aiSlash;
  const mentionHook = useRef(onMention);
  mentionHook.current = onMention;
  const commentHooks = useRef(comments);
  commentHooks.current = comments;
  const noAccess = useRef(onNoAccess);
  noAccess.current = onNoAccess;
  // Read through a ref, so a new navigate function on each render doesn't remount the editor.
  const opener = useRef(openPage);
  opener.current = openPage;
  const host = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<EditorState>("connecting");
  const [editor, setEditor] = useState<Editor | null>(null);
  // Recovery (step 8b): text from this device that the server refused, kept for the person; and a counter that
  // remounts the page from the server's copy.
  const [recovered, setRecovered] = useState<Recovery | null>(null);
  const [generation, setGeneration] = useState(0);
  const lastRecovery = useRef(0);
  const localName = local?.name;
  const openLocal = local?.open;
  // Through a ref, so a new function on each render doesn't remount the editor.
  const marker = useRef(local?.mark);
  marker.current = local?.mark;
  const older = useRef(local?.older);
  older.current = local?.older;
  const marked = useRef(local?.unsent);
  marked.current = local?.unsent;
  // The editor keeps the source it mounted with; this one reads the latest prop, so a new object on each render doesn't
  // remount the page. Only whether there is one, and whether it uploads, decides what the editor offers.
  const files = useRef(attachments);
  files.current = attachments;
  // As with files: read through a ref, and only whether there is one remounts the page.
  const titler = useRef(linkTitle);
  titler.current = linkTitle;
  const hasTitles = linkTitle !== undefined;
  // Losing linkTitle flips hasTitles and remounts without it, so the ref holds one whenever this runs.
  const titles = useMemo(() => (hasTitles ? (url: string) => titler.current!(url) : null), [hasTitles]);
  const [uploadProblem, setUploadProblem] = useState<string | null>(null);
  const hasSource = attachments !== undefined;
  const canUpload = attachments?.upload !== undefined;
  const canCopy = attachments?.copy !== undefined;
  const hasState = attachments?.state !== undefined;
  const source = useMemo<AttachmentSource | undefined>(() => {
    if (!hasSource) return undefined;
    return {
      url: (id) => files.current?.url(id) ?? "",
      ...(canUpload
        ? {
            upload: (file: File) => {
              const upload = files.current?.upload;
              return upload === undefined ? Promise.reject(new Error("Files can't be added here.")) : upload(file);
            },
          }
        : {}),
      // A pasted file's own copy for this page (decision 0160): without this a pasted picture stays the other page's.
      ...(canCopy
        ? {
            copy: (id: string) => {
              const copy = files.current?.copy;
              return copy === undefined ? Promise.reject(new Error("nobody to ask")) : copy(id);
            },
            unfinished: { list: () => files.current?.unfinished?.list() ?? [], add: (ids: readonly string[]) => files.current?.unfinished?.add(ids), done: (id: string) => files.current?.unfinished?.done(id) },
          }
        : {}),
      // Why a file can't be opened: without this a page never says so.
      ...(hasState
        ? {
            state: (id: string) => {
              const state = files.current?.state;
              return state === undefined ? Promise.reject(new Error("nobody to ask")) : state(id);
            },
          }
        : {}),
      onError: (message, file) => {
        setUploadProblem(file.name === "" ? message : `${file.name}: ${message}`);
        files.current?.onError?.(message, file);
      },
    };
  }, [hasSource, canUpload, canCopy, hasState]);

  const dismissRecovered = () => {
    for (const name of recovered?.copies ?? []) {
      marker.current?.(name, false);
      const old = new Y.Doc();
      void openLocal?.(name, old).then((stored) => stored?.clear()).finally(() => old.destroy());
    }
    setRecovered(null);
  };

  useEffect(() => {
    let doc = new Y.Doc();
    let copy: LocalCopy | null = null;
    let connection: PageConnection | null = null;
    let editor: Editor | null = null;
    let disposed = false;
    let reopens = 0;
    let staleRefusals = 0;
    // The stored copy came with edits from an earlier session that the server hasn't saved: a refusal is about those.
    let carried = false;
    let off = () => {};
    // Only a stored copy can hold edits after the page closes, so only it is marked.
    const mark = (unsent: boolean) => {
      if (copy !== null && localName !== undefined) marker.current?.(localName, unsent);
    };

    const show = (next: Editor | null) => {
      editor = next;
      setEditor(next);
    };
    const clearPreview = () => preview.current?.replaceChildren();
    const mount = (): boolean => {
      if (editor !== null || host.current === null) return true;
      try {
        show(
          mountEditor({
            element: host.current,
            ydoc: doc,
            extensions: [
              ...editingExtensions({
                refs,
                openPage: (id) => opener.current(id),
                partial: {},
                onMention: (item) => {
                  if (item.kind === "user") mentionHook.current?.(item.targetId);
                },
                ...(source === undefined ? {} : { attachments: source }),
                linkTitle: titles,
                ai: () => aiHook.current?.() ?? false,
              }),
              Comments.configure({ onSelect: (id) => commentHooks.current?.onSelect(id) }),
            ],
          }),
        );
        clearPreview();
        return true;
      } catch {
        // The body failed validation: never load it, stop syncing it, and drop any local copy of it.
        disposed = true;
        off();
        connection?.close();
        mark(false);
        void copy?.clear();
        clearPreview();
        setState("invalid");
        return false;
      }
    };

    const update = () => {
      if (disposed || connection === null) return;
      if (connection.status === "expired" && reopens < MAX_REOPENS) {
        reopens++;
        off();
        connection = connect(pageId, doc);
        off = connection.onChange(update);
        setState("connecting");
        return;
      }
      // A refusal of a page this device hasn't changed since it opened (its document holds no change of its own) can't
      // be about it: the server is refusing edits an earlier connection to the page sent on the tab's shared socket,
      // which arrived after the page reopened, say at view level. Reconnect the same document, keeping everything; a
      // few times at most, in case it is about what the device holds after all, such as a copy from another session.
      if (connection.status === "rejected" && !carried && !doc.store.clients.has(doc.clientID) && staleRefusals < MAX_STALE_REFUSALS) {
        staleRefusals++;
        off();
        connection.close();
        connection = connect(pageId, doc);
        off = connection.onChange(update);
        setState("connecting");
        return;
      }
      const refused = (connection.status === "rejected" || connection.status === "too-large") && Date.now() - lastRecovery.current > RECOVERY_WINDOW_MS;
      // Access moved between view and edit (M2 PR 6b): reopen at the new level. Text only if some was unsent.
      const changed = connection.status === "access-changed";
      if (refused || changed) {
        // The server refused what this device holds, or no longer takes it at this level. Keep its text for the person
        // if any of it is at risk, drop the local copy, and start again from the server's body. A second refusal soon
        // after stops here instead of looping.
        if (refused) lastRecovery.current = Date.now();
        // Only text is offered back: an empty offer would replace, in the notice, text an earlier recovery still holds.
        const text = refused || carried || connection.unsent ? recoverText(doc) : "";
        const because = !refused ? "access-changed" : connection.status === "too-large" ? "full" : "refused";
        const recovery: Recovery | null = text.trim() === "" ? null : { text, because };
        disposed = true;
        off();
        connection.close();
        editor?.destroy();
        show(null);
        clearPreview();
        mark(false);
        void (copy === null ? Promise.resolve() : copy.clear()).finally(() => {
          if (recovery !== null) setRecovered(recovery);
          setGeneration((g) => g + 1);
        });
        return;
      }
      if (connection.status === "open") {
        reopens = 0;
        if (!mount()) return;
      }
      const next = stateOf(connection, isOnline(), copy !== null);
      if (next === "no-access") {
        // Access is gone: so is what this device kept of the page.
        editor?.destroy();
        show(null);
        clearPreview();
        // Asked before the mark goes, which is all that says so.
        const lost = carried || connection.unsent || (localName !== undefined && marked.current?.(localName) === true);
        carried = false;
        mark(false);
        void copy?.clear();
        noAccess.current?.(lost);
      }
      editor?.setEditable(next !== "rejected" && next !== "blocked" && next !== "signed-out" && next !== "view-only");
      if (connection.saved) {
        mark(false);
        carried = false;
      }
      setState(next);
    };
    const onNetwork = () => update();
    addEventListener("online", onNetwork);
    addEventListener("offline", onNetwork);

    const start = () => {
      connection = connect(pageId, doc);
      off = connection.onChange(update);
      // A change the server hasn't saved: a local edit (the connection, listening first, now holds it unsent) or one
      // made while not connected. A change from the server leaves the page saved. Saving clears the mark, in update().
      // Nothing is marked once the page is closed or its copy deleted; the document goes with the page.
      doc.on("update", () => {
        if (!disposed && connection !== null && !connection.saved) mark(true);
      });
      update();
    };

    if (localName === undefined || openLocal === undefined) start();
    else
      void (async () => {
        copy = await openLocal(localName, doc);
        if (disposed) return void copy?.destroy();
        if (copy !== null && !isValidBody(doc)) {
          // A local copy that fails validation is deleted, never mounted; the server's body replaces it.
          await copy.clear();
          doc.destroy();
          doc = new Y.Doc();
          copy = await openLocal(localName, doc);
          if (disposed) return void copy?.destroy();
        }
        carried = copy !== null && (marked.current?.(localName) ?? false);
        const kept: Recovery = { text: "", because: "updated", copies: [] };
        for (const name of copy === null ? [] : (older.current?.(localName) ?? [])) {
          const old = new Y.Doc();
          const stored = await openLocal(name, old);
          if (disposed || stored === null) {
            await stored?.destroy();
            old.destroy();
            if (disposed) return;
            continue;
          }
          const text = takeOver(doc, old);
          if (text === null) {
            mark(true);
            carried = true;
            marker.current?.(name, false);
            await stored.clear();
          } else {
            // Kept until the person has the text: it is nowhere else.
            kept.text = kept.text === "" ? text : `${kept.text}\n\n${text}`;
            kept.copies!.push(name);
            await stored.destroy();
          }
          old.destroy();
          if (disposed) return;
        }
        // With what a refusal just offered, if it did.
        if (kept.text !== "") setRecovered((offered) => (offered === null || offered.copies !== undefined ? kept : { ...kept, text: `${offered.text}\n\n${kept.text}`, because: offered.because }));
        if (copy !== null && hasContent(doc)) {
          // Open at once: paint the stored body now, mount the editor on the next frame.
          if (preview.current !== null) paintPreview(preview.current, doc);
          requestAnimationFrame(() => {
            if (!disposed) mount();
          });
        }
        start();
      })();

    return () => {
      disposed = true;
      off();
      removeEventListener("online", onNetwork);
      removeEventListener("offline", onNetwork);
      connection?.close();
      editor?.destroy();
      setEditor(null);
      const closing = copy;
      const closed = doc;
      void (closing === null ? Promise.resolve() : closing.destroy()).finally(() => closed.destroy());
    };
  }, [pageId, connect, refs, localName, openLocal, generation, source, titles]);

  useEffect(() => {
    commentHooks.current?.onEditor(editor);
  }, [editor]);

  const tell = useRef(onState);
  tell.current = onState;
  useLayoutEffect(() => tell.current?.(state), [state]);

  return (
    <section className="editor-pane">
      {onState !== undefined ? null : (
        <p className={stateClass(state)} role="status" aria-live="polite" data-state={state}>
          {labels?.[state] ?? STATE_LABEL[state]}
        </p>
      )}
      {uploadProblem === null ? null : (
        <p className="problem upload-problem" role="alert">
          {uploadProblem}{" "}
          <button type="button" className="link" onClick={() => setUploadProblem(null)}>
            Dismiss
          </button>
        </p>
      )}
      {recovered === null ? null : <Recovered {...recovered} pageId={pageId} onDismiss={dismissRecovered} />}
      <div ref={host} className="editor" hidden={state === "no-access" || state === "invalid"} />
      <div ref={preview} className="editor preview" aria-hidden="true" hidden={state === "no-access" || state === "invalid"} />
      {editor === null ? null : (
        <>
          <SlashMenu editor={editor} refs={refs} {...(source === undefined ? {} : { attachments: source })} />
          <MentionMenu editor={editor} />
          <TableControls editor={editor} />
          {hasTitles ? <LinkOfferButton editor={editor} /> : null}
        </>
      )}
    </section>
  );
}

/** What the server refused, kept for the person: they can download or copy it, then dismiss it. */
function Recovered({ text, because, pageId, onDismiss }: Recovery & { pageId: string; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${pageId}-from-this-device.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <div className="recovered" role="alert">
      <p>{RECOVERED_BECAUSE[because]} The text this device had is kept here until you dismiss it.</p>
      <div className="actions">
        <button type="button" onClick={download}>
          Download the text
        </button>
        <button type="button" onClick={copy}>
          {copied ? "Copied" : "Copy the text"}
        </button>
        <button type="button" className="link" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
