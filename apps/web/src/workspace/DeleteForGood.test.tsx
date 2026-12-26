// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type PageLook, type TrashLook } from "./api.ts";
import { CHANGED_HOLD_MS, DeletePage, EmptyTrash, type DeletingApi } from "./DeleteForGood.tsx";

/** The questions before pages in the trash are deleted for good (decision 0164). */
const NONE = { pages: 0, tables: 0, rows: 0, files: 0, breaks: [], moreBreaks: 0 };
const lookOf = (over: Partial<PageLook> = {}): PageLook => ({ ...NONE, mark: "m1", ...over });
const lines = (...ids: string[]) => ids.map((id) => ({ id, title: id, mark: `m-${id}` }));
const allOf = (ids: string[], over: Partial<TrashLook> = {}): TrashLook => ({ ...NONE, pages: ids.length, recent: 0, lines: lines(...ids), ...over });

/** A device whose queue holds `waiting` changes until `sent()`. */
function device(waiting = 0) {
  const listeners = new Set<() => void>();
  const state = { waiting };
  const api = {
    unsent: vi.fn(async () => state.waiting),
    onChange: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    refused: vi.fn(async () => 0),
    look: vi.fn(async (_page: string) => lookOf()),
    lookAll: vi.fn(async (_all: "workspace" | "private") => allOf(["A", "B", "C"])),
    remove: vi.fn(async (_page: string, _mark: string) => ({ deleted: 1 })),
  } satisfies DeletingApi;
  const queue = (n: number) =>
    act(async () => {
      state.waiting = n;
      for (const l of [...listeners]) l();
    });
  return { api, queue, listeners };
}
type Api = ReturnType<typeof device>["api"];
const settle = () => act(async () => {});
async function page(api: Api) {
  const [onClose, onDeleted] = [vi.fn(), vi.fn()];
  const view = render(<DeletePage page={{ id: "p", title: "Launch plan" }} api={api} onClose={onClose} onDeleted={onDeleted} />);
  await settle();
  return { onClose, onDeleted, ...view };
}
async function trash(api: Api, section: "workspace" | "private" = "workspace") {
  const [onClose, onDeleted, onEmptied] = [vi.fn(), vi.fn(), vi.fn()];
  const view = render(<EmptyTrash section={section} api={api} onClose={onClose} onDeleted={onDeleted} onEmptied={onEmptied} />);
  await settle();
  return { onClose, onDeleted, onEmptied, ...view };
}
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const press = (name: string) => act(async () => void fireEvent.click(button(name)));
const said = () => [...screen.getByRole("status").querySelectorAll("p, li")].map((p) => p.textContent);
const type = (value: string) => fireEvent.change(screen.getByRole("textbox"), { target: { value } });
const goOnline = (on: boolean) =>
  act(async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(on);
    dispatchEvent(new Event(on ? "online" : "offline"));
  });
