import { Extension, type Editor } from "@tiptap/core";
import type { Node as PMNode, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import type { EditorView, NodeView } from "@tiptap/pm/view";
import { setSlash, slashState } from "./slash.ts";

/**
 * Images and files in the editor (M4 PR 1; decision 0060). Our schema already stores an uploaded file as a block naming
 * an attachment by id (`image` with `attachmentId`, or `file`); this adds how they look and how they get there.
 *
 * The app supplies an `AttachmentSource`: where an attachment's bytes are read from (a same-origin URL for people
 * signed in, a fetched copy for a read-only link's viewer) and, where the reader may edit, how a file is uploaded.
 * Pasting or dropping files uploads them and inserts a block for each once it's stored; nothing is inserted for a file
 * that fails, and the app is told why.
 *
 * An image or file block that is itself pasted, or dragged in from another window, names a file of the page it came
 * from, which not everyone who reads this page may open. The source is asked for a copy that belongs to this page, and
 * the blocks are pointed at it (decision 0160).
 */

/** What the server says about a stored file. */
export type StoredFile = { id: string; name: string; size: number; mediaType: string };

export type AttachmentSource = {
  /** Where the attachment's bytes can be read from: a URL, or one that's ready later. */
  url(id: string): string | Promise<string>;
  /** Stores a file; absent where the reader can't add files. */
  upload?: (file: File) => Promise<StoredFile>;
  /**
   * The id of this page's own copy of a file pasted here: the same id when it needs none. Absent where the reader can't
   * add files. `NotCopied` says why there can be none, and `CopiesBusy` that no more can be made just now; any other
   * failure means it is asked again later.
   */
  copy?: (id: string) => Promise<string>;
  /**
   * Where the pasted files still without a copy are remembered, so that a page left before its answer, or closed while
   * offline, finishes them when it is next opened. Without it they are forgotten with the page.
   */
  unfinished?: { list(): readonly string[]; add(ids: readonly string[]): void; done(id: string): void };
  /** Told why an upload or a copy failed, to show it. */
  onError?: (message: string, file: { readonly name: string }) => void;
  /**
   * Whether the server found malware in an attachment (M7 PR 6c), so the page can say why it isn't shown: the refusal
   * itself can't be read from an image or a download link. `missing`: the server has no such file for this reader
   * (decision 0151), deleted or not theirs to open. Absent, or failing, says nothing.
   */
  state?: (id: string) => Promise<{ malware: boolean; missing?: boolean }>;
};

/** There can be no copy of a pasted file: its message says why, for the person who pasted it. */
export class NotCopied extends Error {
  override name = "NotCopied";
}

/** The server is making as many copies for this person as it does at once: the rest wait their turn. */
export class CopiesBusy extends Error {
  override name = "CopiesBusy";
}
/** How long every copy waits after `CopiesBusy`. */
export const BUSY_MS = 2_000;

export const MALWARE_IMAGE_TEXT = "This image was found to hold malware, so it isn't shown.";
export const MALWARE_FILE_TEXT = "Found to hold malware: it can't be downloaded.";
/** Not that it was deleted: the server answers the same for a file this reader may not open. */
export const MISSING_FILE_TEXT = "This file isn't available.";

/**
 * When a file or image that couldn't be shown is asked for again: the network was away, a link stopped for a moment, or
 * the server was restarting. After the last, it is asked for once the browser is back online or its tab is looked at
 * again, so a view never goes on saying something is gone long after it's back.
 */
export const ASK_AGAIN_MS: readonly number[] = [3_000, 15_000, 60_000];
/** Looking at the tab again asks at most this often. */
export const LOOK_AGAIN_MS = 60_000;

/** One view's next time to ask, by the clock or by the browser waking; `stop` when the view shows something else or is gone. */
function askingAgain() {
  let times = 0;
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ask: (() => void) | null = null;
  const stop = () => {
    clearTimeout(timer);
    ask = null;
    window.removeEventListener("online", go);
    document.removeEventListener("visibilitychange", looked);
  };
  const go = () => {
    const now = ask;
    stop();
    now?.();
  };
  const looked = () => {
    if (document.visibilityState === "visible" && Date.now() - last >= LOOK_AGAIN_MS) go();
  };
  return {
    later(next: () => void) {
      stop();
      ask = next;
      last = Date.now();
      const wait = ASK_AGAIN_MS[times];
      if (wait !== undefined) {
        times++;
        timer = setTimeout(go, wait);
      }
      window.addEventListener("online", go);
      document.addEventListener("visibilitychange", looked);
    },
    stop,
    /** Another attachment: its times start from the first. */
    restart() {
      stop();
      times = 0;
    },
  };
}

type Why = "malware" | "missing" | null;
/** Tells `answered` why an attachment can't be opened, or null when it can, while the view still shows it; nothing when the source can't say. */
function checkState(source: AttachmentSource, id: string, current: () => boolean, answered: (why: Why) => void, failed: () => void = () => {}): void {
  if (source.state === undefined) return;
  source.state(id).then(
    (s) => {
      if (current()) answered(s.malware ? "malware" : s.missing === true ? "missing" : null);
    },
    () => {
      if (current()) failed();
    },
  );
}

/**
 * The files each source last said are missing. Page history draws a version again whenever the page beside it changes,
 * and the words would go and come back each time.
 */
const saidMissing = new WeakMap<AttachmentSource, Set<string>>();
const missingFrom = (source: AttachmentSource): Set<string> => {
  let ids = saidMissing.get(source);
  if (ids === undefined) saidMissing.set(source, (ids = new Set()));
  return ids;
};

export const NO_SOURCE: AttachmentSource = { url: () => "" };

/** The block a stored file becomes: an image for the image types the server shows inline, otherwise a file. */
export function blockFor(editor: Editor, stored: StoredFile): PMNode {
  const n = editor.schema.nodes;
  if (stored.mediaType.startsWith("image/")) return n["image"]!.create({ attachmentId: stored.id, url: null, alt: stored.name });
  return n["file"]!.create({ attachmentId: stored.id, name: stored.name, size: stored.size });
}

/** "12 KB", "3.4 MB": sizes as people read them. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)} ${units[unit]}`;
}

function setId(dom: HTMLElement, node: PMNode): void {
  const id = node.attrs["id"] as string | null;
  if (id === null) delete dom.dataset["id"];
  else dom.dataset["id"] = id;
}

/** Calls `use` with the URL, now or when it's ready, unless `current` says the view has moved on. */
function resolve(source: AttachmentSource, id: string, current: () => boolean, use: (url: string) => void, fail: () => void): void {
  let got: string | Promise<string>;
  try {
    got = source.url(id);
  } catch {
    fail();
    return;
  }
  if (typeof got === "string") {
    if (got === "") fail();
    else use(got);
    return;
  }
  got.then(
    (url) => {
      if (current()) use(url);
    },
    () => {
      if (current()) fail();
    },
  );
}

/**
 * An image: from the web by URL, loaded with no referrer, or an attachment from the source. One that can't be loaded
 * shows its description instead of a broken picture.
 */
export function imageView(initial: PMNode, source: AttachmentSource = NO_SOURCE): NodeView {
  let node = initial;
  let shown = "";
  let drawn: string | null = null;
  const again = askingAgain();
  const dom = document.createElement("figure");
  dom.dataset["type"] = "image";
  dom.contentEditable = "false";
  const render = () => {
    setId(dom, node);
    const url = node.attrs["url"] as string | null;
    const attachment = node.attrs["attachmentId"] as string | null;
    const alt = String(node.attrs["alt"] ?? "");
    const key = `${url}|${attachment}|${alt}|${String(node.attrs["width"])}`;
    if (key === shown) return;
    if (drawn === attachment) again.stop();
    else again.restart();
    drawn = attachment;
    shown = key;
    delete dom.dataset["url"];
    delete dom.dataset["attachment"];
    delete dom.dataset["missing"];
    delete dom.dataset["malware"];
    const img = document.createElement("img");
    img.alt = alt;
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    if (node.attrs["width"] !== null) img.width = Number(node.attrs["width"]);
    const missing = () => {
      dom.dataset["missing"] = "true";
      const note = document.createElement("span");
      note.className = "image-missing";
      note.textContent = alt === "" ? "Image unavailable" : `Image unavailable: ${alt}`;
      dom.replaceChildren(note);
      if (attachment === null) return;
      const current = () => shown === key;
      const redraw = () => {
        shown = "";
        render();
      };
      let gone = false;
      const ask = () =>
        checkState(
          source,
          attachment,
          current,
          (why) => {
            if (why === "malware") {
              dom.dataset["malware"] = "true";
              note.textContent = MALWARE_IMAGE_TEXT;
            } else if (why === "missing") {
              // What the words already say.
              gone = true;
              again.later(ask);
            } else if (gone) redraw();
            // There, but it didn't load: a moment without network, or not an image a browser can read.
            else again.later(redraw);
          },
          () => again.later(ask),
        );
      ask();
    };
    img.addEventListener("error", () => {
      if (shown === key) missing();
    });
    dom.replaceChildren(img);
    if (url !== null) {
      dom.dataset["url"] = url;
      img.src = url;
    } else if (attachment !== null) {
      dom.dataset["attachment"] = attachment;
      resolve(
        source,
        attachment,
        () => shown === key,
        (src) => (img.src = src),
        missing,
      );
    } else missing();
  };
  render();
  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      render();
      return true;
    },
    destroy() {
      shown = "";
      again.stop();
    },
    ignoreMutation: () => true,
  };
}

