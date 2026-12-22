// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Menu } from "./Menu.tsx";
import { Popover, type Closing } from "./Popover.tsx";

/** The small dialog beside what opened it (decision 0130). */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const box = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;
function setup({ anchored = true, onBlur = () => {} } = {}) {
  const closed: Closing[] = [];
  render(
    <>
      <button id="opener">
        <span>Opener</span>
      </button>
      <input aria-label="Elsewhere" />
      <Popover className="p" label="Things" anchor={() => (anchored ? document.getElementById("opener") : null)} onClose={(how) => void closed.push(how)}>
        <input aria-label="First" onBlur={onBlur} />
        <Menu label="More" items={[{ label: "One", onSelect: () => {} }]}>
          …
        </Menu>
        <button>Last</button>
      </Popover>
    </>,
  );
  return { closed, dialog: screen.getByRole("dialog", { name: "Things" }) };
}
const focused = () => document.activeElement;
const key = (k: string, more = {}) => fireEvent.keyDown(document.activeElement!, { key: k, ...more });

describe("positive", () => {
  it("closes on Escape and on a press outside, saying which", () => {
    const { closed } = setup();
    screen.getByLabelText("First").focus();
    key("Escape");
    fireEvent.pointerDown(screen.getByLabelText("Elsewhere"));
    expect(closed).toEqual(["escape", "outside"]);
  });

  it("keeps the keyboard inside with Tab, both ways", () => {
    setup();
    const [first, last] = [screen.getByLabelText("First"), screen.getByRole("button", { name: "Last" })];
    last.focus();
    key("Tab");
    expect(focused()).toBe(first);
    key("Tab", { shiftKey: true });
    expect(focused()).toBe(last);
  });

  it("sits under what opened it, and follows it as the page scrolls", () => {
    let at = box(100, 50, 80, 30);
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => at);
    const { dialog } = setup();
    const before = { left: dialog.style.left, top: parseFloat(dialog.style.top) };
    expect(before.left).toBe("100px");
    expect(before.top).toBeGreaterThanOrEqual(80);
    at = box(100, 90, 80, 30);
    fireEvent.scroll(window);
    expect(parseFloat(dialog.style.top)).toBe(before.top + 40);
    at = box(140, 90, 80, 30);
    fireEvent(window, new Event("resize"));
    expect(dialog.style.left).toBe("140px");
  });
});

describe("negative", () => {
  it("stays open for a press inside, on what opened it, or in a menu opened from it", () => {
    const { closed } = setup();
    fireEvent.pointerDown(screen.getByLabelText("First"));
    fireEvent.pointerDown(screen.getByText("Opener"));
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.pointerDown(screen.getByRole("menuitem", { name: "One" }));
    // The menu's own Escape closes the menu alone.
    key("Escape");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(closed).toEqual([]);
  });

  it("leaves Tab alone elsewhere on the page and between its own things, and other keys everywhere", () => {
    const { closed } = setup();
    screen.getByLabelText("Elsewhere").focus();
    expect(key("Tab")).toBe(true);
    screen.getByLabelText("First").focus();
    expect(key("Tab")).toBe(true);
    expect(key("a")).toBe(true);
    // Escape that ends a word being composed is the keyboard's.
    key("Escape", { isComposing: true });
    expect(closed).toEqual([]);
  });
});

describe("edge cases", () => {
  it("lets a field that saves as it's left do so before it closes", () => {
    const order: string[] = [];
    const { closed } = setup({ onBlur: () => void order.push(`left, closed ${closed.length}`) });
    screen.getByLabelText("First").focus();
    fireEvent.pointerDown(document.body);
    expect(order).toEqual(["left, closed 0"]);
    expect(closed).toEqual(["outside"]);
  });

  it("takes Tab and Escape when the keyboard was on something that has gone", () => {
    const { closed } = setup();
    (document.activeElement as HTMLElement).blur();
    expect(focused()).toBe(document.body);
    key("Tab");
    expect(focused()).toBe(screen.getByLabelText("First"));
    (document.activeElement as HTMLElement).blur();
    key("Tab", { shiftKey: true });
    expect(focused()).toBe(screen.getByRole("button", { name: "Last" }));
    (document.activeElement as HTMLElement).blur();
    key("Escape");
    expect(closed).toEqual(["escape"]);
  });

  it("stays where it was when what it's beside isn't drawn, and fills a phone's screen", () => {
    const { dialog } = setup({ anchored: false });
    expect(dialog.style.left).toBe("");
    expect(screen.queryByText("Things")).toBeNull();
    fireEvent.pointerDown(document.body);
    cleanup();
    vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);
    expect(setup().dialog.getAttribute("style") ?? "").toBe("");
    // Over everything, it says what it is about.
    expect(screen.getByText("Things")).toBeTruthy();
  });

  it("listens to nothing once it's gone", () => {
    const { closed } = setup();
    cleanup();
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closed).toEqual([]);
  });
});
