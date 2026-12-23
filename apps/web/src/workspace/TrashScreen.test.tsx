// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TrashedPage } from "../rows/queries.ts";
import type { TrashLine } from "./trashLines.ts";
import { TrashScreen, type TrashScreenProps } from "./TrashScreen.tsx";

const line = (id: string, more: Partial<TrashedPage> = {}, rest: Partial<Omit<TrashLine, "page">> = {}): TrashLine => ({
  page: { id, parentId: null, title: id, icon: null, sortKey: "a0", trashedAt: "2026-12-20T12:00:00.000Z", private: false, inside: 0, ...more },
  where: null,
  ...rest,
});
function setup(lines: TrashScreenProps["lines"], over: Partial<TrashScreenProps> = {}) {
  const restore = vi.fn(async () => true);
  const openPage = vi.fn();
  const props = { lines, canRestore: () => true, restore, openPage, hrefOf: (id: string) => `/p/${id}`, ...over };
  const view = render(<TrashScreen {...props} />);
  return { restore, openPage, show: (next: TrashScreenProps["lines"]) => view.rerender(<TrashScreen {...props} lines={next} />) };
}
const button = (name: string) => screen.getByRole("button", { name: `Restore ${name}` });
const press = async (name: string) => {
  button(name).focus();
  await act(async () => void fireEvent.click(button(name)));
};
afterEach(cleanup);

describe("positive", () => {
  it("lists each page with where it was, what is inside, when it went and whether it's Private", () => {
    setup([line("Plan", { private: true, inside: 3 }, { where: "Home" }), line("Notes", { inside: 1 }), line("Tasks", { kind: "database", inside: 2 }), line("Leads", { kind: "database", inside: 1 })]);
    const [plan, notes, tasks, leads] = within(screen.getByRole("list", { name: "Pages in the trash" })).getAllByRole("listitem");
    const went = new Date("2026-12-20T12:00:00.000Z").toLocaleDateString(undefined, { dateStyle: "medium" });
    expect([...plan!.querySelectorAll(".facts span")].map((s) => s.textContent)).toEqual(["Private", "In Home", "With 3 pages inside", `Moved here ${went}`]);
    expect(notes!.textContent).toContain("With 1 page inside");
    expect([tasks!.textContent, leads!.textContent].map((t) => /With \d rows? inside/.exec(t!)?.[0])).toEqual(["With 2 rows inside", "With 1 row inside"]);
  });

  it("restores a page, says so, and opens it from there", async () => {
    const s = setup([line("Plan")]);
    await press("Plan");
    expect(s.restore).toHaveBeenCalledWith("Plan");
    s.show([]);
    expect(screen.getByRole("status").textContent).toBe("“Plan” is back. Open it");
    const link = screen.getByRole("link", { name: "Open it" });
    expect(link.getAttribute("href")).toBe("/p/Plan");
    fireEvent.click(link);
    expect(s.openPage).toHaveBeenCalledWith("Plan");
  });

  it("moves the keyboard to the next page's Restore", async () => {
    const s = setup([line("A"), line("B"), line("C")]);
    await press("A");
    s.show([line("B"), line("C")]);
    expect(document.activeElement).toBe(button("B"));
  });
});

describe("negative", () => {
  it("offers no Restore on a page the reader can't change", () => {
    setup([line("Plan")], { canRestore: () => false });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("View only")).toBeTruthy();
  });

  it("says nothing is back when restoring failed", async () => {
    setup([line("Plan")], { restore: async () => false });
    await press("Plan");
    expect(screen.getByRole("status").textContent).toBe("");
    expect(document.activeElement).toBe(button("Plan"));
  });

  it("asks once for two quick presses", async () => {
    let done: (ok: boolean) => void = () => {};
    const restore = vi.fn(() => new Promise<boolean>((r) => (done = r)));
    setup([line("Plan")], { restore });
    fireEvent.click(button("Plan"));
    fireEvent.click(button("Plan"));
    expect(restore).toHaveBeenCalledTimes(1);
    await act(async () => done(true));
    // And again later, if it went to the trash again.
    fireEvent.click(button("Plan"));
    expect(restore).toHaveBeenCalledTimes(2);
  });
});

describe("edge cases", () => {
  it("stops saying a page is back once it's in the trash again, as when the server refuses", async () => {
    const s = setup([line("Plan")]);
    await press("Plan");
    // Still listed while the device's rows are read again: that isn't a refusal.
    expect(screen.getByRole("status").textContent).toBe("“Plan” is back. Open it");
    s.show([]);
    s.show([line("Plan")]);
    expect(screen.getByRole("status").textContent).toBe("“Plan” is in the trash again. If it couldn't be restored, the page list says why.");
    expect(screen.queryByRole("link", { name: "Open it" })).toBeNull();
    await press("Plan");
    expect(screen.getByRole("status").textContent).toBe("“Plan” is back. Open it");
  });

  it("tells loading from empty", () => {
    const s = setup(null);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("The trash is empty.")).toBeNull();
    s.show([]);
    expect(screen.getByText("The trash is empty.")).toBeTruthy();
  });

  it("gives the keyboard to the heading after the last one, and skips a page that has no Restore", async () => {
    const s = setup([line("A"), line("B"), line("C")], { canRestore: (p) => p.id !== "B" });
    await press("A");
    s.show([line("B"), line("C")]);
    expect(document.activeElement).toBe(button("C"));
    await press("C");
    s.show([line("B")]);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Trash" }));
  });

  it("leaves the keyboard where the reader took it", async () => {
    const s = setup([line("A"), line("B"), line("C")]);
    await press("A");
    button("C").focus();
    s.show([line("B"), line("C")]);
    expect(document.activeElement).toBe(button("C"));
  });

  it("shows a page without a title or a date, and a database's icon", () => {
    setup([line("x", { title: " ", trashedAt: null, kind: "database" }), line("y", { trashedAt: "nonsense", icon: "🌱" })]);
    const [a, b] = screen.getAllByRole("listitem");
    expect(a!.textContent).toBe("UntitledRestore");
    expect(a!.querySelector("[data-icon-name]")!.getAttribute("data-icon-name")).toBe("table");
    expect(b!.textContent).toBe("🌱yRestore");
  });

  it("leaves a new tab to the browser", async () => {
    const s = setup([line("Plan")]);
    await press("Plan");
    const link = screen.getByRole("link", { name: "Open it" });
    link.addEventListener("click", (e) => e.preventDefault());
    fireEvent.click(link, { metaKey: true });
    expect(s.openPage).not.toHaveBeenCalled();
  });
});
