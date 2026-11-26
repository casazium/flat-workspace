import type { Editor } from "@tiptap/core";
import { DOMSerializer } from "@tiptap/pm/model";
import { decodeDoc, encodeDoc, jsonToYDoc, schema, yDocToDoc } from "@workspace/editor";
import { generateDocument, MAX_BLOCKS } from "@workspace/editor/fixtures";
import { DEFAULT_BUDGET, dormantCount, mountEditor, PartialMount } from "@workspace/editor/tiptap";

/**
 * Spike A benchmark page logic. Modes:
 * - "tiptap": decode the stored body, validate, mount TipTap. First paint is when the editor is on screen.
 * - "cached": paint the stored HTML of the first blocks immediately, then decode, validate and mount TipTap
 *   in place of it. First paint is the cached HTML; interactive is when the editor replaces it.
 * - "partial", "cached-partial": the same, with partial mounting (M1 step 9): blocks past `budget` start dormant.
 */
export const MODES = ["tiptap", "cached", "partial", "cached-partial"] as const;
export type Mode = (typeof MODES)[number];
/** cv: apply CSS content-visibility to blocks, so the browser can skip layout and paint of off-screen ones. */
export type BenchParams = { mode: Mode; blocks: number; cv: boolean; budget: number };

/** How many blocks the cached HTML covers: enough to fill a tall screen. */
export const VISIBLE_BLOCKS = 60;

export function parseParams(search: string): BenchParams {
  const q = new URLSearchParams(search);
  const mode = q.get("mode") ?? "tiptap";
  if (!(MODES as readonly string[]).includes(mode)) throw new Error(`unknown mode "${mode}"`);
  const raw = q.get("blocks") ?? "5000";
  const blocks = Number(raw);
  if (!/^\d+$/.test(raw) || blocks < 1 || blocks > MAX_BLOCKS) throw new Error(`blocks must be 1 to ${MAX_BLOCKS}`);
  const cv = q.get("cv") ?? "0";
  if (cv !== "0" && cv !== "1") throw new Error("cv must be 0 or 1");
  const rawBudget = q.get("budget") ?? String(DEFAULT_BUDGET);
  const budget = Number(rawBudget);
  if (!/^\d+$/.test(rawBudget) || budget < 1) throw new Error("budget must be a positive whole number");
  return { mode: mode as Mode, blocks, cv: cv === "1", budget };
}

export type Fixture = { bytes: Uint8Array; cachedHtml: string };

/** Build what a returning user would have cached: the encoded body and the HTML of the visible blocks. */
export function prepareFixture(blocks: number, seed = 1): Fixture {
  const ydoc = jsonToYDoc(generateDocument({ blocks, seed }));
  const doc = yDocToDoc(ydoc);
  const visible = doc.cut(0, positionAfter(doc, Math.min(VISIBLE_BLOCKS, doc.childCount)));
  const container = document.createElement("div");
  container.append(DOMSerializer.fromSchema(schema).serializeFragment(visible.content));
  return { bytes: encodeDoc(ydoc), cachedHtml: container.innerHTML };
}

function positionAfter(doc: { child(i: number): { nodeSize: number } }, count: number): number {
  let pos = 0;
  for (let i = 0; i < count; i++) pos += doc.child(i).nodeSize;
  return pos;
}

export type Clock = () => number;
export type Frame = () => Promise<void>;

/** Resolves after the next frame has been painted: rAF runs before paint, the timeout after it. */
export const nextPaint: Frame = () =>
  new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

/** Where the time to interactive goes, after any cached paint. */
export type Phases = { decodeMs: number; validateMs: number; buildMs: number; paintMs: number };

export type RunResult = {
  mode: Mode;
  blocks: number;
  cv: boolean;
  firstPaintMs: number;
  interactiveMs: number;
  /** Top-level blocks rendered dormant at interactive. */
  dormant: number;
  phases: Phases;
  heapBytes: number | null;
  editor: Editor;
};

export async function run(
  root: HTMLElement,
  params: BenchParams,
  fixture: Fixture,
  clock: Clock = () => performance.now(),
  frame: Frame = nextPaint,
): Promise<RunResult> {
  root.classList.toggle("cv", params.cv);
  const t0 = clock();
  let firstPaintMs: number | undefined;
  let cached: HTMLElement | undefined;

  if (params.mode.startsWith("cached")) {
    cached = document.createElement("div");
    cached.className = "ProseMirror cached";
    cached.innerHTML = fixture.cachedHtml;
    root.append(cached);
    await frame();
    firstPaintMs = clock() - t0;
  }

  const host = document.createElement("div");
  root.append(host);
  const tDecode = clock();
  const ydoc = decodeDoc(fixture.bytes);
  const tValidate = clock();
  let tBuild = tValidate;
  const extensions = params.mode.endsWith("partial") ? [PartialMount.configure({ budget: params.budget })] : [];
  const editor = mountEditor({ element: host, ydoc, extensions, onValidated: () => (tBuild = clock()) });
  const tPaint = clock();
  cached?.remove();
  await frame();
  const tDone = clock();

  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return {
    mode: params.mode,
    blocks: params.blocks,
    cv: params.cv,
    firstPaintMs: firstPaintMs ?? tDone - t0,
    interactiveMs: tDone - t0,
    dormant: dormantCount(editor.view),
    phases: { decodeMs: tValidate - tDecode, validateMs: tBuild - tValidate, buildMs: tPaint - tBuild, paintMs: tDone - tPaint },
    heapBytes: memory ? memory.usedJSHeapSize : null,
    editor,
  };
}

export const POSITIONS = ["top", "middle", "end"] as const;
export type Position = (typeof POSITIONS)[number];

/** Put the cursor at the end of the paragraph nearest the top, middle or end of the page, and focus. */
export function focusAt(editor: Editor, where: Position): number {
  if (!(POSITIONS as readonly string[]).includes(where)) throw new Error(`unknown position "${where}"`);
  const doc = editor.state.doc;
  const start = where === "top" ? 0 : where === "middle" ? Math.floor(doc.childCount / 2) : doc.childCount - 1;
  let pos = -1;
  doc.forEach((node, offset, index) => {
    if (pos === -1 && index >= start && node.type.name === "paragraph") pos = offset + node.nodeSize - 1;
  });
  if (pos === -1) {
    doc.forEach((node, offset, index) => {
      if (index < start && node.type.name === "paragraph") pos = offset + node.nodeSize - 1;
    });
  }
  if (pos === -1) throw new Error("no paragraph to type into");
  editor.commands.setTextSelection(pos);
  // Focus synchronously. TipTap's focus() command defers to requestAnimationFrame on desktop, so keystrokes
  // sent right after it can arrive before focus does (seen in Chromium).
  editor.view.focus();
  editor.commands.scrollIntoView();
  return pos;
}

/**
 * Keystroke latency: from the browser's beforeinput event to the next painted frame after the editor
 * applied the change. Returns the live sample list and a function that removes the listeners.
 */
export function probeLatency(editor: Editor, clock: Clock = () => performance.now(), frame: Frame = nextPaint) {
  const samples: number[] = [];
  let started: number | undefined;
  const onInput = () => {
    started = clock();
  };
  const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => {
    if (!transaction.docChanged || started === undefined) return;
    const t = started;
    started = undefined;
    void frame().then(() => samples.push(clock() - t));
  };
  editor.view.dom.addEventListener("beforeinput", onInput, { capture: true });
  editor.on("transaction", onTransaction);
  return {
    samples,
    stop: () => {
      editor.view.dom.removeEventListener("beforeinput", onInput, { capture: true });
      editor.off("transaction", onTransaction);
    },
  };
}