/** A file: its name and size, as a link that downloads it once its URL is known. */
export function fileView(initial: PMNode, source: AttachmentSource = NO_SOURCE): NodeView {
  let node = initial;
  let shown = "";
  const again = askingAgain();
  const dom = document.createElement("div");
  dom.dataset["type"] = "file";
  dom.contentEditable = "false";
  const render = () => {
    setId(dom, node);
    const id = node.attrs["attachmentId"] as string;
    const name = String(node.attrs["name"]);
    const size = node.attrs["size"] as number | null;
    const key = `${id}|${name}|${String(size)}`;
    if (key === shown) return;
    if (dom.dataset["attachment"] === id) again.stop();
    else again.restart();
    shown = key;
    dom.dataset["attachment"] = id;
    delete dom.dataset["missing"];
    delete dom.dataset["malware"];
    const a = document.createElement("a");
    a.className = "file-block";
    a.download = name;
    a.rel = "noopener";
    const label = document.createElement("span");
    label.className = "file-name";
    label.textContent = name;
    a.append(label);
    if (size !== null) {
      const bytes = document.createElement("span");
      bytes.className = "file-size";
      bytes.textContent = formatSize(size);
      a.append(" ", bytes);
    }
    dom.replaceChildren(a);
    const current = () => shown === key;
    let closed = false;
    resolve(
      source,
      id,
      current,
      // Never given back to a file found infected or missing, whichever answer comes first.
      (href) => {
        if (!closed) a.href = href;
      },
      () => (dom.dataset["missing"] = "true"),
    );
    const note = document.createElement("span");
    const say = (why: "malware" | "missing") => {
      closed = true;
      delete dom.dataset["missing"];
      dom.dataset[why] = "true";
      a.removeAttribute("href");
      a.removeAttribute("download");
      note.className = `file-${why}`;
      note.textContent = why === "malware" ? MALWARE_FILE_TEXT : MISSING_FILE_TEXT;
      if (note.parentNode === null) a.append(" ", note);
    };
    const missing = missingFrom(source);
    if (missing.has(id)) say("missing");
    // Asked at once, as a failed download isn't something the page can see.
    const ask = () =>
      checkState(
        source,
        id,
        current,
        (why) => {
          if (why === "missing") missing.add(id);
          else missing.delete(id);
          if (why !== null) say(why);
          if (why === "missing") again.later(ask);
          if (why === null && closed) {
            // There after all: drawn afresh, with its link.
            shown = "";
            render();
          }
        },
        () => {
          if (closed) again.later(ask);
        },
      );
    ask();
  };
  render();
  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      render();
      return true;
    },
    destroy() {
      shown = "";
      again.stop();
    },
    // Clicking the link downloads; the editor doesn't treat it as a selection.
    stopEvent: (event) => event.type === "click",
    ignoreMutation: () => true,
  };
}

