import { describe, expect, it } from "vitest";
import { dateLabel, localDate, pageLabel, RefStore } from "./refs.ts";

describe("positive", () => {
  it("holds pages and members, and tells subscribers of each change", () => {
    const refs = new RefStore();
    let calls = 0;
    refs.subscribe(() => calls++);
    refs.setPages([{ id: "p_1", title: "Plan", icon: "🗺️" }]);
    refs.setMembers([{ id: "u_1", name: "Ada" }]);
    expect(refs.page("p_1")?.title).toBe("Plan");
    expect(refs.member("u_1")?.name).toBe("Ada");
    expect(refs.allPages()).toHaveLength(1);
    expect(refs.allMembers()).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it("labels dates and pages for people", () => {
    expect(dateLabel("2026-11-26", "en-US")).toBe("Thu, Nov 26, 2026");
    expect(pageLabel({ id: "p", title: "Plan", icon: null })).toBe("Plan");
    expect(localDate(new Date(2026, 10, 26, 23, 59), 1)).toBe("2026-11-27");
  });
});

describe("negative", () => {
  it("shows unknown pages and impossible dates plainly", () => {
    expect(pageLabel(undefined)).toBe("Page unavailable");
    expect(dateLabel("2026-02-30")).toBe("2026-02-30");
    expect(dateLabel("tomorrow")).toBe("tomorrow");
  });

  it("stops telling a subscriber once it unsubscribes", () => {
    const refs = new RefStore();
    let calls = 0;
    const off = refs.subscribe(() => calls++);
    off();
    refs.setPages([]);
    expect(calls).toBe(0);
  });
});

describe("edge cases", () => {
  it("replaces the whole list on each set, names untitled pages, and crosses a year end", () => {
    const refs = new RefStore();
    refs.setPages([{ id: "a", title: "A", icon: null }]);
    refs.setPages([{ id: "b", title: "  ", icon: null }]);
    expect(refs.page("a")).toBeUndefined();
    expect(pageLabel(refs.page("b"))).toBe("Untitled");
    expect(localDate(new Date(2026, 11, 31), 1)).toBe("2027-01-01");
    expect(localDate(new Date(2024, 1, 28), 1)).toBe("2024-02-29");
  });
});
