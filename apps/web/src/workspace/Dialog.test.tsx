// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog, useDialogHold } from "./Dialog.tsx";

/** The dialog over the page (decision 0124): where the keyboard goes, and what closes it. */
afterEach(cleanup);

function World({ onClose = () => {}, busy = false, children }: { onClose?: () => void; busy?: boolean; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      {open ? (
        <Dialog
          className="test-dialog"
          labelledBy="h"
          busy={busy}
          onClose={() => {
            onClose();
            setOpen(false);
          }}
        >
          <h2 id="h">Things</h2>
          {children ?? (
            <>
              <input aria-label="First" />
              <button disabled>Off</button>
              <button>Last</button>
            </>
          )}
        </Dialog>
      ) : null}
      <button>Behind</button>
    </>
  );
}
const open = (props: Parameters<typeof World>[0] = {}) => {
  render(<World {...props} />);
  const opener = screen.getByRole("button", { name: "Open" });
  opener.focus();
  fireEvent.click(opener);
  return { opener, dialog: screen.getByRole("dialog", { name: "Things" }) };
};
const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab", shiftKey });

describe("positive", () => {
  it("takes the keyboard as it opens, says it's modal, and gives the keyboard back as it closes", () => {
    const { opener, dialog } = open();
    expect(document.activeElement).toBe(dialog);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps the keyboard: Tab goes round its controls both ways, past those that are off", () => {
    open();
    const last = screen.getByRole("button", { name: "Last" });
    tab(true);
    expect(document.activeElement).toBe(last);
    tab();
    expect(document.activeElement).toBe(screen.getByLabelText("First"));
    tab(true);
    expect(document.activeElement).toBe(last);
  });

  it("closes on a press beside it", () => {
    const { dialog } = open();
    fireEvent.mouseDown(dialog.parentElement!);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("negative", () => {
  it("stays on a press inside it, and on keys that aren't its own", () => {
    const onClose = vi.fn();
    const { dialog } = open({ onClose });
    fireEvent.mouseDown(dialog);
    fireEvent.mouseDown(screen.getByLabelText("First"));
    fireEvent.keyDown(dialog, { key: "Enter" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("doesn't close by Escape or a press beside it while busy", () => {
    const { dialog } = open({ busy: true });
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.mouseDown(dialog.parentElement!);
    expect(screen.getByRole("dialog")).toBe(dialog);
  });

  it("leaves an Escape already used, or one of an input method, alone", () => {
    const { dialog } = open();
    const used = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    used.preventDefault();
    act(() => void dialog.dispatchEvent(used));
    expect(screen.getByRole("dialog")).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
    fireEvent.keyDown(dialog, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog")).toBe(dialog);
  });
});

describe("edge cases", () => {
  it("stays on a press beside it while something in it would be lost, but still closes by Escape", () => {
    function Once() {
      const [on, setOn] = useState(true);
      useDialogHold(on);
      return <button onClick={() => setOn((o) => !o)}>Copy</button>;
    }
    const { dialog } = open({ children: <Once /> });
    const beside = () => fireEvent.mouseDown(dialog.parentElement!);
    beside();
    expect(screen.getByRole("dialog")).toBe(dialog);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    beside();
    expect(screen.getByRole("dialog")).toBe(dialog);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    beside();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("still closes, and takes Tab back in, when the button pressed went and left the keyboard on nothing", () => {
    const { dialog } = open();
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    tab();
    expect(document.activeElement).toBe(screen.getByLabelText("First"));
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(dialog.isConnected).toBe(false);
  });

  it("keeps the keyboard itself with nothing in it to take it", () => {
    const { dialog } = open({ children: <p>Nothing here.</p> });
    tab();
    expect(document.activeElement).toBe(dialog);
    tab(true);
    expect(document.activeElement).toBe(dialog);
  });

  it("listens no more once closed, and doesn't take the keyboard from what has it by then", () => {
    const onClose = vi.fn();
    const { rerender } = render(<Dialog className="x" labelledBy="h" onClose={onClose}><h2 id="h">Things</h2></Dialog>);
    const other = document.body.appendChild(document.createElement("input"));
    other.focus();
    rerender(<p />);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it("gives the keyboard back to its opener even when the page behind lost it before the dialog took it", () => {
    // As Safari does once the page behind is inert: after the dialog is drawn, before its effects run.
    function Behind() {
      const [on, setOn] = useState(false);
      useLayoutEffect(() => {
        if (on) (document.activeElement as HTMLElement).blur();
      }, [on]);
      return (
        <>
          <button onClick={() => setOn(true)}>Move</button>
          {on ? <Dialog className="x" labelledBy="h" onClose={() => setOn(false)}><h2 id="h">Things</h2></Dialog> : null}
        </>
      );
    }
    render(<Behind />);
    const opener = screen.getByRole("button", { name: "Move" });
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});