/**
 * Uploads files and inserts a block for each at `at` (a position between blocks, mapped through edits made while they
 * upload), or after the selection's block. Files are stored one after another, in order; a failed one is skipped and
 * reported. Resolves with how many were inserted.
 */
export async function insertFiles(editor: Editor, files: readonly File[], source: AttachmentSource, at?: number): Promise<number> {
  if (source.upload === undefined || files.length === 0) return 0;
  // The insertion point rides along with the document, so edits made during the upload don't misplace the blocks.
  let pos = at ?? afterSelectionBlock(editor);
  const follow = ({ transaction }: { transaction: Transaction }) => {
    pos = transaction.mapping.map(pos);
  };
  editor.on("transaction", follow);
  let inserted = 0;
  try {
    for (const file of files) {
      let stored: StoredFile;
      try {
        stored = await source.upload(file);
      } catch (error) {
        source.onError?.(error instanceof Error ? error.message : String(error), file);
        continue;
      }
      if (editor.isDestroyed) break;
      const block = blockFor(editor, stored);
      const target = Math.min(pos, editor.state.doc.content.size);
      editor.view.dispatch(editor.state.tr.insert(target, block));
      inserted++;
    }
  } finally {
    editor.off("transaction", follow);
  }
  return inserted;
}

/**
 * The slash menu's Upload: removes the "/query" text, closes the menu and uploads the files, putting their blocks where
 * the paragraph was (before it, so the cursor stays in the now empty paragraph below them). False when the menu isn't
 * open or nothing can be uploaded.
 */
