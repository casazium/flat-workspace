import { MAX_INSTRUCTION, MAX_LANGUAGE, MAX_SELECTION, type Action } from "@workspace/ai/prompts";
import { acceptAnswer, assistRange, findHeld, holdRange, NOTES, PLACEMENT, rangeAbove, runSlashItem, separateUndo, slashState, takeSlashQuery, type AssistRange, type HeldRange } from "@workspace/editor/tiptap";
import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import type { AiStatus, InlineLine, InlineRequest } from "../workspace/api.ts";
import { layoutHeight, placeAt, seenNow, useSeen } from "../workspace/menuPlace.ts";
import { useNarrow } from "../workspace/narrow.ts";
import { FormatTools } from "../workspace/FormatTools.tsx";
import { useOnline } from "../workspace/online.ts";

type Editor = Parameters<typeof runSlashItem>[0];

/**
 * Inline assist (M6 PR 1; docs/design/m6-ai-mcp.md, "Inline assist"). A toolbar beside a selection offers formatting
 * and a link (decision 0125), Ask AI and Comment; `/ai` on an empty line asks about the text above. The answer streams into a panel, never into the page, and
 * only Accept puts it in, as the person's own edit. The selection is held as positions that follow everyone's edits,
 * so text someone changed meanwhile isn't written over: the answer goes in below it instead, and the panel says so.
 */
export type InlineAssistProps = {
  editor: Editor;
  pageId: string;
  title: string;
  /** What the server says about AI here; null while it hasn't said, or for someone who can't edit the page. */
  status: AiStatus | null;
  /** Whether there's a connection; the browser's word when not given. */
  online?: boolean | undefined;
  /** Whether this is one of the reader's own Private pages. */
  privatePage: boolean;
  ask: (request: InlineRequest, signal: AbortSignal, onLine: (line: InlineLine) => void) => Promise<void>;
  allowPrivate: () => Promise<void>;
  /** Starts a comment on the selection; absent where the reader can't comment. */
  onComment?: () => void;
  /** Asks the server about AI again: an answer was refused because AI was turned off or its key stopped working. */
  onStale?: () => void;
};

/** Refusals that mean what the app was told about AI here is out of date. */
const STALE = new Set(["off", "plan", "not-set-up", "key-broken", "key"]);
/** The shortcut that asks AI about the selection, for those who don't reach the toolbar with a mouse. */
const isAskKey = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "j";

const CHOICES: ReadonlyArray<{ action: Action; label: string }> = [
  { action: "improve", label: "Improve writing" },
  { action: "shorten", label: "Make shorter" },
  { action: "fix", label: "Fix spelling and grammar" },
  { action: "summarize", label: "Summarize" },
  { action: "translate", label: "Translate to…" },
  { action: "continue", label: "Continue writing" },
  { action: "custom", label: "Your own instruction…" },
];

type Asked = { range: AssistRange; held: HeldRange | null };
type Phase =
  | { kind: "choose" }
  | { kind: "streaming"; text: string }
  | { kind: "done"; text: string; stop: "end" | "limit" | "refusal" }
  | { kind: "failed"; text: string; message: string };

/** What a failure says, from the server's refusal or a line that ended the answer. */
const messageOf = (e: unknown): string => ((e as { status?: number }).status === 0 ? "AI needs a connection. Try again once you're online." : e instanceof Error ? e.message : String(e));

