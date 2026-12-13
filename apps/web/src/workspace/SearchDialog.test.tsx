// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type SearchAnswer, type SearchResult } from "./api.ts";
import { MAX_TITLES, SearchDialog, WAIT_MS, type SearchDialogProps, type Titled } from "./SearchDialog.tsx";

/** The search dialog (M1b PR 2): titles from the device at once, the server's answer under them, and what it says when. */
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const TITLES: Titled[] = [
  { id: "p_plan", title: "Quarterly plan", icon: null },
  { id: "p_notes", title: "Planning notes", icon: null },
  { id: "p_other", title: "Recipes", icon: null },
  { id: "r_1", title: "Acme", icon: null, kind: "row", where: "Vendors" },
  { id: "p_blank", title: "  ", icon: null },
];
const result = (pageId: string, extra: Partial<SearchResult> = {}): SearchResult => ({ pageId, title: `Server ${pageId}`, kind: "page", blockId: `b-${pageId}`, snippet: [{ text: "the " }, { text: "plan", mark: true }], ...extra });

type Pending = { query: string; signal: AbortSignal; resolve: (a: SearchAnswer) => void; reject: (e: unknown) => void };
function setup(props: Partial<SearchDialogProps> = {}) {
  const pending: Pending[] = [];
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const search = vi.fn((query: string, signal: AbortSignal) => new Promise<SearchAnswer>((resolve, reject) => pending.push({ query, signal, resolve, reject })));
  const view = (searchWith: SearchDialogProps["search"]) => (
    <SearchDialog titles={TITLES} recent={[]} offline={false} search={searchWith} nameOf={(kind, id) => (kind === "user" && id === "u_ada" ? "Ada" : null)} onOpen={onOpen} onClose={onClose} {...props} />
  );
  const rendered = render(view(search));
  const rerender = (searchWith: SearchDialogProps["search"]) => rendered.rerender(view(searchWith));
  const box = screen.getByRole("combobox", { name: "Search pages" });
  const type = (text: string) => fireEvent.change(box, { target: { value: text } });
  const wait = async (ms = WAIT_MS) => act(async () => void vi.advanceTimersByTime(ms));
  const answer = async (a: SearchAnswer, at = pending.length - 1) => act(async () => pending[at]!.resolve(a));
  const fail = async (e: unknown, at = pending.length - 1) => act(async () => pending[at]!.reject(e));
  return { box, type, wait, answer, fail, pending, search, onOpen, onClose, rerender };
}
const options = () => screen.queryAllByRole("option").map((o) => o.textContent);
const group = (name: string) => within(screen.getByRole("group", { name }));
const status = () => screen.getByRole("status").textContent;

