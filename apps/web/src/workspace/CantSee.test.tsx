// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ShareRow } from "../rows/queries.ts";
import { CantSee, useShares, whyNotTold, type Audience } from "./CantSee.tsx";

afterEach(cleanup);
const member = (userId: string, role: "owner" | "member" | "guest") => ({ id: `${userId}:w`, userId, name: userId, role });
const base: Audience = { me: "ann", members: [member("ann", "owner"), member("ben", "member"), member("gus", "guest"), member("gia", "guest")], private: false, row: false, shares: [{ userId: "gia" }] };
const nameOf = (id: string) => ({ gus: "Gus", gia: "Gia" })[id];

describe("positive", () => {
  it("names the people a page doesn't reach, with Share where there is one", () => {
    const pressed: string[] = [];
    render(<CantSee mentioned={["gus", "ben"].map((userId) => ({ userId, inComment: false }))} audience={base} nameOf={nameOf} onShare={() => pressed.push("share")} onDismiss={() => pressed.push("dismiss")} />);
    expect(screen.getByRole("status").textContent).toContain("Gus can't see this page, so they aren't told you mentioned them.");
    expect(screen.getByRole("status").textContent).not.toContain("Ben");
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(pressed).toEqual(["share", "dismiss"]);
  });

  it("knows who is told: members of a workspace page, and guests it is shared with", () => {
    expect([whyNotTold(base, "ben", false), whyNotTold(base, "gia", true), whyNotTold(base, "ann", false)]).toEqual([null, null, null]);
  });

  it("follows the page's shares as they change", async () => {
    let shares = [{ userId: "gia" }] as ShareRow[];
    const listeners = new Set<() => void>();
    const source = { shares: async () => shares, onChange: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)) };
    const { result, unmount } = renderHook(() => useShares(source, "p_1"));
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toHaveLength(1));
    shares = [];
    act(() => listeners.forEach((l) => l()));
    await waitFor(() => expect(result.current).toHaveLength(0));
    unmount();
    expect(listeners.size).toBe(0);
  });
});

describe("negative", () => {
  it("says why someone isn't told: a guest without the page, a Private page, one who left, comments on a row", () => {
    expect(whyNotTold(base, "gus", false)).toBe("page");
    expect(whyNotTold({ ...base, private: true }, "ben", false)).toBe("page");
    expect(whyNotTold(base, "zed", false)).toBe("gone");
    expect([whyNotTold({ ...base, row: true }, "gia", true), whyNotTold({ ...base, row: true }, "gia", false)]).toEqual(["comments", null]);
  });

  it("shows nothing when everyone is told, and no Share that wouldn't help", () => {
    const { container, rerender } = render(<CantSee mentioned={[{ userId: "ben", inComment: false }]} audience={base} nameOf={nameOf} onDismiss={() => {}} />);
    expect(container.innerHTML).toBe("");
    rerender(<CantSee mentioned={[{ userId: "zed", inComment: false }]} audience={base} nameOf={nameOf} onShare={() => {}} onDismiss={() => {}} />);
    expect(screen.getByRole("status").textContent).toContain("Someone you mentioned isn't in the workspace any more");
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    rerender(<CantSee mentioned={[{ userId: "gus", inComment: false }]} audience={base} nameOf={nameOf} onDismiss={() => {}} />);
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
  });
});

describe("edge cases", () => {
  it("doesn't warn before it knows the shares, or of a guest's mentions, or after a failed read", async () => {
    expect(whyNotTold({ ...base, shares: null }, "gus", false)).toBeNull();
    expect(renderHook(() => useShares(null, "p_1")).result.current).toBeNull();
    const broken = { shares: () => Promise.reject(new Error("closed")), onChange: () => () => {} };
    const { result } = renderHook(() => useShares(broken, "p_1"));
    await act(async () => {});
    expect(result.current).toBeNull();
  });
});
