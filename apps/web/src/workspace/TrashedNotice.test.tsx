// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTICE_MS, TrashedNotice } from "./TrashedNotice.tsx";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const setup = (title = "Plan") => {
  const onUndo = vi.fn();
  const onClose = vi.fn();
  const view = () => <TrashedNotice title={title} onUndo={onUndo} onClose={onClose} />;
  const { rerender } = render(view());
  return { onUndo, onClose, again: () => rerender(view()) };
};
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe("positive", () => {
  it("says what went, undoes it, and goes by itself after a while", () => {
    const { onUndo, onClose } = setup();
    expect(screen.getByText(/^Moved “/).parentElement!.textContent).toContain("Moved “Plan” to the trash.");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledOnce();
    pass(NOTICE_MS);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("can be dismissed", () => {
    const { onClose, onUndo } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onUndo).not.toHaveBeenCalled();
  });
});

describe("negative", () => {
  it("doesn't go while the pointer or the keyboard is on it, and waits the whole time again after", () => {
    const { onClose } = setup();
    const notice = screen.getByText(/^Moved “/).parentElement!;
    pass(NOTICE_MS - 1);
    fireEvent.mouseEnter(notice);
    pass(NOTICE_MS * 3);
    fireEvent.mouseLeave(notice);
    fireEvent.focus(screen.getByRole("button", { name: "Undo" }));
    pass(NOTICE_MS * 3);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.blur(screen.getByRole("button", { name: "Undo" }));
    pass(NOTICE_MS - 1);
    expect(onClose).not.toHaveBeenCalled();
    pass(1);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("edge cases", () => {
  it("isn't kept longer by the workspace being drawn again", () => {
    const { onClose, again } = setup();
    pass(NOTICE_MS - 1);
    again();
    pass(1);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes nothing once it's gone", () => {
    const { onClose } = setup();
    cleanup();
    pass(NOTICE_MS * 2);
    expect(onClose).not.toHaveBeenCalled();
  });
});