describe("positive", () => {
  it("lists matching titles at once, marked, before the server answers", async () => {
    const s = setup();
    s.type("plan");
    expect(group("Titles").getAllByRole("option").map((o) => o.textContent)).toEqual(["Planning notes", "Quarterly plan"]);
    expect(screen.getAllByRole("option")[0]!.querySelector("mark")?.textContent).toBe("Planning");
    expect(s.search).not.toHaveBeenCalled();
    await s.wait();
    expect(s.search).toHaveBeenCalledWith("plan", expect.any(AbortSignal));
  });

  it("puts the server's pages under the titles, never moving them, and leaves out pages already listed", async () => {
    const s = setup();
    s.type("plan");
    await s.wait();
    const before = options();
    await s.answer({ results: [result("p_plan"), result("p_deep", { snippet: [{ text: "about the " }, { text: "plan", mark: true }, { text: " with " }, { mention: { kind: "user", id: "u_ada" } }] })], preparing: false });
    expect(options().slice(0, before.length)).toEqual(before);
    const pages = group("In pages").getAllByRole("option");
    expect(pages).toHaveLength(1);
    expect(pages[0]!.textContent).toBe("Server p_deepabout the plan with @Ada");
    expect(pages[0]!.querySelector("mark")?.textContent).toBe("plan");
    expect(status()).toBe("");
  });

  it("opens the chosen page at its block with the keyboard, and a title's at the top with a click", async () => {
    const s = setup();
    s.type("plan");
    await s.wait();
    await s.answer({ results: [result("p_deep")], preparing: false });
    fireEvent.keyDown(s.box, { key: "ArrowDown" });
    fireEvent.keyDown(s.box, { key: "ArrowDown" });
    expect(s.box.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[2]!.id);
    fireEvent.keyDown(s.box, { key: "Enter" });
    expect(s.onOpen).toHaveBeenLastCalledWith("p_deep", "b-p_deep");
    fireEvent.click(screen.getAllByRole("option")[1]!);
    expect(s.onOpen).toHaveBeenLastCalledWith("p_plan", null);
  });

  it("shows the pages opened last before anything is typed, and a row with its database", () => {
    setup({ recent: ["r_1", "gone", "p_other"] });
    expect(group("Recent").getAllByRole("option").map((o) => o.textContent)).toEqual(["Acme in Vendors", "Recipes"]);
    expect(status()).toBe("");
  });

  it("says when pages are still being prepared, and when nothing was found", async () => {
    const s = setup();
    s.type("zebra");
    await s.wait();
    expect(status()).toBe("Searching the words on pages…");
    await s.answer({ results: [], preparing: true });
    expect(status()).toBe("Nothing found. Some pages are still being prepared for search, so not everything can be found yet.");
    s.type("zebras");
    await s.wait();
    await s.answer({ results: [], preparing: false });
    expect(status()).toBe("Nothing found.");
  });
});

