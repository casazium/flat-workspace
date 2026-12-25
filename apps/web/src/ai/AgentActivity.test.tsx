// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Activity, ActivityAction, ActivityWho } from "../workspace/api.ts";
import { AgentActivity } from "./AgentActivity.tsx";

/** The activity list on the Tokens screen (M6 PR 4b): what agents did, the person's own, or everyone's for managers. */
afterEach(cleanup);

let n = 0;
const action = (more: Partial<ActivityAction> = {}): ActivityAction => ({
  id: `act_${++n}`,
  at: "2026-12-14T10:30:00Z",
  via: "mcp",
  tokenName: "Claude Code",
  action: "create_page",
  person: { id: "u_ben", name: "Ben" },
  page: { id: "p_plan", title: "Plan", trashed: false },
  pageMissing: null,
  ...more,
});

/** A server that answers from lists, and records what it was asked. */
function server(lists: Partial<Record<ActivityWho, Activity[]>>) {
  const asked: string[] = [];
  const pending: Array<() => void> = [];
  let hold = false;
  const activity = (who: ActivityWho, cursor: string | null) => {
    asked.push(`${who} ${cursor ?? "first"}`);
    const pagesOf = lists[who] ?? [{ actions: [], next: null }];
    const at = cursor === null ? 0 : Number(cursor);
    const answer = pagesOf[at] ?? { actions: [], next: null };
    if (!hold) return Promise.resolve(answer);
    return new Promise<Activity>((resolve) => pending.push(() => resolve(answer)));
  };
  return { activity, asked, holdNext: () => (hold = true), release: () => pending.splice(0).forEach((go) => go()),
    /** Answers the held questions last asked first, so an earlier one arrives after a later one. */
    releaseNewestFirst: () => pending.splice(0).reverse().forEach((go) => go()), stopHolding: () => (hold = false) };
}
const list = () => screen.getByRole("list");
const lines = () => within(list()).getAllByRole("listitem").map((li) => li.textContent);

