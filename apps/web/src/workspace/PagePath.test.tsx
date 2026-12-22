// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Page } from "./api.ts";
import { PagePath, type PathStep } from "./PagePath.tsx";
import { pagesAbove } from "./tree.ts";

/** Where a page is, over its title (decision 0128). */
afterEach(cleanup);

const page = (id: string, parentId: string | null): Page => ({ id, parentId, title: id.toUpperCase() }) as Page;
const step = (id: string, title = id.toUpperCase()): PathStep => ({ id, title });
const path = () => within(screen.getByRole("navigation", { name: "Where this page is" }));
const links = () => path().queryAllByRole("link").map((a) => a.textContent);
function setup(steps: PathStep[], section = "Pages") {
  const opened: string[] = [];
  render(<PagePath section={section} steps={steps} hrefOf={(id) => `/p/${id}`} onOpen={(id) => opened.push(id)} />);
  return opened;
}

describe("positive", () => {
  it("names the part of the sidebar, then the pages it's in, each a link that opens it", () => {
    const opened = setup([step("a"), step("b")], "Private");
    expect(path().getByText("Private")).toBeTruthy();
    expect(links()).toEqual(["A", "B"]);
    expect(path().getByRole("link", { name: "B" }).getAttribute("href")).toBe("/p/b");
    fireEvent.click(path().getByRole("link", { name: "B" }));
    expect(opened).toEqual(["b"]);
  });

  it("puts the middle of a long path in a menu, in order, whose items open them", () => {
    const opened = setup(["a", "b", "c", "d", "e"].map((id) => step(id)));
    expect(links()).toEqual(["A", "E"]);
    fireEvent.click(path().getByRole("button", { name: "The pages between" }));
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => [i.textContent, i.getAttribute("href")])).toEqual([
      ["B", "/p/b"],
      ["C", "/p/c"],
      ["D", "/p/d"],
    ]);
    fireEvent.click(items[1]!);
    expect(opened).toEqual(["c"]);
  });

  it("finds the pages a page is in, outermost first", () => {
    const pages = [page("a", null), page("b", "a"), page("c", "b"), page("z", null)];
    expect(pagesAbove(pages, "c").map((p) => p.id)).toEqual(["a", "b", "c"]);
  });
});

describe("negative", () => {
  it("has no link and no menu for a page at the top", () => {
    setup([]);
    expect(links()).toEqual([]);
    expect(path().queryByRole("button")).toBeNull();
    expect(pagesAbove([page("a", null)], null)).toEqual([]);
  });

  it("stops at a parent that isn't on this device", () => {
    expect(pagesAbove([page("b", "gone"), page("c", "b")], "c").map((p) => p.id)).toEqual(["b", "c"]);
    expect(pagesAbove([page("b", "gone")], "gone")).toEqual([]);
  });

  it("leaves a click for a new tab to the browser", () => {
    const opened = setup([step("a")]);
    for (const held of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) expect(fireEvent.click(path().getByRole("link"), { [held]: true })).toBe(true);
    expect(opened).toEqual([]);
  });
});

describe("edge cases", () => {
  it("shows three whole, and shortens from the fourth", () => {
    setup(["a", "b", "c"].map((id) => step(id)));
    expect(links()).toEqual(["A", "B", "C"]);
    cleanup();
    setup(["a", "b", "c", "d"].map((id) => step(id)));
    expect(links()).toEqual(["A", "D"]);
  });

  it("calls a page without a name Untitled, and keeps two of one name apart", () => {
    const opened = setup([step("a", "  "), step("b", "")]);
    expect(links()).toEqual(["Untitled", "Untitled"]);
    fireEvent.click(path().getAllByRole("link")[1]!);
    expect(opened).toEqual(["b"]);
  });

  it("goes once round a loop in bad data, and 20 levels up", () => {
    expect(pagesAbove([page("a", "b"), page("b", "a")], "a").map((p) => p.id)).toEqual(["b", "a"]);
    expect(pagesAbove([page("a", "a")], "a").map((p) => p.id)).toEqual(["a"]);
    const deep = Array.from({ length: 20 }, (_, i) => page(`p${i}`, i === 0 ? null : `p${i - 1}`));
    expect(pagesAbove(deep, "p19")).toHaveLength(20);
  });
});
