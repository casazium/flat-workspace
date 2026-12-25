// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type PlanView } from "./api.ts";
import { planNoticeText } from "./Inbox.tsx";
import { seatsLeft } from "./Members.tsx";
import { aiText, bytesText, overText, PAID_READS, PlanScreen, priceText, removedText, statusText, usdText } from "./PlanScreen.tsx";
import { BILLING_OFF } from "./testing.ts";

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
  usage: { members: 4, guests: 2, storageBytes: 3 * GB + GB / 2, removedBytes: 0 },
  seatsLeft: 6,
  historyKeptDays: 30,
  over: [],
  billing: BILLING_OFF,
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
    show({ ...VIEW, plan: "free", name: "Free", source: "free", compedUntil: null, limits: { ...VIEW.limits, memberCap: 3, storageBytes: 2 * GB, historyDays: 7, managedAi: false }, usage: { members: 5, guests: 0, storageBytes: 3 * GB, removedBytes: 0 }, seatsLeft: 0, historyKeptDays: 365, over: ["members", "storage", "ai"] });
    const over = await screen.findByRole("list", { name: "Over the plan's limits" });
    expect(within(over).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "5 members is more than Free's 3. Nobody is removed, but nobody else can join as a member until there are fewer, or the plan changes. Guests can still join.",
      "The workspace stores 3 GB, more than Free's 2 GB. Nothing is deleted because of this, but uploads and imports are refused until the plan changes, or removed files are deleted, which takes at least 30 days.",
      "Free has no managed AI, so AI has stopped. An admin can set the workspace's own key or AI service in Settings, under AI, or the plan can change.",
    ]);
    expect(screen.getByText(/is on/).textContent).toBe("Studio is on Free.");
    expect(await details()).toMatchObject({ Members: "5 of 3 (no seats left)", "Page history": "7 days (365 days kept for now, since the plan changed)", "Managed AI": "Not on this plan: the workspace's own key or AI service only" });
  });

  it("words each plan notice in the inbox from its excerpt", () => {
    expect(planNoticeText("history:2027-04-10:7")).toBe("Page history older than 7 days will be deleted on April 10, 2027, as the plan now keeps, with removed files that only those versions show. Change the plan before then to keep them.");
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
    show({ ...VIEW, plan: "team", name: "Team", compedUntil: null, source: "stripe", limits: { ...VIEW.limits, memberCap: null, fairUseMembers: 100, historyDays: 365 }, usage: { members: 104, guests: 0, storageBytes: 1, removedBytes: 0 }, seatsLeft: null, over: ["fair_use"] });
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

const OFFERS = [
  { plan: "starter" as const, name: "Starter", monthlyCents: 3900 },
  { plan: "team" as const, name: "Team", monthlyCents: 9900 },
];
const ON: PlanView["billing"] = { ...BILLING_OFF, enabled: true, canManage: true, offers: OFFERS };
const FREE: PlanView = { ...VIEW, plan: "free", name: "Free", source: "free", compedUntil: null, billing: ON };
const PAYING: PlanView = { ...VIEW, plan: "team", name: "Team", source: "stripe", compedUntil: null, billing: { ...ON, status: "active", live: true, hasCustomer: true, periodEnd: "2027-02-17T00:00:00.000Z" } };
const buying = (view: PlanView, over: Partial<Parameters<typeof PlanScreen>[0]> = {}) => {
  const went: string[] = [];
  const asked: string[] = [];
  render(
    <PlanScreen
      workspaceName="Studio"
      plan={async () => view}
      checkout={async (plan) => (asked.push(`checkout ${plan}`), `https://checkout.stripe.test/${plan}`)}
      portal={async () => (asked.push("portal"), "https://billing.stripe.test/p")}
      go={(url) => went.push(url)}
      {...over}
    />,
  );
  return { went, asked };
};

describe("positive, managed AI's money (M7 PR 3)", () => {
  it("tells a paying workspace what managed AI cost this month and how it is billed", async () => {
    show({ ...VIEW, billing: { ...VIEW.billing, ai: { billed: true, monthMicros: 4_115_000, unbilledMicros: 6_000_000 } } });
    expect((await screen.findByText(/^Managed AI this month/)).textContent).toBe(
      "Managed AI this month: $4.12 so far. It's billed at cost plus 10%, a line for each month on the first renewal invoice after the month ends.",
    );
    expect(screen.getByText(/^Not billed yet/).textContent).toBe("Not billed yet, this month included: $6.00.");
  });

  it("tells a comped workspace we pay for it", async () => {
    show({ ...VIEW, billing: { ...VIEW.billing, ai: { billed: false, monthMicros: 3_000_000, unbilledMicros: 0 } } });
    expect((await screen.findByText(/^Managed AI this month/)).textContent).toBe("Managed AI this month: $3.00, which we pay for.");
    expect(screen.queryByText(/not billed yet/i)).toBeNull();
  });
});

describe("negative, managed AI's money", () => {
  it("says nothing on a plan without managed AI and nothing left to bill", async () => {
    show({ ...VIEW, billing: { ...VIEW.billing, ai: null } });
    await screen.findAllByRole("term");
    expect(screen.queryByText(/Managed AI this month/)).toBeNull();
  });
});

describe("edge cases, managed AI's money", () => {
  it("rounds half up to the cent, and says what's left for a final invoice after the subscription ended", () => {
    expect([usdText(0), usdText(4_999), usdText(5_000), usdText(1_234_567)]).toEqual(["$0.00", "$0.00", "$0.01", "$1.23"]);
    expect(aiText({ billed: false, monthMicros: 0, unbilledMicros: 2_500_000 })).toEqual([
      "Managed AI this month: $0.00, which we pay for.",
      "Managed AI used before the subscription ended, not billed yet: $2.50. It goes on a final invoice within a day, or is waived under $0.50.",
    ]);
    expect(aiText({ billed: true, monthMicros: 1_000_000, unbilledMicros: 1_000_000 })).toHaveLength(1);
  });
});

describe("positive, billing (M7 PR 2)", () => {
  it("offers an owner on Free Starter and Team at their prices, going to Stripe's Checkout", async () => {
    const { went, asked } = buying(FREE);
    const offers = within(await screen.findByRole("list", { name: "Plans to buy" })).getAllByRole("button");
    expect(offers.map((b) => b.textContent)).toEqual(["Upgrade to Starter, $39 a month", "Upgrade to Team, $99 a month"]);
    fireEvent.click(offers[1]!);
    await vi.waitFor(() => expect(went).toEqual(["https://checkout.stripe.test/team"]));
    expect(asked).toEqual(["checkout team"]);
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });

  it("shows a paying owner the renewal and Manage billing, which goes to the portal, and offers nothing to buy", async () => {
    const { went } = buying(PAYING);
    expect(await screen.findByText("Renews on February 17, 2027.")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Plans to buy" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Manage billing" }));
    await vi.waitFor(() => expect(went).toEqual(["https://billing.stripe.test/p"]));
  });

  it("says what each status means", () => {
    const at = (billing: Partial<PlanView["billing"]>) => statusText({ name: "Team", billing: { ...ON, ...billing } });
    expect(at({ status: null })).toBeNull();
    expect(at({ status: "past_due", live: true })).toMatch(/^A payment didn't go through/);
    expect(at({ status: "active", live: true, cancelAtPeriodEnd: true, periodEnd: "2027-02-17T00:00:00.000Z" })).toBe("Cancelled: Team stays through February 17, 2027, then the workspace moves to Free, with nothing deleted.");
    expect(at({ status: "active", live: true, cancelAtPeriodEnd: true })).toContain("until the period ends");
    expect(at({ status: "active", live: true })).toBeNull();
    expect(at({ status: "incomplete" })).toMatch(/^The first payment hasn't gone through/);
    expect(at({ status: "canceled" })).toMatch(/^The subscription has ended/);
    expect(priceText(3900)).toBe("$39 a month");
    expect(priceText(3950)).toBe("$39.50 a month");
  });

  it("tells of a failed payment and a comp's end in the inbox", () => {
    expect(planNoticeText("past_due:team")).toMatch(/^A payment for the workspace's plan didn't go through/);
    expect(planNoticeText("comp_end:2028-02-02:team")).toBe("The free Team plan ends after February 2, 2028, and the workspace moves to Free's limits, with nothing deleted. An owner can buy a plan in Settings, under Billing, to keep it.");
  });
});

describe("negative, billing", () => {
  it("gives admins no buttons, and a server without payments says to write to us", async () => {
    buying({ ...FREE, billing: { ...ON, canManage: false } });
    expect(await screen.findByText("Only owners change the plan.")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
    cleanup();
    show({ ...FREE, billing: BILLING_OFF });
    expect(await screen.findByText("This server doesn't take payments. Write to us and we'll change the plan.")).toBeTruthy();
  });

  it("says why going to Stripe didn't work, and lets the owner try again", async () => {
    buying(FREE, { checkout: async () => Promise.reject(new ApiError(409, "this workspace already pays: change its plan under Manage billing")) });
    fireEvent.click((await screen.findAllByRole("button"))[0]!);
    expect((await screen.findByRole("alert")).textContent).toBe("That didn't work: this workspace already pays: change its plan under Manage billing");
    expect((screen.getAllByRole("button")[0] as HTMLButtonElement).disabled).toBe(false);
    cleanup();
    buying(FREE, { checkout: async () => Promise.reject(new ApiError(0, "offline")) });
    fireEvent.click((await screen.findAllByRole("button"))[0]!);
    expect((await screen.findByRole("alert")).textContent).toBe("Paying needs a connection. Try again once you're online.");
  });

  it("can't read a comp notice it doesn't understand", () => {
    expect(planNoticeText("comp_end:soon:team")).toBe("Something about the workspace's plan needs a look.");
    expect(planNoticeText("comp_end:2028-02-02:gold")).toBe("Something about the workspace's plan needs a look.");
  });
});

describe("edge cases, billing", () => {
  it("drops ?checkout=done from the address, shows a failed re-read, and frees the buttons when the page is shown again", async () => {
    window.history.replaceState(null, "", "/plan?checkout=done");
    let fail = false;
    const { went } = buying(FREE, {
      paid: true,
      waitMs: 10,
      plan: async () => {
        if (fail) throw new ApiError(500, "down");
        fail = true;
        return FREE;
      },
    });
    await screen.findByRole("list", { name: "Plans to buy" });
    expect(window.location.search).toBe("");
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing the plan didn't work: down");
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getAllByRole("button")[0]!);
    await vi.waitFor(() => expect(went).toHaveLength(1));
    expect((screen.getAllByRole("button")[0] as HTMLButtonElement).disabled).toBe(true);
    act(() => void window.dispatchEvent(new Event("pageshow")));
    expect((screen.getAllByRole("button")[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it("back from paying, reads the plan again until it has changed, and no more", async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      const views = [FREE, FREE, PAYING];
      render(<PlanScreen workspaceName="Studio" plan={async () => views[Math.min(reads++, 2)]!} paid waitMs={100} go={() => {}} />);
      await act(async () => {});
      expect(screen.getByRole("status").textContent).toBe("Payment received. The plan changes here in a moment.");
      await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
      await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
      expect(screen.queryByRole("status")).toBeNull();
      await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
      expect(reads).toBe(3);
      cleanup();
      reads = 0;
      render(<PlanScreen workspaceName="Studio" plan={async () => (reads++, FREE)} paid waitMs={100} go={() => {}} />);
      await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
      expect(reads).toBe(PAID_READS + 1);
      expect(screen.getByRole("status").textContent).toMatch(/^Stripe hasn't told us of the payment yet/);
      cleanup();
      // Closed while still reading: no more reads.
      reads = 0;
      render(<PlanScreen workspaceName="Studio" plan={async () => (reads++, FREE)} paid waitMs={100} go={() => {}} />);
      await act(async () => void (await vi.advanceTimersByTimeAsync(150)));
      cleanup();
      const after = reads;
      await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
      expect(reads).toBe(after);
    } finally {
      vi.useRealTimers();
    }
  });

  it("warns a comped workspace that buying a smaller plan ends its comp, and offers to pay for the same one", async () => {
    buying({ ...VIEW, plan: "team", name: "Team", billing: ON });
    const items = within(await screen.findByRole("list", { name: "Plans to buy" })).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual(["Change to Starter, $39 a month Buying it ends the free Team plan at once.", "Pay for Team, $99 a month"]);
  });

  it("offers buying again after a subscription ended, with the portal for its invoices", async () => {
    buying({ ...FREE, source: "stripe", billing: { ...ON, status: "canceled", hasCustomer: true } });
    expect(await screen.findByRole("list", { name: "Plans to buy" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage billing" })).toBeTruthy();
    expect(screen.getByText(/^The subscription has ended/)).toBeTruthy();
  });
});

describe("positive, removed files (decision 0151)", () => {
  it("says how much of the storage removed files hold, and when they go", async () => {
    show({ ...VIEW, usage: { ...VIEW.usage, removedBytes: 310 * 1024 * 1024 } });
    expect((await details())["Storage"]).toBe("3.5 GB of 50 GBIncludes 310 MB of removed files. Each is deleted once it has been off every page for 30 days and page history no longer shows it (30 days on this plan). Files are checked once a day, so one just removed or put back may not count yet.");
  });
});

describe("negative, removed files (decision 0151)", () => {
  it("says nothing of them when there are none, or when an older server doesn't say", async () => {
    show(VIEW);
    expect((await details())["Storage"]).toBe("3.5 GB of 50 GB");
    expect(removedText({ ...VIEW, usage: { ...VIEW.usage, removedBytes: undefined as unknown as number } })).toBeNull();
  });
});

describe("edge cases, removed files (decision 0151)", () => {
  it("gives the days history is really kept: a year, and longer than the plan after it changed", () => {
    const one = { ...VIEW, usage: { ...VIEW.usage, removedBytes: 1 } };
    expect(removedText({ ...one, limits: { ...VIEW.limits, historyDays: 365 }, historyKeptDays: 365 })).toMatch(/^Includes 1 byte of .*\(a year on this plan\)\. Files are/);
    expect(removedText({ ...one, limits: { ...VIEW.limits, historyDays: 7 }, historyKeptDays: 365 })).toMatch(/\(a year for now, since the plan changed\)\. Files are/);
  });
});