export function uploadFromSlash(editor: Editor, files: readonly File[], source: AttachmentSource): boolean {
  const menu = slashState(editor.state);
  if (!menu.active || source.upload === undefined || files.length === 0) return false;
  const tr = editor.state.tr.delete(menu.from, menu.to);
  const before = tr.doc.resolve(menu.from).before();
  editor.view.dispatch(tr);
  setSlash(editor, { close: true });
  void insertFiles(editor, files, source, before);
  return true;
}

/** The position just after the top-level block holding the selection. */
function afterSelectionBlock(editor: Editor): number {
  const { $to } = editor.state.selection;
  return $to.depth === 0 ? $to.pos : $to.after(1);
}

/** The position between top-level blocks nearest a drop. */
function dropTarget(view: EditorView, event: DragEvent): number | undefined {
  const found = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (found === null) return undefined;
  const $pos = view.state.doc.resolve(found.pos);
  return $pos.depth === 0 ? $pos.pos : $pos.after(1);
}

/** The file an image or file block names, or null for any other block and for an image from the web. */
const fileIn = (node: PMNode): string | null => (node.type.name === "image" || node.type.name === "file" ? (node.attrs["attachmentId"] as string | null) : null);
/** How many copies are asked for at once: a pasted page may hold hundreds of pictures. */
const COPIES_AT_ONCE = 4;

/**
 * Asks for this page's own copy of each file pasted, and points every block here that names the file at it, as this
 * person's edit but not as a step to undo: to them, the picture was pasted, and that is all. A failure is asked about
 * again as `askingAgain` says, for as long as the page still shows the file.
 */
