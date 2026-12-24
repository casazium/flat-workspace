// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, MailStatus } from "./api.ts";
import { DISMISSED_MS, MAIL_CHECK_MS, MailNotice } from "./MailNotice.tsx";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/** How email is going, for whoever runs the server (decision 0139). */
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});
const used = (level: "near" | "held" | "reached" | null, over: object = {}): MailStatus => ({ used: { sent: 1_234, limit: 1_500, per: "month", since: "2026-11-23", fixed: false, level, holding: level === "held", ...over }, refused: null });
const REFUSED: MailStatus = { used: null, refused: { at: "2026-12-24T10:00:00.000Z", why: "the provider answered 422, code 405", since: false } };
const GOOD = used(null);
const notice = () => screen.queryByRole("region", { name: "Email from this server" });
const show = (status: MailStatus | null, refresh: () => Promise<MailStatus | null | undefined> = async () => undefined, storage?: Pick<Storage, "getItem" | "setItem">) =>
  render(<MailNotice status={status} refresh={refresh} {...(storage === undefined ? {} : { storage })} />);
const dismiss = () => fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
function open(account: Account) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], account);
  render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/p/p_a" navigate={() => {}} />);
  return waitFor(() => expect(rows.made).toHaveLength(1));
}

describe("positive", () => {
  it("says how much of the limit is used, and what that means", () => {
    const { rerender } = show(used("near"));
    expect(notice()!.textContent).toContain(`${(1_234).toLocaleString()} emails sent since ${new Date("2026-11-23").toLocaleDateString(undefined, { timeZone: "UTC" })}, of a limit of ${(1_500).toLocaleString()}.`);
    expect(notice()!.textContent).not.toMatch(/waiting|refuse/);
    rerender(<MailNotice status={used("held")} refresh={async () => undefined} />);
    expect(notice()!.textContent).toContain("Notification emails are waiting");
    rerender(<MailNotice status={used("reached", { per: "day", holding: true })} refresh={async () => undefined} />);
    expect(notice()!.textContent).toMatch(/sent today.*may refuse more.*are waiting/);
  });

  it("says a sign-in code couldn't be sent, why, and whether codes go again", () => {
    const { rerender } = show(REFUSED);
    expect(screen.getByRole("status").textContent).toMatch(/couldn't be sent on .*: the provider answered 422, code 405\. None has been sent since/);
    rerender(<MailNotice status={{ used: null, refused: { ...REFUSED.refused!, since: true } }} refresh={async () => undefined} />);
    expect(notice()!.textContent).toContain("Codes have been sent since.");
  });

  it("is over the page in the workspace of whoever runs the server", async () => {
    await open({ ...ACCOUNT, mail: used("near") });
    await waitFor(() => expect(notice()).not.toBeNull());
    expect(screen.getByRole("main").contains(notice())).toBe(true);
  });

  it("asks again while the tab stays open, and shows what changed", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(async () => REFUSED);
    show(GOOD, refresh);
    expect(notice()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(MAIL_CHECK_MS - 1));
    expect(refresh).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(notice()!.textContent).toContain("couldn't be sent");
  });
});

describe("negative", () => {
  it("is nothing when email is going well, or for anyone else", async () => {
    for (const status of [GOOD, { used: null, refused: null }]) {
      show(status);
      expect(notice()).toBeNull();
      cleanup();
    }
    await open(ACCOUNT);
    await waitFor(() => expect(screen.getByRole("main")).toBeDefined());
    expect(notice()).toBeNull();
  });

  it("keeps what it last knew when asking fails or says nothing", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn<() => Promise<MailStatus | null | undefined>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined).mockResolvedValueOnce(null);
    show(REFUSED, refresh);
    await act(() => vi.advanceTimersByTimeAsync(MAIL_CHECK_MS * 3));
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(notice()).not.toBeNull();
  });

  it("asks again when the server couldn't say at first", async () => {
    vi.useFakeTimers();
    show(null, async () => REFUSED);
    expect(notice()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(MAIL_CHECK_MS));
    expect(notice()).not.toBeNull();
  });

  it("works where even looking at the browser's storage throws", () => {
    const getter = vi.spyOn(globalThis, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    try {
      show(REFUSED);
      dismiss();
      expect(notice()).toBeNull();
      expect(getter).toHaveBeenCalled();
    } finally {
      getter.mockRestore();
    }
  });

  it("works where storage is refused or holds something else", () => {
    const refused = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } };
    show(REFUSED, undefined, refused);
    dismiss();
    expect(notice()).toBeNull();
    cleanup();
    for (const odd of ["null", "7", "not json", '{"near":"soon"}']) {
      show(used("near"), undefined, { getItem: () => odd, setItem: () => {} });
      expect(notice(), odd).not.toBeNull();
      cleanup();
    }
  });
});

