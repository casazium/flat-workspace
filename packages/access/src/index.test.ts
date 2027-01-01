import { describe, expect, it } from "vitest";
import * as access from "./index.ts";

describe("positive", () => {
  it("exports the rules the services call", () => {
    for (const name of ["authorize", "applyChange", "affectedPages", "pageAccess", "bodyAccess", "linkAccess", "guestRowsFor", "guestUpdate", "roleChange", "visibleMembers", "canInvite", "viewOf", "oracleGuestRows"]) {
      expect(typeof (access as Record<string, unknown>)[name], name).toBe("function");
    }
    expect(access.MAX_GUEST_ROWS_PER_CHANGE).toBe(20_000);
    expect(access.MAX_PAGES_PER_GUEST).toBe(10_000);
    expect(access.MAX_DATABASES_PER_GUEST).toBe(200);
    expect(access.MAX_RELATIONS_PER_GUEST).toBe(1_000);
    expect(access.MAX_WORKSPACES_PER_USER).toBe(500);
  });
});

describe("negative", () => {
  it("doesn't export the test fixture", () => {
    expect("fixture" in access).toBe(false);
    expect("PAGES" in access).toBe(false);
  });
});

describe("edge cases", () => {
  it("decides on an empty world without throwing", () => {
    const view = access.viewOf(access.makeWorld());
    expect(access.pageAccess(view, "anyone", "anything")).toBe("none");
    expect(access.authorize(view, "anyone", { kind: "setLinks", workspaceId: "w", enabled: true })).toMatchObject({ ok: false, code: "not_found" });
  });
});
