// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Menu, placeMenu, withoutArrivals, type MenuItem } from "./Menu.tsx";

/** The shared menu (decision 0128). */
afterEach(cleanup);

const button = () => screen.getByRole("button", { name: "Page actions" });
const items = () => screen.queryAllByRole("menuitem");
const focused = () => document.activeElement?.textContent;
const key = (k: string, more = {}) => fireEvent.keyDown(document.activeElement!, { key: k, ...more });
function setup(change: Partial<Record<"History" | "Move" | "Trash", Partial<MenuItem>>> = {}, outer: () => void = () => {}) {
  const chosen: string[] = [];
  const list: MenuItem[] = (["History", "Move", "Trash"] as const).map((label) => ({ label, onSelect: () => void chosen.push(label), ...change[label] }));
  const view = (now: readonly MenuItem[]) => (
    <div onKeyDown={(e) => e.key === "Escape" && !e.defaultPrevented && outer()}>
      <Menu items={now} label="Page actions">
        …
      </Menu>
      <input aria-label="Elsewhere" />
    </div>
  );
  const { rerender, unmount } = render(view(list));
  return { chosen, list, unmount, show: (now: readonly MenuItem[]) => rerender(view(now)) };
}

describe("positive", () => {
  it("opens from its button, says so, and runs what is chosen after closing", () => {
    const { chosen } = setup();
    expect(button().getAttribute("aria-haspopup")).toBe("menu");
    expect(button().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button());
    expect(button().getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu", { name: "Page actions" });
    expect(button().getAttribute("aria-controls")).toBe(menu.id);
    expect(items().map((i) => i.textContent)).toEqual(["History", "Move", "Trash"]);
    fireEvent.click(items()[1]!);
    expect(chosen).toEqual(["Move"]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("has given the keyboard back to its button by the time the choice runs, for a dialog to return to", () => {
    let had: Element | null = null;
    setup({ Move: { onSelect: () => void (had = document.activeElement) } });
    fireEvent.click(button());
    fireEvent.click(items()[1]!);
    expect(had).toBe(button());
  });

  it("shows an option's colour beside its name", () => {
    const { list, show } = setup();
    show([{ ...list[0]!, tint: "rose" }, list[1]!]);
    fireEvent.click(button());
    expect(items().map((i) => i.querySelector(".dot")?.getAttribute("data-tint"))).toEqual(["rose", undefined]);
    expect(items()[0]!.textContent).toBe("History");
  });

  it("names a group of items, which the arrows go straight through", () => {
    const { list, show } = setup();
    show([list[0]!, { ...list[1]!, group: "Workspaces" }, { ...list[2]!, group: "Workspaces" }, { label: "Sign out", onSelect: () => {} }]);
    button().focus();
    key("ArrowDown");
    const group = screen.getByRole("group", { name: "Workspaces" });
    expect([...group.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(["Move", "Trash"]);
    const order = [focused()];
    for (let i = 0; i < 4; i++) {
      key("ArrowDown");
      order.push(focused());
    }
    expect(order).toEqual(["History", "Move", "Trash", "Sign out", "History"]);
  });

  it("is worked from the keyboard: round with the arrows, to the ends, and to a letter", () => {
    const { chosen } = setup();
    button().focus();
    key("ArrowDown");
    expect(focused()).toBe("History");
    key("ArrowDown");
    expect(focused()).toBe("Move");
    key("End");
    expect(focused()).toBe("Trash");
    key("ArrowDown");
    expect(focused()).toBe("History");
    key("ArrowUp");
    expect(focused()).toBe("Trash");
    key("Home");
    expect(focused()).toBe("History");
    key("m");
    expect(focused()).toBe("Move");
    key(" ");
    expect(chosen).toEqual(["Move"]);
  });

  it("marks the one in use among choices", () => {
    setup({ History: { checked: true }, Move: { checked: false } });
    fireEvent.click(button());
    expect(screen.getAllByRole("menuitemradio").map((i) => [i.textContent, i.getAttribute("aria-checked")])).toEqual([["History", "true"], ["Move", "false"]]);
    expect(items().map((i) => i.textContent)).toEqual(["Trash"]);
    expect(document.querySelectorAll('[data-icon-name="check"]')).toHaveLength(1);
  });

  it("follows a link in the app, leaving its address on it", () => {
    const { chosen } = setup({ Move: { href: "/settings" } });
    fireEvent.click(button());
    expect(items()[1]!.getAttribute("href")).toBe("/settings");
    // False: the browser's own way of following it was prevented.
    expect(fireEvent.click(items()[1]!)).toBe(false);
    expect(chosen).toEqual(["Move"]);
  });
});

describe("negative", () => {
  it("closes on Escape with nothing chosen, and keeps that Escape from what is under it", () => {
    const outer = vi.fn();
    const { chosen } = setup({}, outer);
    fireEvent.click(button());
    key("Escape");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button());
    expect(outer).not.toHaveBeenCalled();
    // The next one is theirs.
    key("Escape");
    expect(outer).toHaveBeenCalledOnce();
    expect(chosen).toEqual([]);
  });

  it("closes on a press elsewhere, which keeps the keyboard, and not on one inside", () => {
    const { chosen } = setup();
    fireEvent.click(button());
    fireEvent.pointerDown(items()[0]!);
    expect(items()).toHaveLength(3);
    fireEvent.pointerDown(screen.getByLabelText("Elsewhere"));
    screen.getByLabelText("Elsewhere").focus();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("Elsewhere"));
    expect(chosen).toEqual([]);
  });

  it("closes on Tab from its button, so the next stop is what follows it", () => {
    setup();
    fireEvent.click(button());
    // True: the browser still moves on.
    expect(key("Tab")).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("leaves a link opened in a new tab to the browser", () => {
    const { chosen } = setup({ Move: { href: "/settings" } });
    for (const held of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
      fireEvent.click(button());
      // True: not prevented, so the browser follows it its own way.
      expect(fireEvent.click(items()[1]!, { [held]: true })).toBe(true);
      expect(screen.queryByRole("menu")).toBeNull();
    }
    expect(chosen).toEqual([]);
  });

  it("moves nowhere for a letter no item starts with, or one held with a modifier", () => {
    setup();
    fireEvent.click(button());
    key("z");
    expect(focused()).toBe("History");
    key("m", { altKey: true });
    expect(focused()).toBe("History");
  });

  it("does nothing with the second click of a double-click, whatever is under the closed menu, and takes the next one", () => {
    const { chosen } = setup();
    const under = vi.fn();
    screen.getByLabelText("Elsewhere").addEventListener("click", under);
    fireEvent.click(button(), { detail: 1 });
    fireEvent.click(items()[1]!, { detail: 1 });
    // Prevented, the press doesn't move the keyboard either.
    expect(fireEvent.mouseDown(screen.getByLabelText("Elsewhere"), { detail: 2 })).toBe(false);
    fireEvent.click(screen.getByLabelText("Elsewhere"), { detail: 2 });
    expect(chosen).toEqual(["Move"]);
    expect(under).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("Elsewhere"), { detail: 1 });
    expect(under).toHaveBeenCalledTimes(1);
  });

  it("stays open for a double-click on its button, and closes for a click after it", () => {
    setup();
    expect(fireEvent.mouseDown(button(), { detail: 1 })).toBe(true);
    fireEvent.click(button(), { detail: 1 });
    // Prevented, the press leaves the keyboard in the menu.
    expect(fireEvent.mouseDown(button(), { detail: 2 })).toBe(false);
    fireEvent.click(button(), { detail: 2 });
    expect(items().length).toBeGreaterThan(0);
    fireEvent.click(button(), { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("swallows no click that isn't a double-click's, and none long after", () => {
    vi.useFakeTimers();
    try {
      setup();
      const under = vi.fn();
      screen.getByLabelText("Elsewhere").addEventListener("click", under);
      const choose = () => {
        fireEvent.click(button(), { detail: 1 });
        fireEvent.click(items()[1]!, { detail: 1 });
      };
      choose();
      fireEvent.click(screen.getByLabelText("Elsewhere"), { detail: 1 });
      expect(under).toHaveBeenCalledTimes(1);
      choose();
      vi.advanceTimersByTime(5000);
      fireEvent.click(screen.getByLabelText("Elsewhere"), { detail: 2 });
      expect(under).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes for a shortcut, its button with the keyboard, and lets the shortcut through", () => {
    for (const held of [{ ctrlKey: true }, { metaKey: true }]) {
      setup();
      const heard = vi.fn();
      window.addEventListener("keydown", heard);
      fireEvent.click(button());
      expect(key("k", held)).toBe(true);
      window.removeEventListener("keydown", heard);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(button());
      expect(heard).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("shows an item that arrives while it's open, until a pointer is on it", () => {
    const { list, show } = setup();
    show(list.slice(1));
    fireEvent.click(button());
    show(list);
    expect(items().map((i) => i.textContent)).toEqual(["History", "Move", "Trash"]);
  });

  it("shows what a pointer on it held back once that has gone, though not for a finger, whose click is still to come", () => {
    const { list, show } = setup();
    show(list.slice(1));
    fireEvent.click(button());
    const menu = screen.getByRole("menu");
    fireEvent.pointerEnter(menu);
    show(list);
    fireEvent.pointerLeave(menu, { pointerType: "touch" });
    expect(items()).toHaveLength(2);
    fireEvent.pointerLeave(menu, { pointerType: "mouse" });
    expect(items().map((i) => i.textContent)).toEqual(["History", "Move", "Trash"]);
  });

  it("moves nothing under a pointer for an item that arrives: that one is there next time", () => {
    const { chosen, list, show } = setup();
    show(list.slice(1));
    fireEvent.click(button());
    fireEvent.pointerEnter(screen.getByRole("menu"));
    const second = items()[1]!;
    show(list);
    expect(items().map((i) => i.textContent)).toEqual(["Move", "Trash"]);
    fireEvent.click(second);
    expect(chosen).toEqual(["Trash"]);
    fireEvent.click(button());
    expect(items().map((i) => i.textContent)).toEqual(["History", "Move", "Trash"]);
  });

  it("tells an item that arrives from one renamed, whatever is called the same", () => {
    const of = (...labels: string[]) => labels.map((label) => ({ label, onSelect: () => {} }));
    const after = (had: string[], now: string[]) => withoutArrivals(of(...now), had).map((i) => i.label);
    const pages = ["Untitled", "Untitled", "Plan"];
    expect(after(pages, pages)).toEqual(pages);
    expect(after(pages, ["Untitled", "Untitled", "Plan 2"])).toEqual(["Untitled", "Untitled", "Plan 2"]);
    expect(after(pages, ["New", ...pages])).toEqual(pages);
    expect(after(pages, ["Untitled", ...pages])).toEqual(pages);
    expect(after(pages, ["Plan"])).toEqual(["Plan"]);
    expect(after(pages, [])).toEqual([]);
    expect(after(["A", "B"], ["B", "A"])).toEqual(["B", "A"]);
  });

  it("with a pointer on it, follows an item that is renamed, and drops one that goes until the next time", () => {
    const { list, show } = setup();
    fireEvent.click(button());
    fireEvent.pointerEnter(screen.getByRole("menu"));
    show([{ ...list[0]!, label: "Close history" }, ...list.slice(1)]);
    expect(items().map((i) => i.textContent)).toEqual(["Close history", "Move", "Trash"]);
    show(list.slice(1));
    show(list);
    expect(items().map((i) => i.textContent)).toEqual(["Move", "Trash"]);
  });

  it("shows what comes when it was opened with nothing to show", () => {
    const { list, show } = setup();
    show([]);
    fireEvent.click(button());
    expect(screen.queryByRole("menu")).toBeNull();
    show(list);
    expect(items()).toHaveLength(3);
  });

  it("goes, choosing nothing, when its button is put out of reach", () => {
    const view = (inert: boolean) => (
      <div inert={inert}>
        <Menu items={[{ label: "One", onSelect: () => {} }]}>Menu</Menu>
      </div>
    );
    const { rerender } = render(view(false));
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(screen.queryByRole("menu")).not.toBeNull();
    rerender(view(true));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closed by a press outside, gives its button the keyboard unless something else took it", async () => {
    setup();
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    fireEvent.click(button());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    await frame();
    expect(document.activeElement).toBe(button());
    fireEvent.click(button());
    fireEvent.pointerDown(screen.getByLabelText("Elsewhere"));
    screen.getByLabelText("Elsewhere").focus();
    await frame();
    expect(document.activeElement).toBe(screen.getByLabelText("Elsewhere"));
  });
});

describe("edge cases", () => {
  it("opened with a pointer, chooses nothing yet; the first arrow goes to the first or the last", () => {
    setup();
    fireEvent.click(button(), { detail: 1 });
    expect(document.activeElement).toBe(screen.getByRole("menu"));
    key("ArrowUp");
    expect(focused()).toBe("Trash");
    key("Escape");
    fireEvent.click(button(), { detail: 1 });
    key("ArrowDown");
    expect(focused()).toBe("History");
  });

  it("opens at its last item with Up, and closes when its button is pressed again", () => {
    setup();
    button().focus();
    key("ArrowUp");
    expect(focused()).toBe("Trash");
    fireEvent.pointerDown(button());
    fireEvent.click(button());
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps the keyboard when the item that had it goes, and closes when none are left", () => {
    const { list, show } = setup();
    button().focus();
    key("ArrowUp");
    show(list.slice(0, 1));
    expect(items()).toHaveLength(1);
    expect(screen.getByRole("menu").contains(document.activeElement)).toBe(true);
    show([]);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(button());
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows items with one name apart, such as two workspaces called the same", () => {
    const { chosen, list, show } = setup();
    show([{ ...list[0]!, onSelect: () => void chosen.push("one") }, { ...list[0]!, onSelect: () => void chosen.push("two") }]);
    fireEvent.click(button());
    fireEvent.click(items()[1]!);
    expect(chosen).toEqual(["two"]);
  });

  it("lets a press in one menu close another", () => {
    render(
      <>
        <Menu items={[{ label: "One", onSelect: () => {} }]}>First</Menu>
        <Menu items={[{ label: "Two", onSelect: () => {} }]}>Second</Menu>
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "First" }));
    expect(screen.getByRole("menu", { name: "First" })).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Second" }));
    fireEvent.click(screen.getByRole("button", { name: "Second" }));
    expect(items().map((i) => i.textContent)).toEqual(["Two"]);
  });

  it("listens to nothing once closed or gone", () => {
    const listening = new Map<string, number>();
    const count = (target: EventTarget, by: number) => (type: string) => void listening.set(type, (listening.get(type) ?? 0) + by);
    const spies = [window, document].flatMap((t) => [
      vi.spyOn(t, "addEventListener").mockImplementation(((type: string) => count(t, 1)(type)) as never),
      vi.spyOn(t, "removeEventListener").mockImplementation(((type: string) => count(t, -1)(type)) as never),
    ]);
    function Host() {
      const [on, setOn] = useState(true);
      return (
        <>
          <button onClick={() => setOn(false)}>Remove</button>
          {on ? <Menu items={[{ label: "One", onSelect: () => {} }]}>Menu</Menu> : null}
        </>
      );
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(["resize", "scroll", "pointerdown"].map((t) => listening.get(t))).toEqual([1, 1, 1]);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(["resize", "scroll", "pointerdown"].map((t) => listening.get(t))).toEqual([0, 0, 0]);
    spies.forEach((s) => s.mockRestore());
  });

  it("is placed inside the window: under its button, over it near the bottom, and never past an edge", () => {
    const view = { width: 400, height: 600 };
    const at = (left: number, top: number) => ({ left, right: left + 40, top, bottom: top + 32 });
    expect(placeMenu(at(20, 20), { width: 200, height: 100 }, view, "start")).toEqual({ left: 20, top: 56, maxHeight: 536 });
    expect(placeMenu(at(340, 20), { width: 200, height: 100 }, view, "end").left).toBe(180);
    expect(placeMenu(at(340, 20), { width: 200, height: 100 }, view, "start").left).toBe(192);
    expect(placeMenu(at(0, 20), { width: 200, height: 100 }, view, "end").left).toBe(8);
    expect(placeMenu(at(20, 540), { width: 200, height: 100 }, view, "start")).toEqual({ left: 20, top: 436, maxHeight: 528 });
    // Too tall for either side, it takes the larger one and scrolls.
    expect(placeMenu(at(20, 400), { width: 200, height: 900 }, view, "start")).toEqual({ left: 20, top: 8, maxHeight: 388 });
    expect(placeMenu(at(20, 100), { width: 200, height: 900 }, view, "start")).toEqual({ left: 20, top: 136, maxHeight: 456 });
    expect(placeMenu(at(0, 0), { width: 200, height: 100 }, { width: 100, height: 20 }, "start")).toMatchObject({ left: 8, maxHeight: 0 });
  });
});