describe("edge cases", () => {
  it("stays dismissed for a week, across loads, and not a moment longer", () => {
    vi.useFakeTimers({ now: new Date("2026-12-24T12:00:00Z") });
    show(used("near"));
    dismiss();
    expect(notice()).toBeNull();
    cleanup();
    vi.advanceTimersByTime(DISMISSED_MS - 1);
    show(used("near"));
    expect(notice()).toBeNull();
    cleanup();
    vi.advanceTimersByTime(1);
    show(used("near"));
    expect(notice()).not.toBeNull();
  });

  it("comes back for news: a further level, or another refused code", () => {
    const { rerender } = show({ ...used("near"), refused: REFUSED.refused });
    expect(notice()!.querySelectorAll("p")).toHaveLength(3);
    dismiss();
    rerender(<MailNotice status={{ ...used("held"), refused: REFUSED.refused }} refresh={async () => undefined} />);
    expect(notice()!.textContent).toContain("are waiting");
    expect(notice()!.textContent).not.toContain("couldn't be sent");
    dismiss();
    rerender(<MailNotice status={{ used: null, refused: { ...REFUSED.refused!, at: "2026-12-24T10:05:00.000Z" } }} refresh={async () => undefined} />);
    expect(notice()!.textContent).toContain("couldn't be sent");
  });

  it("comes back in a new day or month of the limit, whatever was dismissed before", () => {
    const { rerender } = show(used("reached", { per: "day", since: "2026-12-24", fixed: true }));
    dismiss();
    rerender(<MailNotice status={used("reached", { per: "day", since: "2026-12-25", fixed: true })} refresh={async () => undefined} />);
    expect(notice()).not.toBeNull();
    // The last 32 days move along each day, and that is no news.
    dismiss();
    rerender(<MailNotice status={used("near")} refresh={async () => undefined} />);
    dismiss();
    rerender(<MailNotice status={used("near", { since: "2026-11-24" })} refresh={async () => undefined} />);
    expect(notice()).toBeNull();
  });

  it("has a place that is read out before there's a line, and keeps the focus there once dismissed", () => {
    const { rerender } = show(GOOD);
    const place = screen.getByRole("status");
    expect(place.textContent).toBe("");
    rerender(<MailNotice status={REFUSED} refresh={async () => undefined} />);
    expect(screen.getByRole("status")).toBe(place);
    screen.getByRole("button", { name: "Dismiss" }).focus();
    dismiss();
    expect(document.activeElement).toBe(place);
  });

  it("keeps only dismissals that still count", () => {
    localStorage.setItem("mail-notice-dismissed", JSON.stringify({ "refused:old": 1, near: Date.now() }));
    show(used("held"));
    dismiss();
    expect(Object.keys(JSON.parse(localStorage.getItem("mail-notice-dismissed")!) as object).sort()).toEqual(["held", "near"]);
  });

  it("stops asking once it's gone, and drops an answer that comes too late", async () => {
    vi.useFakeTimers();
    let answer!: (s: MailStatus) => void;
    const refresh = vi.fn(() => new Promise<MailStatus>((resolve) => (answer = resolve)));
    const { unmount } = show(GOOD, refresh);
    await act(() => vi.advanceTimersByTimeAsync(MAIL_CHECK_MS));
    unmount();
    answer(REFUSED);
    await vi.advanceTimersByTimeAsync(MAIL_CHECK_MS * 3);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