function pastedFiles(editor: Editor, source: AttachmentSource) {
  const { copy } = source;
  const waiting: string[] = [];
  const known = new Map<string, ReturnType<typeof askingAgain>>();
  /** Undone before they were done: a redo would bring back the other page's file, so they are asked about then. */
  const undone = new Set<string>();
  let running = 0;
  let stopped = false;
  let busy: ReturnType<typeof setTimeout> | undefined;
  const find = (id: string): Array<{ pos: number; node: PMNode }> => {
    const found: Array<{ pos: number; node: PMNode }> = [];
    editor.state.doc.descendants((node, pos) => {
      if (fileIn(node) === id) found.push({ pos, node });
    });
    return found;
  };
  const add = (id: string) => {
    known.set(id, askingAgain());
    queueMicrotask(() => next(id));
  };
  const forget = (id: string) => {
    known.get(id)?.stop();
    if (known.delete(id)) source.unfinished?.done(id);
  };
  const ask = async (id: string): Promise<void> => {
    // Undone, or never let in: nothing to copy.
    if (find(id).length === 0) {
      undone.add(id);
      return forget(id);
    }
    if (!editor.view.editable) return known.get(id)?.later(() => next(id));
    try {
      const mine = await copy!(id);
      if (stopped) return;
      // Editing may have ended meanwhile: asked again, it gets the same copy.
      if (!editor.view.editable) return known.get(id)?.later(() => next(id));
      const blocks = mine === id ? [] : find(id);
      // Its block went meanwhile, and may come back.
      if (mine !== id && blocks.length === 0) undone.add(id);
      if (blocks.length > 0) {
        const tr = editor.state.tr;
        for (const { pos } of blocks) tr.setNodeAttribute(pos, "attachmentId", mine);
        editor.view.dispatch(tr.setMeta("addToHistory", false));
      }
      forget(id);
    } catch (error) {
      if (stopped) return;
      if (error instanceof NotCopied) {
        const node = find(id)[0]?.node;
        source.onError?.(error.message, { name: String(node?.attrs["name"] ?? node?.attrs["alt"] ?? "") });
        forget(id);
      } else if (error instanceof CopiesBusy) {
        // Not a failure of this one: it keeps its place, and its times to ask again.
        waiting.unshift(id);
        busy ??= setTimeout(() => {
          busy = undefined;
          next();
        }, BUSY_MS);
      } else known.get(id)?.later(() => next(id));
    }
  };
  const next = (id?: string) => {
    if (id !== undefined) waiting.push(id);
    while (!stopped && busy === undefined && running < COPIES_AT_ONCE && waiting.length > 0) {
      running++;
      void ask(waiting.shift()!).finally(() => {
        running--;
        next();
      });
    }
  };
  return {
    /** Called before the blocks are in the page, so it asks once they are. */
    pasted(slice: Slice | undefined) {
      if (copy === undefined || slice === undefined || !editor.view.editable) return;
      const ids = new Set<string>();
      slice.content.descendants((node) => {
        const id = fileIn(node);
        if (id !== null && !known.has(id)) ids.add(id);
      });
      for (const id of ids) add(id);
      if (ids.size > 0) source.unfinished?.add([...ids]);
    },
    /** Called when the page changes: asks about files an undo took away that are back. */
    changed() {
      if (undone.size === 0 || !editor.view.editable) return;
      const back = [...undone].filter((id) => find(id).length > 0);
      for (const id of back) {
        undone.delete(id);
        if (!known.has(id)) add(id);
      }
      if (back.length > 0) source.unfinished?.add(back);
    },
    /** The editor's plugins may be set up anew while it stays open, which stops and starts this. */
    start() {
      stopped = false;
      if (copy !== undefined) for (const id of source.unfinished?.list() ?? []) if (!known.has(id)) add(id);
    },
    stop() {
      stopped = true;
      clearTimeout(busy);
      busy = undefined;
      waiting.length = 0;
      // Still remembered, for the next time the page is opened.
      for (const again of known.values()) again.stop();
      known.clear();
    },
  };
}

const filesOf = (list: FileList | null | undefined): File[] => (list === null || list === undefined ? [] : Array.from(list));

export const attachmentsKey = new PluginKey("attachments");

/**
 * Pasting or dropping files uploads them when the source can (and the editor is editable); the views for images and
 * files are registered here unless partial mounting registers them (editing.ts).
 */
export const Attachments = Extension.create<{ source: AttachmentSource; views: boolean }>({
  name: "attachments",
  addOptions: () => ({ source: NO_SOURCE, views: true }),
  addProseMirrorPlugins() {
    const { source, views } = this.options;
    const editor = this.editor;
    const copies = pastedFiles(editor, source);
    return [
      new Plugin({
        key: attachmentsKey,
        view: () => {
          copies.start();
          return {
            update: (view, before) => {
              if (view.state.doc !== before.doc) copies.changed();
            },
            destroy: () => copies.stop(),
          };
        },
        props: {
          ...(views ? { nodeViews: { image: (node: PMNode) => imageView(node, source), file: (node: PMNode) => fileView(node, source) } } : {}),
          handlePaste: (view, event, slice) => {
            const files = filesOf(event.clipboardData?.files);
            if (files.length === 0 || source.upload === undefined || !view.editable) {
              copies.pasted(slice);
              return false;
            }
            event.preventDefault();
            void insertFiles(editor, files, source);
            return true;
          },
          handleDrop: (view, event, slice, moved) => {
            const files = filesOf(event.dataTransfer?.files);
            if (files.length === 0 || source.upload === undefined || !view.editable) {
              // One moved within the page has its file already.
              if (!moved) copies.pasted(slice);
              return false;
            }
            event.preventDefault();
            void insertFiles(editor, files, source, dropTarget(view, event));
            return true;
          },
        },
      }),
    ];
  },
});