const changed = () => new ApiError(409, "something in that page changed since you looked", "changed");
/** An answer to give later. */
function later<T>() {
  let give!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => ((give = resolve), (fail = reject)));
  return { promise, give: (v: T) => act(async () => give(v)), fail: (e: unknown) => act(async () => fail(e)) };
}

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("positive", () => {
  it("says what goes, what stays and what stops working, and deletes by the mark of what it showed", async () => {
    const { api } = device();
    api.look.mockResolvedValue(lookOf({ pages: 14, tables: 1, rows: 230, files: 3, breaks: ["Tasks", " "], moreBreaks: 2 }));
    const { onDeleted } = await page(api);
    const ask = screen.getByRole("alertdialog", { name: "Delete “Launch plan” for good?" });
    expect(said()).toEqual([
      "14 pages, 1 database and 230 rows inside it go too, with their comments and history.",
      "3 pictures or files are also on other pages, and stay there. Some may be on pages you can't open.",
      "Columns that link to a database deleted here stop working in “Tasks”, “Untitled” and 2 more.",
      "Anything written offline in these pages and not sent yet is lost.",
      "This can't be undone.",
    ]);
    // Read out with the title.
    expect(document.getElementById(ask.getAttribute("aria-describedby")!)).toBe(screen.getByRole("status"));
    expect(document.activeElement).toBe(button("Cancel"));
    await press("Delete for good");
    expect(api.remove.mock.calls).toEqual([["p", "m1"]]);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("empties what was counted, one line at a time, once “empty” is typed, saying how far it is", async () => {
    const { api } = device();
    const answers = [later<{ deleted: number }>(), later<{ deleted: number }>(), later<{ deleted: number }>()];
    for (const a of answers) api.remove.mockReturnValueOnce(a.promise);
    api.lookAll.mockResolvedValue(allOf(["A", "B", "C"], { rows: 9, recent: 2 }));
    const { onDeleted, onEmptied } = await trash(api);
    expect(said().slice(0, 2)).toEqual(["2 were put here in the last 7 days. Check that nobody still needs them.", "3 pages and 9 rows would go, with their comments and history."]);
    expect(button("Empty trash").disabled).toBe(true);
    type(" EMPTY ");
    await press("Empty trash");
    expect(said()).toEqual(["Deleted 0 of 3…"]);
    expect(api.remove).toHaveBeenCalledTimes(1);
    await answers[0]!.give({ deleted: 4 });
    expect(said()).toEqual(["Deleted 1 of 3…"]);
    await answers[1]!.give({ deleted: 1 });
    await answers[2]!.give({ deleted: 1 });
    expect(api.remove.mock.calls).toEqual([["A", "m-A"], ["B", "m-B"], ["C", "m-C"]]);
    expect(onDeleted.mock.calls).toEqual([["A"], ["B"], ["C"]]);
    expect(onEmptied).toHaveBeenCalledWith(3, 0);
  });
});

describe("negative", () => {
  it("counts again when it changed, keeps Delete off a moment, and then deletes by the new mark", async () => {
    const { api } = device();
    api.remove.mockRejectedValueOnce(changed());
    const { onDeleted } = await page(api);
    api.look.mockResolvedValue(lookOf({ pages: 2, mark: "m2" }));
    await press("Delete for good");
    expect(said().slice(0, 2)).toEqual(["Something changed since you looked. This is what would go now.", "2 pages inside it go too, with their comments and history."]);
    expect(document.activeElement).toBe(button("Cancel"));
    expect(button("Delete for good").disabled).toBe(true);
    await act(async () => void vi.advanceTimersByTime(CHANGED_HOLD_MS - 1));
    expect(button("Delete for good").disabled).toBe(true);
    await act(async () => void vi.advanceTimersByTime(1));
    await press("Delete for good");
    expect(api.remove.mock.calls).toEqual([["p", "m1"], ["p", "m2"]]);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("offers nothing to delete once it's restored, or gone", async () => {
    const { api } = device();
    api.remove.mockRejectedValueOnce(new ApiError(409, "that page isn't in the trash any more", "restored"));
    const { onDeleted, unmount } = await page(api);
    api.look.mockRejectedValue(new ApiError(409, "that page isn't in the trash any more", "restored"));
    await press("Delete for good");
    expect(said()).toEqual(["It isn't in the trash any more, so nothing was deleted."]);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    expect(onDeleted).not.toHaveBeenCalled();
    unmount();
    api.look.mockRejectedValue(new ApiError(404, "that page isn't in the workspace any more", "missing"));
    await page(api);
    expect(said()).toEqual(["It isn't in the workspace any more."]);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
  });

  it("says why it couldn't, and can be tried again: no answer, too many guests, and a server's fault", async () => {
    const { api } = device();
    const { onDeleted } = await page(api);
    for (const [error, words] of [
      [new ApiError(0, "can't reach the server"), "The server can't be reached. Try again once you're online."],
      [new ApiError(409, "this is shared with too many guests to delete at once. Restore it", "guests"), "This is shared with too many guests to delete at once. Restore it."],
      [new ApiError(500, "request failed (500)"), "That didn't work: request failed (500)."],
    ] as const) {
      api.remove.mockRejectedValueOnce(error);
      await press("Delete for good");
      expect(screen.getByRole("alert").textContent).toBe(words);
      expect(document.activeElement).toBe(button("Cancel"));
    }
    await press("Delete for good");
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("says when it couldn't count, and counts on Try again", async () => {
    const { api } = device();
    api.look.mockRejectedValueOnce(new ApiError(0, "can't reach the server"));
    await page(api);
    expect(said()).toEqual(["The server can't be reached. Try again once you're online."]);
    expect(screen.queryByRole("button", { name: "Delete for good" })).toBeNull();
    await press("Try again");
    expect(button("Delete for good").disabled).toBe(false);

    cleanup();
    api.lookAll.mockRejectedValueOnce(new ApiError(500, "request failed (500)"));
    await trash(api);
    expect(said()).toEqual(["That didn't work: request failed (500)."]);
    expect(screen.queryByRole("textbox")).toBeNull();
    await press("Try again");
    expect(screen.getByRole("textbox")).toBeTruthy();
  });

  it("names the lines that changed meanwhile and goes on with the rest", async () => {
    const { api } = device();
    api.lookAll.mockResolvedValue({ ...allOf([]), pages: 4, lines: [...lines("A", "B"), { id: "u", title: " ", mark: "u" }, ...lines("D")] });
    api.remove.mockImplementation(async (id: string) => {
      if (id === "B") throw changed();
      if (id === "u") throw new ApiError(409, "guests", "guests");
      return { deleted: 1 };
    });
    const { onDeleted, onEmptied, onClose } = await trash(api);
    type("empty");
    await press("Empty trash");
    expect(said()).toEqual(["Deleted 2 of 4.", "These stayed, because they changed or are shared with too many guests:", "“B”", "“Untitled”"]);
    expect(onDeleted.mock.calls).toEqual([["A"], ["D"]]);
    expect(onEmptied).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button("Close"));
    await press("Close");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new ApiError(0, "can't reach the server"), "Deleted 1 of 3. The server can't be reached. Try again once you're online."],
    [new ApiError(403, "only owners and admins delete the workspace's pages for good", "forbidden"), "Deleted 1 of 3. That didn't work: only owners and admins delete the workspace's pages for good."],
  ])("stops emptying at %s, and says how far it got", async (error, words) => {
    const { api } = device();
    api.remove.mockResolvedValueOnce({ deleted: 1 }).mockRejectedValue(error);
    await trash(api);
    type("empty");
    await press("Empty trash");
    expect(said()).toEqual([words]);
    expect(api.remove).toHaveBeenCalledTimes(2);
  });

  it("doesn't empty for any other word, however it's sent", async () => {
    const { api } = device();
    await trash(api);
    for (const word of ["", "empt", "empty it", "delete"]) {
      type(word);
      fireEvent.submit(screen.getByRole("textbox").closest("form")!);
      expect(button("Empty trash").disabled, word).toBe(true);
    }
    await settle();
    expect(api.remove).not.toHaveBeenCalled();
  });
});

describe("edge cases", () => {
  it("sends this device's changes before it counts", async () => {
    const { api, queue, listeners } = device(2);
    const { unmount } = await page(api);
    expect(said()).toEqual(["Saving this device's changes first…"]);
    expect(button("Delete for good").disabled).toBe(true);
    await queue(1);
    expect(api.look).not.toHaveBeenCalled();
    await queue(0);
    expect(api.look).toHaveBeenCalledTimes(1);
    expect(button("Delete for good").disabled).toBe(false);
    unmount();
    expect(listeners.size).toBe(0);
  });

  it("sends what changed here after the count, and counts again rather than deleting", async () => {
    const { api, queue } = device();
    await page(api);
    await queue(1);
    await press("Delete for good");
    expect(api.remove).not.toHaveBeenCalled();
    expect(said()).toEqual(["Saving this device's changes first…"]);
    api.look.mockResolvedValue(lookOf({ rows: 2, mark: "m2" }));
    await queue(0);
    expect(api.look).toHaveBeenCalledTimes(2);
    expect(said()[0]).toBe("Something changed since you looked. This is what would go now.");
  });

  it("says that something changed only when it did, and holds Delete then too, as after a time offline", async () => {
    const { api } = device();
    await page(api);
    await goOnline(false);
    await goOnline(true);
    expect(said()[0]).toBe("Its comments and history go too.");
    expect(button("Delete for good").disabled).toBe(false);
    await goOnline(false);
    api.look.mockResolvedValue(lookOf({ pages: 40, mark: "m2" }));
    await goOnline(true);
    expect(said()[0]).toBe("Something changed since you looked. This is what would go now.");
    expect(button("Delete for good").disabled).toBe(true);
    await act(async () => void vi.advanceTimersByTime(CHANGED_HOLD_MS));
    expect(button("Delete for good").disabled).toBe(false);
  });

  it("takes the word only once the counts are there, and again for new ones", async () => {
    const { api } = device();
    const first = later<TrashLook>();
    api.lookAll.mockReturnValueOnce(first.promise);
    await trash(api);
    expect(screen.queryByRole("textbox")).toBeNull();
    await first.give(allOf(["A"]));
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
    type("empty");
    await goOnline(false);
    api.lookAll.mockResolvedValue(allOf(["A", "B"]));
    await goOnline(true);
    expect(said()[0]).toBe("Something changed since you looked. This is what would go now.");
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");
    expect(button("Empty trash").disabled).toBe(true);
    await act(async () => void fireEvent.submit(screen.getByRole("textbox").closest("form")!));
    expect(api.remove).not.toHaveBeenCalled();
  });

  it("says when a change sent first was refused, and not for one refused before it opened", async () => {
    const { api, queue } = device(1);
    api.refused.mockResolvedValue(2);
    await page(api);
    api.refused.mockResolvedValue(3);
    await queue(0);
    expect(said()[0]).toBe("A change made on this device couldn't be saved, so it isn't counted here. The page list says which.");
    cleanup();
    await page(api);
    expect(said()[0]).toBe("Its comments and history go too.");
  });

  it("tells a page that wasn't there from one it deleted", async () => {
    const { api } = device();
    const one = await page(api);
    await press("Delete for good");
    expect(one.onDeleted.mock.calls).toEqual([[true]]);
    cleanup();
    api.remove.mockResolvedValue({ deleted: 0 });
    const two = await page(api);
    await press("Delete for good");
    expect(two.onDeleted.mock.calls).toEqual([[false]]);
    cleanup();
    api.remove.mockResolvedValueOnce({ deleted: 4 });
    const all = await trash(api);
    type("empty");
    await press("Empty trash");
    expect(all.onEmptied.mock.calls).toEqual([[1, 2]]);
    cleanup();
    api.remove.mockResolvedValueOnce({ deleted: 4 }).mockRejectedValueOnce(changed());
    await trash(api);
    type("empty");
    await press("Empty trash");
    expect(said()[0]).toBe("Deleted 1 of 3. 1 had already gone, or you can no longer open it.");
  });

  it("deletes once for two quick presses, and can't be closed meanwhile", async () => {
    const { api } = device();
    const answer = later<{ deleted: number }>();
    api.remove.mockReturnValue(answer.promise);
    const { onClose, onDeleted } = await page(api);
    const del = button("Delete for good");
    await act(async () => {
      fireEvent.click(del);
      fireEvent.click(del);
    });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    await answer.give({ deleted: 0 });
    expect(api.remove).toHaveBeenCalledTimes(1);
    // Gone before it was asked, as after a lost answer: done all the same.
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("goes off while offline, says why, and counts again once online", async () => {
    const { api } = device();
    await page(api);
    await goOnline(false);
    expect(said()).toEqual(["You're offline. Deleting for good needs a connection."]);
    expect(button("Delete for good").disabled).toBe(true);
    await goOnline(true);
    expect(api.look).toHaveBeenCalledTimes(2);
    expect(button("Delete for good").disabled).toBe(false);
    cleanup();
    await trash(api);
    type("empty");
    await goOnline(false);
    expect(said()).toEqual(["You're offline. Deleting for good needs a connection."]);
    expect(button("Empty trash").disabled).toBe(true);
    await goOnline(true);
  });

  it("shows the newest count when an older one comes in after it", async () => {
    const { api } = device();
    const [first, second] = [later<PageLook>(), later<PageLook>()];
    api.look.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await page(api);
    await goOnline(false);
    await goOnline(true);
    expect(api.look).toHaveBeenCalledTimes(2);
    await second.give(lookOf({ pages: 2, mark: "new" }));
    await first.give(lookOf({ pages: 9, mark: "old" }));
    expect(said()[0]).toBe("2 pages inside it go too, with their comments and history.");
    await press("Delete for good");
    expect(api.remove.mock.calls).toEqual([["p", "new"]]);
  });

  it("uses other words for one of a thing, and for a page with nothing in it", async () => {
    const { api } = device();
    api.look.mockResolvedValue(lookOf({ rows: 1, files: 1, breaks: ["Tasks"] }));
    await page(api);
    expect(said().slice(0, 3)).toEqual([
      "1 row inside it goes too, with its comments and history.",
      "1 picture or file is also on another page, and stays there. It may be on a page you can't open.",
      "Columns that link to a database deleted here stop working in “Tasks”.",
    ]);
    cleanup();
    api.look.mockResolvedValue(lookOf());
    await page(api);
    expect(said()).toEqual(["Its comments and history go too.", "Anything written offline in it and not sent yet is lost.", "This can't be undone."]);
    cleanup();
    api.lookAll.mockResolvedValue(allOf(["A"], { recent: 1 }));
    await trash(api, "private");
    expect(api.lookAll).toHaveBeenLastCalledWith("private");
    expect(screen.getByRole("alertdialog", { name: "Empty your Private trash?" })).toBeTruthy();
    expect(said()[0]).toBe("It was put here in the last 7 days.");
  });

  it("says when there's nothing to empty by the time it's counted", async () => {
    const { api } = device();
    api.lookAll.mockResolvedValue(allOf([]));
    await trash(api);
    expect(said()).toEqual(["There's nothing in it now."]);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
  });

  it("stops between two lines: when asked, and when the screen goes", async () => {
    for (const how of ["Stop", "unmount"] as const) {
      const { api } = device();
      const first = later<{ deleted: number }>();
      api.remove.mockReturnValueOnce(first.promise);
      const { onEmptied, onClose, unmount } = await trash(api);
      type("empty");
      await press("Empty trash");
      fireEvent.keyDown(document, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      if (how === "Stop") await press("Stop");
      else unmount();
      await first.give({ deleted: 1 });
      expect(api.remove, how).toHaveBeenCalledTimes(1);
      expect(onEmptied).not.toHaveBeenCalled();
      if (how === "Stop") expect(said()).toEqual(["Deleted 1 of 3."]);
      cleanup();
    }
  });

  it("waits for changes made here meanwhile before the next line goes", async () => {
    const { api, queue } = device();
    const first = later<{ deleted: number }>();
    api.remove.mockReturnValueOnce(first.promise);
    const { onEmptied } = await trash(api);
    type("empty");
    await press("Empty trash");
    await queue(1);
    await first.give({ deleted: 1 });
    expect(api.remove).toHaveBeenCalledTimes(1);
    await queue(0);
    expect(api.remove).toHaveBeenCalledTimes(3);
    expect(onEmptied).toHaveBeenCalledWith(3, 0);
  });
});
