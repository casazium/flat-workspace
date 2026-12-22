import { describe, expect, it } from "vitest";
import { member, MEMBERS } from "./fixture.ts";
import { canInvite, may, ROLE_TABLE, ROLES, roleChange, visibleMembers, type Capability } from "./roles.ts";
import type { Member } from "./types.ts";

const w1 = MEMBERS.filter((m) => m.workspaceId === "w1");
const ids = (ms: readonly Member[]) => ms.map((m) => m.userId).sort();

describe("positive", () => {
  it("gives owners everything, admins all but owners and deleting the workspace, members page work, guests nothing", () => {
    const all = [...ROLE_TABLE.owner];
    expect(all).toHaveLength(16);
    expect(all.filter((c) => !may("admin", c))).toEqual(["manageOwners", "deleteWorkspace"]);
    expect(all.filter((c) => may("member", c))).toEqual(["editWorkspacePages", "createTopLevel", "privateSection", "share", "createLink", "useAi", "makeTokens"]);
    // AI is used by members and up, and managed by owners and admins (M6).
    expect(ROLES.filter((r) => may(r, "manageAi"))).toEqual(["owner", "admin"]);
    expect(ROLES.filter((r) => may(r, "useAi"))).toEqual(["owner", "admin", "member"]);
    // API tokens: made by members and up, seen and revoked for everyone by owners and admins (M6 PR 3a).
    expect(ROLES.filter((r) => may(r, "makeTokens"))).toEqual(["owner", "admin", "member"]);
    expect(ROLES.filter((r) => may(r, "manageTokens"))).toEqual(["owner", "admin"]);
    expect(all.filter((c) => may("guest", c))).toEqual([]);
    expect(ROLES).toEqual(["owner", "admin", "member", "guest"]);
  });

  it("lets owners invite any role and admins any role but owner", () => {
    for (const role of ROLES) expect(canInvite("owner", role)).toBe(true);
    expect(ROLES.filter((r) => canInvite("admin", r))).toEqual(["admin", "member", "guest"]);
  });

  it("lets owners and admins change members, owners change owners, and anyone leave", () => {
    expect(roleChange(w1, "admin", "member", "guest")).toEqual({ ok: true });
    expect(roleChange(w1, "admin", "g1", "admin")).toEqual({ ok: true });
    expect(roleChange(w1, "admin", "member", null)).toEqual({ ok: true });
    expect(roleChange(w1, "owner", "admin", "owner")).toEqual({ ok: true });
    expect(roleChange(w1, "g1", "g1", null)).toEqual({ ok: true });
    expect(roleChange(w1, "owner", "newcomer", "member")).toEqual({ ok: true });
  });

  it("shows guests the non-guests and themselves, and everyone else the whole list", () => {
    expect(ids(visibleMembers(w1, "g1"))).toEqual(["admin", "g1", "member", "owner"]);
    expect(ids(visibleMembers(w1, "member"))).toEqual(["admin", "g1", "g2", "member", "owner"]);
  });
});

describe("negative", () => {
  it("refuses members and guests changing anyone else", () => {
    expect(roleChange(w1, "member", "g1", "member")).toMatchObject({ ok: false, code: "forbidden" });
    expect(roleChange(w1, "g1", "g2", null)).toMatchObject({ ok: false, code: "forbidden" });
    expect(roleChange(w1, "member", "member", "admin")).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("refuses admins touching owners or making one", () => {
    expect(roleChange(w1, "admin", "owner", "member")).toMatchObject({ ok: false, code: "forbidden", reason: "only owners change owners" });
    expect(roleChange(w1, "admin", "owner", null)).toMatchObject({ ok: false, code: "forbidden" });
    expect(roleChange(w1, "admin", "admin", "owner")).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("refuses the last owner leaving or stepping down", () => {
    expect(roleChange(w1, "owner", "owner", null)).toMatchObject({ ok: false, code: "last_owner" });
    expect(roleChange(w1, "owner", "owner", "admin")).toMatchObject({ ok: false, code: "last_owner" });
  });

  it("treats strangers and removed members as not found, and shows them nothing", () => {
    expect(roleChange(w1, "stranger", "member", null)).toMatchObject({ ok: false, code: "not_found" });
    expect(roleChange(w1, "gone", "member", null)).toMatchObject({ ok: false, code: "not_found" });
    expect(roleChange(w1, "owner", "gone", null)).toMatchObject({ ok: false, code: "not_found" });
    expect(visibleMembers(w1, "gone")).toEqual([]);
    expect(visibleMembers(w1, "stranger")).toEqual([]);
  });

  it("gives no capability to someone with no role, and no invites to members or guests", () => {
    for (const c of ROLE_TABLE.owner) expect(may(undefined, c as Capability)).toBe(false);
    for (const role of ROLES) {
      expect(canInvite("member", role)).toBe(false);
      expect(canInvite("guest", role)).toBe(false);
      expect(canInvite(undefined, role)).toBe(false);
    }
  });
});

describe("edge cases", () => {
  it("lets an owner step down or leave once another owner exists", () => {
    const two = [...w1, member("owner2", "owner")];
    expect(roleChange(two, "owner", "owner", null)).toEqual({ ok: true });
    expect(roleChange(two, "owner", "owner2", "member")).toEqual({ ok: true });
  });

  it("allows changes in a workspace with no owner yet, as M1's carry-overs are", () => {
    const ownerless = [member("admin", "admin"), member("m", "member")];
    expect(roleChange(ownerless, "admin", "m", null)).toEqual({ ok: true });
    expect(roleChange(ownerless, "admin", "admin", null)).toEqual({ ok: true });
  });

  it("accepts setting a role to what it already is, even from someone who couldn't change it", () => {
    expect(roleChange(w1, "admin", "owner", "owner")).toEqual({ ok: true });
  });

  it("re-adding a removed member is an add, and a removed owner doesn't count as one", () => {
    expect(roleChange(w1, "admin", "gone", "member")).toEqual({ ok: true });
    const lapsed = [member("owner", "owner", "w1", true), member("admin", "admin")];
    expect(roleChange(lapsed, "admin", "admin", null)).toEqual({ ok: true });
  });

  it("shows a guest alone in a workspace only themselves, and an empty workspace nothing", () => {
    expect(ids(visibleMembers([member("g", "guest"), member("h", "guest")], "g"))).toEqual(["g"]);
    expect(visibleMembers([], "anyone")).toEqual([]);
  });
});
