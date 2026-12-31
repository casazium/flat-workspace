// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLICK_MS, useStill } from "./still.ts";

/** What is drawn in a list stays where it is while the list is pressed. */
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup() {
  let draws = 0;
  function List({ rows, on }: { rows: readonly string[]; on: boolean }) {
    const area = useRef<HTMLElement>(null);
    const [shown, chat] = useStill([rows, on], area);
    draws++;
    return (
      <>
        <nav ref={area}>
          <output>{[...shown, chat ? "chat" : ""].join(" ").trim()}</output>
          <button type="button">New</button>
        </nav>
        <p>Elsewhere</p>
      </>
    );
  }
  const { rerender, unmount } = render(<List rows={["a"]} on={false} />);
  return { draws: () => draws, unmount, show: (rows: readonly string[], on = false) => rerender(<List rows={rows} on={on} />) };
}
const shown = () => screen.getByRole("status").textContent;
const send = (type: string, on: Element | Window = screen.getByRole("button"), more: PointerEventInit = {}) => act(() => void on.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true, ...more })));
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe("positive", () => {
  it("shows what arrives at once when nothing is pressed, and after the click when it is", () => {
    const { show } = setup();
    show(["a", "b"]);
    expect(shown()).toBe("a b");
    send("pointerdown");
    show(["a", "b", "c"], true);
    expect(shown()).toBe("a b");
    send("pointerup");
    expect(shown()).toBe("a b");
    fireEvent.click(screen.getByRole("button"));
    // Not in the middle of the click: what was pressed answers first.
    expect(shown()).toBe("a b");
    pass(0);
    expect(shown()).toBe("a b c chat");
  });

  it("answers what was clicked before anything moves", () => {
    const { show } = setup();
    let then: string | null = null;
    screen.getByRole("button").addEventListener("click", () => (then = shown()));
    send("pointerdown");
    show(["b"]);
    send("pointerup");
    fireEvent.click(screen.getByRole("button"));
    expect(then).toBe("a");
    pass(0);
    expect(shown()).toBe("b");
  });
});

describe("negative", () => {
  it("holds nothing for a press elsewhere, or with another button", () => {
    const { show } = setup();
    send("pointerdown", screen.getByText("Elsewhere"));
    show(["b"]);
    expect(shown()).toBe("b");
    send("pointerdown", undefined, { button: 2 });
    show(["c"]);
    expect(shown()).toBe("c");
  });

  it("draws nothing again for a press during which nothing arrived", () => {
    const { draws } = setup();
    const before = draws();
    send("pointerdown");
    send("pointerup");
    fireEvent.click(screen.getByRole("button"));
    pass(CLICK_MS);
    expect(draws()).toBe(before);
  });
});

describe("edge cases", () => {
  it("waits a moment for a touch's click, and no longer for one that never comes", () => {
    const { show } = setup();
    send("pointerdown");
    show(["b"]);
    send("pointerup");
    pass(CLICK_MS - 1);
    expect(shown()).toBe("a");
    pass(1);
    expect(shown()).toBe("b");
  });

  it.each(["pointercancel", "dragstart", "contextmenu", "blur"])("lets go on %s, which leaves no click to come", (lost) => {
    const { show } = setup();
    send("pointerdown");
    show(["b"]);
    send(lost, lost === "blur" ? window : undefined);
    expect(shown()).toBe("b");
  });

  it("takes no notice of a second finger, in the list or out of it", () => {
    const { show } = setup();
    send("pointerdown");
    show(["b"]);
    send("pointerdown", screen.getByText("Elsewhere"), { isPrimary: false });
    send("pointerup", screen.getByText("Elsewhere"), { isPrimary: false });
    pass(CLICK_MS);
    expect(shown()).toBe("a");
    send("pointerup");
    pass(CLICK_MS);
    send("pointerdown", undefined, { isPrimary: false });
    show(["c"]);
    expect(shown()).toBe("c");
  });

  it("holds nothing for the list's own scrollbar, whose release may never be told", () => {
    const { show } = setup();
    send("pointerdown", screen.getByRole("navigation"));
    show(["b"]);
    expect(shown()).toBe("b");
  });

  it("holds nothing for the scrollbar of something in the list, and holds for what is beside it", () => {
    const { show } = setup();
    const box = screen.getByRole("status");
    // 100 by 50, with a scrollbar of 15 down its side.
    for (const [name, value] of Object.entries({ clientWidth: 85, clientHeight: 50, scrollWidth: 85, scrollHeight: 400 })) Object.defineProperty(box, name, { value, configurable: true });
    box.getBoundingClientRect = () => new DOMRect(0, 0, 100, 50);
    send("pointerdown", box, { clientX: 90, clientY: 10 });
    show(["b"]);
    expect(shown()).toBe("b");
    send("pointerdown", box, { clientX: 84, clientY: 10 });
    show(["c"]);
    expect(shown()).toBe("b");
  });

  it("keeps still through a second press that starts before the first is over", () => {
    const { show } = setup();
    send("pointerdown");
    send("pointerup");
    show(["b"]);
    pass(CLICK_MS - 50);
    send("pointerdown");
    pass(CLICK_MS * 2);
    expect(shown()).toBe("a");
    send("pointerdown", screen.getByText("Elsewhere"));
    expect(shown()).toBe("b");
  });

  it("listens to nothing once gone", () => {
    const { show, unmount, draws } = setup();
    send("pointerdown");
    show(["b"]);
    send("pointerup");
    const before = draws();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    pass(CLICK_MS);
    window.dispatchEvent(new PointerEvent("pointerup"));
    expect(draws()).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds nothing for a press on a menu of the browser's own, or on a choice in it", () => {
    const { show } = setup();
    const select = document.createElement("select");
    const option = select.appendChild(document.createElement("option"));
    screen.getByRole("navigation").append(select);
    let rows = 0;
    for (const on of [select, option]) {
      send("pointerdown", on);
      show([String(++rows)]);
      expect(shown()).toBe(String(rows));
    }
    // And lets go of what an earlier press held.
    send("pointerdown");
    show(["later"]);
    expect(shown()).toBe(String(rows));
    send("pointerdown", select);
    expect(shown()).toBe("later");
  });
});