describe("positive", () => {
  it("lists what the person's agents did: what, on which page, when and through what", async () => {
    const s = server({ mine: [{ actions: [action(), action({ via: "chat", tokenName: null, action: "update_row", page: { id: "r_1", title: "Fix the gate", trashed: false } })], next: null }] });
    render(<AgentActivity activity={s.activity} everyone={false} />);
    await screen.findByRole("list", { name: "What your AI tools did" });
    expect(lines()).toEqual([expect.stringMatching(/^Made a page “Plan”.*Claude Code$/), expect.stringMatching(/^Changed a row “Fix the gate”.*Chat$/)]);
    // Whose isn't asked: a member sees only their own.
    expect(screen.queryByRole("group", { name: "Whose" })).toBeNull();
    expect(lines()[0]).not.toContain("Ben");
    expect(s.asked).toEqual(["mine first"]);
  });

  it("an owner switches to everyone's, which names whose agent it was", async () => {
    const s = server({ mine: [{ actions: [action({ person: { id: "u_ann", name: "Ann" } })], next: null }], everyone: [{ actions: [action(), action({ person: { id: "u_ann", name: "Ann" } })], next: null }] });
    render(<AgentActivity activity={s.activity} everyone />);
    await screen.findByRole("list", { name: "What your AI tools did" });
    fireEvent.click(screen.getByRole("radio", { name: "Everyone's" }));
    await screen.findByRole("list", { name: "What everyone's AI tools did" });
    expect(lines().map((l) => (l ?? "").includes("Ben") || (l ?? "").includes("Ann"))).toEqual([true, true]);
    expect(s.asked).toEqual(["mine first", "everyone first"]);
  });

  it("shows more when there is more, after what's there", async () => {
    const s = server({ mine: [{ actions: [action({ action: "move_page" })], next: "1" }, { actions: [action({ action: "trash_row" })], next: null }] });
    render(<AgentActivity activity={s.activity} everyone={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    await screen.findByText("Moved a row to the trash");
    expect(lines().map((l) => (l ?? "").split(" “")[0])).toEqual(["Moved a page", "Moved a row to the trash"]);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("after Show more, the focus goes to the first item it added, as the button is gone at the end", async () => {
    const s = server({ mine: [{ actions: [action({ action: "move_page" })], next: "1" }, { actions: [action({ action: "trash_row" }), action()], next: null }] });
    render(<AgentActivity activity={s.activity} everyone={false} />);
    const more = await screen.findByRole("button", { name: "Show more" });
    more.focus();
    fireEvent.click(more);
    await screen.findByText("Moved a row to the trash");
    expect(document.activeElement).toBe(within(list()).getAllByRole("listitem")[1]);
  });
});

describe("negative", () => {
  it("someone who stops being an owner or admin while it's open is back to their own list", async () => {
    const s = server({ mine: [{ actions: [action({ action: "move_page" })], next: null }], everyone: [{ actions: [action({ action: "create_row" })], next: null }] });
    const view = render(<AgentActivity activity={s.activity} everyone />);
    fireEvent.click(await screen.findByRole("radio", { name: "Everyone's" }));
    await screen.findByText("Added a row");
    view.rerender(<AgentActivity activity={s.activity} everyone={false} />);
    await screen.findByRole("list", { name: "What your AI tools did" });
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(s.asked.at(-1)).toBe("mine first"));
    expect(s.asked.filter((a) => a.startsWith("everyone"))).toEqual(["everyone first"]);
  });

  it("says a page it can't name is one the person can't open, or one since deleted, and makes up no title", async () => {
    const s = server({ everyone: [{ actions: [action({ page: null, pageMissing: "hidden" }), action({ page: null, pageMissing: "deleted", action: "trash_page" })], next: null }] });
    render(<AgentActivity activity={s.activity} everyone />);
    fireEvent.click(screen.getByRole("radio", { name: "Everyone's" }));
    await screen.findByRole("list", { name: "What everyone's AI tools did" });
    const [hidden, deleted] = lines();
    expect(hidden).toContain("Made a page a page you can't open");
    expect(deleted).toContain("Moved a page to the trash a page since deleted");
    expect(lines().join(" ")).not.toContain("“");
  });

  it("says when it needs a connection, or what went wrong, and lists nothing made up", async () => {
    const offline = Object.assign(new Error("offline"), { status: 0 });
    render(<AgentActivity activity={() => Promise.reject(offline)} everyone={false} />);
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing what AI tools did needs a connection. Try again once you're online.");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    cleanup();
    render(<AgentActivity activity={() => Promise.reject(Object.assign(new Error("only owners and admins see everyone's activity"), { status: 403 }))} everyone={false} />);
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing what AI tools did didn't work: only owners and admins see everyone's activity");
  });

  it("keeps what it showed when showing more fails", async () => {
    let calls = 0;
    const activity = async (): Promise<Activity> => {
      if (++calls === 1) return { actions: [action()], next: "1" };
      throw Object.assign(new Error("offline"), { status: 0 });
    };
    render(<AgentActivity activity={activity} everyone={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    await screen.findByRole("alert");
    expect(lines()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Show more" })).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("Refresh asks again from the start, showing what agents did since", async () => {
    let made = 1;
    const activity = async (): Promise<Activity> => ({ actions: Array.from({ length: made }, (_, i) => action({ id: `a${i}` })), next: null });
    render(<AgentActivity activity={activity} everyone={false} />);
    await screen.findByRole("list");
    expect(lines()).toHaveLength(1);
    made = 2;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(lines()).toHaveLength(2));
  });

  it("says when there's nothing yet, for the person and for everyone", async () => {
    const s = server({});
    render(<AgentActivity activity={s.activity} everyone />);
    await screen.findByText("No AI tool has done anything here for you yet.");
    fireEvent.click(screen.getByRole("radio", { name: "Everyone's" }));
    await screen.findByText("No AI tool has done anything here yet.");
  });

  it("names an untitled page, a page in the trash, a deleted account and someone who left", async () => {
    const s = server({
      everyone: [
        {
          actions: [
            action({ page: { id: "p_1", title: "", trashed: false } }),
            action({ page: { id: "p_2", title: "Old", trashed: true }, person: null }),
            action({ person: { id: "u_x", name: null }, via: "mcp", tokenName: null }),
          ],
          next: null,
        },
      ],
    });
    render(<AgentActivity activity={s.activity} everyone />);
    fireEvent.click(screen.getByRole("radio", { name: "Everyone's" }));
    await screen.findByRole("list", { name: "What everyone's AI tools did" });
    const [untitled, trashed, left] = lines();
    expect(untitled).toContain("“Untitled”");
    expect(trashed).toContain("“Old” (in the trash)");
    expect(trashed).toContain("A deleted account");
    expect(left).toContain("Someone who left");
    expect(left).toContain("An access key");
  });

  it("drops an answer for the list it switched away from, and asks for more once however often it's clicked", async () => {
    const s = server({ mine: [{ actions: [action({ action: "trash_page" })], next: "1" }, { actions: [action()], next: null }], everyone: [{ actions: [action({ action: "create_row" })], next: null }] });
    s.holdNext();
    render(<AgentActivity activity={s.activity} everyone />);
    // The first list's answer is held; switching asks for the other, whose answer comes first, then the first's.
    fireEvent.click(screen.getByRole("radio", { name: "Everyone's" }));
    await act(async () => s.releaseNewestFirst());
    await screen.findByText("Added a row");
    expect(screen.queryByText("Moved a page to the trash")).toBeNull();
    s.stopHolding();
    fireEvent.click(screen.getByRole("radio", { name: "Yours" }));
    const more = await screen.findByRole("button", { name: "Show more" });
    s.holdNext();
    fireEvent.click(more);
    fireEvent.click(more);
    expect(s.asked.filter((a) => a === "mine 1")).toEqual(["mine 1"]);
    expect(screen.getByRole("button", { name: "Loading…" }).hasAttribute("disabled")).toBe(true);
    await act(async () => s.release());
    await screen.findByText("Made a page");
  });
});

describe("positive: a database made from chat", () => {
  it("is said to be one", async () => {
    const s = server({ mine: [{ actions: [action({ via: "chat", tokenName: null, action: "create_database" })], next: null }] });
    render(<AgentActivity activity={s.activity} everyone={false} />);
    await screen.findByRole("list", { name: "What your AI tools did" });
    expect(lines()).toEqual([expect.stringMatching(/^Made a database “Plan”.*Chat$/)]);
  });
});
