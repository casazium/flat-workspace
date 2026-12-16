// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { ApiError, type PlanView } from "./api.ts";
import { planNoticeText } from "./Inbox.tsx";
import { seatsLeft } from "./Members.tsx";
import { bytesText, overText, PlanScreen } from "./PlanScreen.tsx";

/**
 * The plan screen (M7 PR 1), the inbox's words for plan notices, and the seats the invite screen shows. Run west of
 * UTC, where a date shown in local time would be a day early: days are UTC's, as the server counts them.
 */
const zone = process.env["TZ"];
process.env["TZ"] = "America/Los_Angeles";
afterAll(() => {
  if (zone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = zone;
});
afterEach(cleanup);

const GB = 1024 ** 3;
const VIEW: PlanView = {
  plan: "starter",
  name: "Starter",
  source: "comped",
  compedUntil: "2028-02-03T00:00:00.000Z",
  limits: { memberCap: 10, fairUseMembers: null, storageBytes: 50 * GB, historyDays: 30, managedAi: true },
  usage: { members: 4, guests: 2, storageBytes: 3 * GB + GB / 2 },
  seatsLeft: 6,
  historyKeptDays: 30,
  over: [],
};
const show = (view: PlanView | Error) => render(<PlanScreen workspaceName="Studio" plan={async () => (view instanceof Error ? Promise.reject(view) : view)} />);
/** The screen's list, as term and what it says. */
const details = async () => {
  const terms = (await screen.findAllByRole("term")).map((t) => t.textContent);
  const values = screen.getAllByRole("definition").map((d) => d.textContent);
  return Object.fromEntries(terms.map((t, i) => [t, values[i]]));
};

describe("positive", () => {
  it("shows the plan, its comp's end, and what the workspace uses of each limit", async () => {
    show(VIEW);
    expect((await screen.findByText(/is on/)).textContent).toBe("Studio is on Starter, free through February 2, 2028. After that it moves to Free, with nothing deleted.");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Billing for Studio");
    expect(await details()).toEqual({
      Members: "4 of 10 (6 seats left)",
      Guests: "2, with no limit on any plan",
      Storage: "3.5 GB of 50 GB",
      "Page history": "30 days",
      "Managed AI": "Included, at the provider's cost plus 10%",
    });
    expect(screen.queryByRole("list", { name: "Over the plan's limits" })).toBeNull();
  });

  it("says what each limit passed means and how it's fixed, and that history is held after a drop", async () => {
    show({ ...VIEW, plan: "free", name: "Free", source: "free", compedUntil: null, limits: { ...VIEW.limits, memberCap: 3, storageBytes: 2 * GB, historyDays: 7, managedAi: false }, usage: { members: 5, guests: 0, storageBytes: 3 * GB }, seatsLeft: 0, historyKeptDays: 365, over: ["members", "storage", "ai"] });
    const over = await screen.findByRole("list", { name: "Over the plan's limits" });
    expect(within(over).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "5 members is more than Free's 3. Nobody is removed, but nobody else can join as a member until there are fewer, or the plan changes. Guests can still join.",
      "The workspace stores 3 GB, more than Free's 2 GB. Nothing is deleted, but uploads and imports are refused until files are removed or the plan changes.",
      "Free has no managed AI, so AI has stopped. An admin can set the workspace's own key or endpoint on the AI screen, or the plan can change.",
    ]);
    expect(screen.getByText(/is on/).textContent).toBe("Studio is on Free.");
    expect(await details()).toMatchObject({ Members: "5 of 3 (no seats left)", "Page history": "7 days (365 days kept for now, since the plan changed)", "Managed AI": "Not on this plan: the workspace's own key or endpoint only" });
  });

  it("words each plan notice in the inbox from its excerpt", () => {
    expect(planNoticeText("history:2027-04-10:7")).toBe("Page history older than 7 days will be deleted on April 10, 2027, as the plan now keeps. Change the plan before then to keep it.");
    expect(planNoticeText("members:5:3")).toBe("The workspace has 5 members, more than its plan's 3: nobody else can join as a member until there are fewer, or the plan changes.");
    expect(planNoticeText("fair_use:104:100")).toBe("The workspace has 104 members, more than its plan's fair use of 100: a workspace this size moves to Business.");
    expect(planNoticeText("storage:free")).toMatch(/^The workspace stores more than its plan allows/);
    expect(planNoticeText("ai:free")).toMatch(/^The workspace's plan has no managed AI/);
  });
});

describe("negative", () => {
  it("says the plan needs a connection offline, and what went wrong otherwise", async () => {
    show(new ApiError(0, "offline"));
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing the plan needs a connection. Try again once you're online.");
    // The screen keeps its heading when the plan can't be read.
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Billing for Studio");
    cleanup();
    show(new ApiError(403, "only owners and admins see the workspace's plan"));
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing the plan didn't work: only owners and admins see the workspace's plan");
  });

  it("still says where to look for a plan notice it can't read, never words with a part missing", () => {
    for (const excerpt of ["", "gold", "gold:1", "history", "history:2027-04-10", "history:soon:7", "members:5", "members:five:3", "fair_use::100", "::"]) {
      expect(planNoticeText(excerpt), excerpt).toBe("Something about the workspace's plan needs a look.");
    }
  });
});

describe("edge cases", () => {
  it("shows a plan with no cap, fair use, a year of history, and a byte, a kilobyte and a terabyte", async () => {
    show({ ...VIEW, plan: "team", name: "Team", compedUntil: null, source: "stripe", limits: { ...VIEW.limits, memberCap: null, fairUseMembers: 100, historyDays: 365 }, usage: { members: 104, guests: 0, storageBytes: 1 }, seatsLeft: null, over: ["fair_use"] });
    expect(await details()).toMatchObject({ Members: "104, with fair use to 100", "Page history": "A year", Storage: "1 byte of 50 GB" });
    expect(screen.getByRole("listitem").textContent).toMatch(/^104 members is more than Team's fair use of 100/);
    cleanup();
    show({ ...VIEW, limits: { ...VIEW.limits, memberCap: null, fairUseMembers: null }, seatsLeft: null, usage: { ...VIEW.usage, members: 1 } });
    expect((await details()).Members).toBe("1, with no limit");
    expect([0, 2, 1024, 1536, 1024 ** 4, 5 * 1024 ** 5].map(bytesText)).toEqual(["0 bytes", "2 bytes", "1 KB", "1.5 KB", "1 TB", "5120 TB"]);
  });

  it("counts seats from the members on the device, never guests, and never below none", () => {
    const people = [{ role: "owner" as const }, { role: "member" as const }, { role: "guest" as const }];
    expect(seatsLeft(people, 3)).toBe(1);
    expect(seatsLeft(people, 2)).toBe(0);
    expect(seatsLeft(people, 1)).toBe(0);
    expect(seatsLeft([], 3)).toBe(3);
    expect(seatsLeft(people, null)).toBeNull();
    // Never a limit of nothing, even for a notice the plan no longer has.
    expect(overText("members", { name: "Team", limits: { ...VIEW.limits, memberCap: null }, usage: VIEW.usage })).toMatch(/^4 members is more than Team's cap\./);
    expect(overText("fair_use", { name: "Business", limits: VIEW.limits, usage: VIEW.usage })).toMatch(/^4 members is more than Business's fair use: /);
  });

  it("shows a comp's last day as the day before it ends at midnight UTC, and the day it ends otherwise, and a single seat", async () => {
    expect(new Date("2028-02-03T00:00:00Z").toLocaleDateString(undefined, { day: "numeric" })).toBe("2");
    show({ ...VIEW, compedUntil: "2028-02-03T00:00:00.001Z", seatsLeft: 1, usage: { ...VIEW.usage, members: 9 } });
    expect((await screen.findByText(/is on/)).textContent).toMatch(/free through February 3, 2028\./);
    expect((await details()).Members).toBe("9 of 10 (1 seat left)");
    cleanup();
    show({ ...VIEW, compedUntil: "2027-12-31T23:59:59.999Z" });
    expect((await screen.findByText(/is on/)).textContent).toMatch(/free through December 31, 2027\./);
  });
});