export function InlineAssist({ editor, pageId, title, status, online: given, privatePage, ask, allowPrivate, onComment, onStale }: InlineAssistProps) {
  const browserOnline = useOnline();
  const online = given ?? browserOnline;
  const [selected, setSelected] = useState(false);
  // Only while the page has the keyboard: not over a comment or anything else being typed.
  const [focused, setFocused] = useState(() => editor.isFocused);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "choose" });
  const [choice, setChoice] = useState<{ action: Action; language: string; instruction: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [allowing, setAllowing] = useState(false);
  const [allowProblem, setAllowProblem] = useState<string | null>(null);
  // Focus on the toolbar itself, reached from the keyboard, keeps it showing.
  const [onToolbar, setOnToolbar] = useState(false);
  // The link's address is being typed: the toolbar is that form alone.
  const [linking, setLinking] = useState(false);
  // Drawn again when the selection moves or the page scrolls, so the toolbar and panel follow their text.
  const [, moved] = useState(0);
  const running = useRef<AbortController | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const narrow = useNarrow();
  useSeen();
  const ai = status?.available === true;
  const latest = useRef({ ai, online });
  latest.current = { ai, online };

  // The toolbar follows the selection; `/ai` opens the panel on the text above.
  useEffect(() => {
    const update = () => {
      const { empty } = editor.state.selection;
      setSelected(!empty && editor.isEditable);
      if (!empty) moved((n) => n + 1);
      const menu = slashState(editor.state);
      // Not from inside the editor's own handler: taking the "/ai" away is a change of its own.
      if (menu.active && menu.asking === "ai") {
        queueMicrotask(() => {
          if (editor.isDestroyed || !takeSlashQuery(editor)) return;
          const above = rangeAbove(editor.state);
          open(above === null ? null : assistRange(editor.state, above));
        });
      }
    };
    update();
    const onFocus = () => setFocused(true);
    const onBlur = ({ event }: { event: FocusEvent }) => {
      // Moving to the toolbar from the keyboard isn't leaving: the toolbar stays for its buttons, until focus leaves it.
      if (event.relatedTarget instanceof Node && toolbarRef.current?.contains(event.relatedTarget)) setOnToolbar(true);
      setFocused(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!isAskKey(e) || editor.isDestroyed || !(e.target instanceof Node) || !editor.view.dom.contains(e.target)) return;
      if (editor.state.selection.empty || !editor.isEditable || !latest.current.ai) return;
      e.preventDefault();
      open(assistRange(editor.state));
    };
    const onScroll = () => moved((n) => n + 1);
    editor.on("transaction", update);
    // A page made read-only says so with "update", not a transaction: the toolbar goes with it.
    editor.on("update", update);
    editor.on("focus", onFocus);
    editor.on("blur", onBlur);
    document.addEventListener("keydown", onKey);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      editor.off("transaction", update);
      editor.off("update", update);
      editor.off("focus", onFocus);
      editor.off("blur", onBlur);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [editor]);
  useEffect(() => () => running.current?.abort(), []);
  // Someone who can no longer edit the page here (status gone) can't put an answer in: the panel goes.
  useEffect(() => {
    if (status !== null) return;
    running.current?.abort();
    running.current = null;
    setAsked(null);
  }, [status]);

  function open(range: AssistRange | null) {
    running.current?.abort();
    setNote(null);
    setChoice(null);
    setPhase({ kind: "choose" });
    setAsked(range === null ? { range: { from: 0, to: 0, text: "", before: "", after: "", widened: false }, held: null } : { range, held: holdRange(editor.state, range) });
  }
  const close = () => {
    running.current?.abort();
    running.current = null;
    setAsked(null);
    setChoice(null);
    editor.view.focus();
  };

  const run = (c: NonNullable<typeof choice>) => {
    if (asked === null) return;
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    let text = "";
    setPhase({ kind: "streaming", text });
    const { range } = asked;
    const request: InlineRequest = {
      pageId,
      action: c.action,
      selection: range.text,
      title,
      before: range.before,
      after: range.after,
      ...(c.action === "translate" ? { language: c.language } : {}),
      ...(c.action === "custom" ? { instruction: c.instruction } : {}),
    };
    let ended = false;
    ask(request, controller.signal, (line) => {
      if (controller.signal.aborted) return;
      if (line.type === "text") {
        text += line.text;
        setPhase({ kind: "streaming", text });
      } else if (line.type === "restart") {
        // Another model writes the answer from the start: the words so far were the one that declined.
        text = "";
        setPhase({ kind: "streaming", text });
      } else if (line.type === "done") {
        ended = true;
        setPhase({ kind: "done", text, stop: line.stop });
      } else {
        ended = true;
        setPhase({ kind: "failed", text, message: line.message });
        if (STALE.has(line.code)) onStale?.();
      }
    }).then(
      () => {
        if (!ended && !controller.signal.aborted) setPhase({ kind: "failed", text, message: "the answer stopped before it was finished: try again" });
      },
      (e: unknown) => {
        if (controller.signal.aborted) return;
        setPhase({ kind: "failed", text, message: messageOf(e) });
        const code = (e as { code?: unknown }).code;
        if (typeof code === "string" && STALE.has(code)) onStale?.();
      },
    );
  };
  const choose = (action: Action) => {
    const c = { action, language: "", instruction: "" };
    setChoice(c);
    if (action !== "translate" && action !== "custom") run(c);
  };
  const submitChoice = (e: FormEvent) => {
    e.preventDefault();
    if (choice !== null) run(choice);
  };
  const stop = () => {
    running.current?.abort();
    setPhase((p) => (p.kind === "streaming" ? { kind: "done", text: p.text, stop: "limit" } : p));
  };
  /** Where the asked-about text is now: held positions follow everyone's edits; unheld, it's where it was. */
  const whereNow = (a: Asked) => (a.held === null ? { from: a.range.from, to: a.range.to } : findHeld(editor.state, a.held));
  const accept = (text: string) => {
    if (asked === null || choice === null) return;
    // Edit access went while the answer was read: nothing goes in.
    if (!editor.isEditable) return close();
    const done = acceptAnswer(editor.state, asked.range, whereNow(asked), PLACEMENT[choice.action] ?? "replace", text);
    if (done !== null) {
      // A step of its own: undo takes the answer out, and only the answer.
      separateUndo(editor.state);
      editor.view.dispatch(done.tr.scrollIntoView());
      separateUndo(editor.state);
    }
    close();
    setNote(done?.note === null || done === null ? null : NOTES[done.note]);
  };

  // --- The toolbar ---
  // Selected only where the page can be edited, so formatting is always there to offer.
  const toolbar = asked === null && selected && (focused || onToolbar);
  const toolbarStyle = (): CSSProperties => {
    if (narrow) {
      // Above the keyboard, at the bottom of what can be seen, away from the phone's own menu over the selection.
      const seen = seenNow();
      // From the bottom, so a second line, as the link form's complaint, grows upwards and stays in view.
      return { left: 8, right: 8, bottom: Math.max(0, layoutHeight() - seen.bottom) + 8 };
    }
    const place = placeAt(editor, editor.state.selection.to);
    return { left: place.left, ...(place.top === undefined ? { bottom: place.bottom } : { top: place.top }) };
  };

  return (
    <>
      {toolbar ? (
        <div
          ref={toolbarRef}
          className="selection-toolbar"
          role="toolbar"
          aria-label="Selected text"
          style={toolbarStyle()}
          onFocus={() => setOnToolbar(true)}
          onBlur={(e) => {
            if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setOnToolbar(false);
          }}
          onKeyDown={(e) => {
            // Back to the page, with the selection as it was.
            if (e.key === "Escape") {
              setOnToolbar(false);
              editor.view.focus();
            }
          }}
        >
          <FormatTools editor={editor} onLinking={setLinking} />
          {ai && !linking ? (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => open(assistRange(editor.state))}
              disabled={!online}
              title={online ? "Ask AI (Ctrl+J or ⌘J)" : "AI needs a connection"}
              aria-keyshortcuts="Control+J Meta+J"
            >
              Ask AI
            </button>
          ) : null}
          {onComment === undefined || linking ? null : (
            // Pressing it mustn't take the selection from the page before the comment reads it.
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={onComment}>
              Comment
            </button>
          )}
        </div>
      ) : null}
      {note === null || asked !== null ? null : (
        <p className="ai-note" role="status">
          {note}{" "}
          <button type="button" className="link" onClick={() => setNote(null)}>
            OK
          </button>
        </p>
      )}
      {asked === null ? null : (
        <section
          className={narrow ? "ai-panel ai-sheet" : "ai-panel"}
          aria-label="Ask AI"
          style={narrow ? sheetStyle() : panelStyle(editor, whereNow(asked)?.to ?? asked.range.to)}
          onKeyDown={(e) => {
            // Escape closes it, stopping an answer still being written.
            if (e.key === "Escape" && !e.defaultPrevented) close();
          }}
        >
          {panel()}
        </section>
      )}
    </>
  );

  function panel() {
    if (asked === null) return null;
    const where = status?.where === null || status?.where === undefined ? null : <p className="hint ai-where">{status.where}</p>;
    const closeButton = (
      <button type="button" className="link" onClick={close}>
        Close
      </button>
    );
    if (!online) return <>{where}<p role="status">AI needs a connection. Try again once you're online.</p>{closeButton}</>;
    if (asked.range.text === "") return <><p role="status">Write or select some text first, then ask AI about it.</p>{closeButton}</>;
    if (asked.range.text.length > MAX_SELECTION) {
      return <><p role="status">Select at most {MAX_SELECTION.toLocaleString()} characters to ask AI about them. This selection has {asked.range.text.length.toLocaleString()}.</p>{closeButton}</>;
    }
    if (privatePage && status?.privateAsked === true && !status.privateAllowed) {
      return (
        <>
          {where}
          <p>This is one of your Private pages. Your workspace's admins chose where AI requests go, so they could read what's sent from here. If you allow it, you can take that back in Settings, under AI.</p>
          <div className="actions">
            <button
              type="button"
              className="primary"
              disabled={allowing}
              onClick={() => {
                setAllowing(true);
                setAllowProblem(null);
                allowPrivate().then(
                  () => setAllowing(false),
                  (e: unknown) => {
                    setAllowing(false);
                    setAllowProblem(messageOf(e));
                  },
                );
              }}
            >
              Allow AI on my Private pages
            </button>
            {closeButton}
          </div>
          {allowProblem === null ? null : (
            <p className="problem" role="alert">
              {allowProblem}
            </p>
          )}
        </>
      );
    }
    if (phase.kind === "choose") {
      return (
        <>
          {where}
          {asked.range.widened ? <p className="hint">The selection covers part of a table or toggle, so all of it is used.</p> : null}
          {choice !== null && (choice.action === "translate" || choice.action === "custom") ? (
            <form onSubmit={submitChoice} className="ai-ask">
              <label>
                {choice.action === "translate" ? "Language" : "What should AI do with the selection?"}
                {choice.action === "translate" ? (
                  <input autoFocus required maxLength={MAX_LANGUAGE} value={choice.language} placeholder="Spanish" onChange={(e) => setChoice({ ...choice, language: e.target.value })} />
                ) : (
                  <input autoFocus required maxLength={MAX_INSTRUCTION} value={choice.instruction} placeholder="Make it friendlier" onChange={(e) => setChoice({ ...choice, instruction: e.target.value })} />
                )}
              </label>
              <div className="actions">
                <button type="submit" className="primary">
                  Ask
                </button>
                <button type="button" className="link" onClick={() => setChoice(null)}>
                  Back
                </button>
              </div>
            </form>
          ) : (
            <ul className="ai-choices">
              {CHOICES.map((c, i) => (
                <li key={c.action}>
                  {/* The first choice has the keyboard when the panel opens, so it's reached without a mouse. */}
                  <button type="button" className="link" autoFocus={i === 0} onClick={() => choose(c.action)}>
                    {c.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {closeButton}
        </>
      );
    }
    const text = phase.text;
    const below = choice !== null && PLACEMENT[choice.action] === "below";
    return (
      <>
        {where}
        <output className="ai-answer" aria-live="polite" aria-busy={phase.kind === "streaming"}>
          {text === "" && phase.kind === "streaming" ? <span className="hint">Writing…</span> : text}
        </output>
        {phase.kind === "done" && phase.stop === "refusal" ? <p role="status">AI declined to answer this.</p> : null}
        {phase.kind === "done" && phase.stop === "limit" && text !== "" ? <p className="hint">The answer stopped before its end.</p> : null}
        {phase.kind === "failed" ? (
          <p className="problem" role="alert">
            {phase.message}
          </p>
        ) : null}
        <div className="actions">
          {phase.kind === "streaming" ? (
            <button type="button" onClick={stop}>
              Stop
            </button>
          ) : (
            <>
              {/* A failed answer is cut short where it failed, and a refusal isn't an answer: neither goes in. */}
              {text.trim() !== "" && phase.kind === "done" && phase.stop !== "refusal" ? (
                <button type="button" className="primary" onClick={() => accept(text)}>
                  {below ? "Add below" : "Accept"}
                </button>
              ) : null}
              <button type="button" className="link" onClick={() => choice !== null && run(choice)}>
                Try again
              </button>
              <button type="button" className="link" onClick={close}>
                Discard
              </button>
            </>
          )}
        </div>
      </>
    );
  }
}

/** On a phone, the sheet sits on what can be seen: above the keyboard, not under it. */
function sheetStyle(): CSSProperties {
  const seen = seenNow();
  return { bottom: Math.max(0, layoutHeight() - seen.bottom), maxHeight: Math.max(200, (seen.bottom - seen.top) * 0.7) };
}

function panelStyle(editor: Editor, pos: number): CSSProperties {
  const place = placeAt(editor, pos);
  return { left: place.left, maxHeight: Math.max(place.maxHeight, 200), ...(place.top === undefined ? { bottom: place.bottom } : { top: place.top }) };
}