describe("negative", () => {
  it("searches only titles offline, and says so", async () => {
    const s = setup({ offline: true });
    s.type("plan");
    await s.wait(1_000);
    expect(s.search).not.toHaveBeenCalled();
    expect(options()).toHaveLength(2);
    expect(status()).toBe("Only titles are searched while you're offline.");
    s.type("zebra");
    expect(status()).toBe("No titles match. Only titles are searched while you're offline.");
  });

  it("falls back to titles when the server can't answer, saying why", async () => {
    const s = setup();
    s.type("plan");
    await s.wait();
    await s.fail(new ApiError(503, "the search took too long"));
    expect(options()).toHaveLength(2);
    expect(status()).toBe("Only titles were searched: the server couldn't search just now.");
    s.type("zebra");
    await s.wait();
    await s.fail(new ApiError(0, "can't reach the server"));
    expect(status()).toBe("No titles match. Only titles were searched: you seem to be offline.");
  });

  it("asks for nothing, and says what to type, when the words have no letters or digits", async () => {
    const s = setup();
    s.type("!!! 🙂");
    await s.wait(1_000);
    expect(s.search).not.toHaveBeenCalled();
    expect(status()).toBe("Type letters or numbers to search for.");
  });

  it("closes on Escape and on a click outside, not on one inside", () => {
    const s = setup();
    fireEvent.keyDown(s.box, { key: "Escape" });
    expect(s.onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(screen.getByRole("dialog"));
    expect(s.onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);
    expect(s.onClose).toHaveBeenCalledTimes(2);
  });

  it("opens nothing on Enter when there is nothing to open", () => {
    const s = setup();
    s.type("zebra");
    fireEvent.keyDown(s.box, { key: "Enter" });
    fireEvent.keyDown(s.box, { key: "ArrowDown" });
    expect(s.onOpen).not.toHaveBeenCalled();
  });
});

describe("edge cases", () => {
  it("waits for typing to pause, cancels the request before, and drops an answer to words no longer typed", async () => {
    const s = setup();
    s.type("pl");
    await s.wait(WAIT_MS - 1);
    s.type("pla");
    await s.wait(WAIT_MS - 1);
    expect(s.search).not.toHaveBeenCalled();
    s.type("plan");
    await s.wait();
    expect(s.search).toHaveBeenCalledTimes(1);
    s.type("plans");
    expect(s.pending[0]!.signal.aborted).toBe(true);
    await s.answer({ results: [result("p_stale")], preparing: false }, 0);
    expect(options().some((o) => o?.includes("p_stale"))).toBe(false);
    expect(screen.queryByRole("group", { name: "In pages" })).toBeNull();
    await s.wait();
    await s.answer({ results: [result("p_fresh")], preparing: false });
    expect(group("In pages").getAllByRole("option")[0]!.textContent).toContain("p_fresh");
  });

  it("lists at most MAX_TITLES titles, and names an untitled page", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, title: `Many ${i}`, icon: null }));
    const s = setup({ titles: [...many, { id: "u", title: "", icon: null }] });
    s.type("many");
    expect(options()).toHaveLength(MAX_TITLES);
    cleanup();
    setup({ recent: ["p_blank"] });
    expect(options()).toEqual(["Untitled"]);
  });

  it("wraps around with the arrow keys and starts again at the top after typing", async () => {
    const s = setup();
    s.type("plan");
    fireEvent.keyDown(s.box, { key: "ArrowUp" });
    expect(screen.getAllByRole("option")[1]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(s.box, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[0]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.mouseMove(screen.getAllByRole("option")[1]!);
    expect(screen.getAllByRole("option")[1]!.getAttribute("aria-selected")).toBe("true");
    s.type("planning");
    expect(screen.getAllByRole("option")[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("names a mention it can't name generically, and a page it doesn't hold by the server's title", async () => {
    const s = setup();
    s.type("plan");
    await s.wait();
    await s.answer({
      results: [result("p_far", { snippet: [{ mention: { kind: "user", id: "u_unknown" } }, { text: " and " }, { mention: { kind: "page", id: "p_x" } }] }), result("p_bare", { snippet: [] })],
      preparing: false,
    });
    const pages = group("In pages").getAllByRole("option");
    expect(pages[0]!.textContent).toBe("Server p_far@someone and a page");
    expect(pages[1]!.textContent).toBe("Server p_bare");
  });

  it("puts the keyboard in the field when it opens, and keeps it there when a result is pressed", () => {
    const s = setup();
    expect(document.activeElement).toBe(s.box);
    s.type("plan");
    const option = screen.getAllByRole("option")[0]!;
    expect(fireEvent.mouseDown(option)).toBe(false);
  });

  it("doesn't ask again when the workspace renders it with a new search function, or when only spaces change", async () => {
    const s = setup();
    s.type("plan");
    await s.wait();
    await s.answer({ results: [result("p_deep")], preparing: false });
    const pending: Array<(a: SearchAnswer) => void> = [];
    const again = vi.fn((_q: string, _s: AbortSignal) => new Promise<SearchAnswer>((resolve) => pending.push(resolve)));
    s.rerender(again);
    s.type("plan ");
    s.type("  PLAN");
    await s.wait(1_000);
    expect(s.search).toHaveBeenCalledTimes(1);
    expect(again).not.toHaveBeenCalled();
    expect(group("In pages").getAllByRole("option")).toHaveLength(1);
    s.type("plans");
    await s.wait();
    expect(again).toHaveBeenCalledWith("plans", expect.any(AbortSignal));
  });

  it("leaves Enter and the arrows to an input method while it is converting", () => {
    const s = setup();
    s.type("plan");
    fireEvent.keyDown(s.box, { key: "ArrowDown", isComposing: true });
    fireEvent.keyDown(s.box, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(s.box, { key: "Escape", isComposing: true });
    expect(s.onOpen).not.toHaveBeenCalled();
    expect(s.onClose).not.toHaveBeenCalled();
    expect(screen.getAllByRole("option")[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("keeps the keyboard in the field: Tab stays, and a click on a heading or the status doesn't take it", () => {
    const s = setup({ recent: ["p_other"] });
    expect(fireEvent.keyDown(s.box, { key: "Tab" })).toBe(false);
    expect(fireEvent.mouseDown(screen.getByText("Recent"))).toBe(false);
    expect(fireEvent.mouseDown(screen.getByRole("status"))).toBe(false);
    expect(fireEvent.mouseDown(s.box)).toBe(true);
  });
});
