import { describe, expect, it } from "vitest";
import { fixture, member, MEMBERS, page, PAGES, priv } from "./fixture.ts";
import { linkAccess } from "./links.ts";
import type { Link, Page } from "./types.ts";
import { makeWorld, viewOf } from "./view.ts";

const world = fixture();
const view = viewOf(world);
const L1 = world.links.get("L1")!;
// Worlds for these tests need members: a link works only while its creator is one who can make links.
const withPages = (pages: readonly Page[], members = MEMBERS) => viewOf(makeWorld({ pages, members }));
const linkTo = (pageId: string, extra: Partial<Link> = {}): Link => ({ id: "L", pageId, workspaceId: "w1", createdBy: "member", revoked: false, ...extra });

describe("positive", () => {
  it("gives view on the linked page and its subpages", () => {
    expect(linkAccess(view, L1, "b")).toBe("view");
    expect(linkAccess(view, L1, "c")).toBe("view");
  });
});

describe("negative", () => {
  it("gives nothing above or beside the linked page", () => {
    expect(linkAccess(view, L1, "a")).toBe("none");
    expect(linkAccess(view, L1, "d")).toBe("none");
  });

  it("gives nothing for an unknown, revoked or switched-off link", () => {
    expect(linkAccess(view, undefined, "b")).toBe("none");
    expect(linkAccess(view, world.links.get("L2"), "d")).toBe("none");
    expect(linkAccess(viewOf(fixture({ linksOff: ["w1"] })), L1, "b")).toBe("none");
  });

  it("gives nothing once the linked page or the target is in the trash", () => {
    const trashed = (id: string) => withPages(PAGES.map((p) => (p.id === id ? { ...p, trashedAt: "t" } : p)));
    expect(linkAccess(trashed("d"), L1, "c")).toBe("view");
    expect(linkAccess(trashed("b"), L1, "c")).toBe("none");
    expect(linkAccess(trashed("c"), L1, "c")).toBe("none");
  });

  it("gives nothing on Private pages, even if a link points at one", () => {
    expect(linkAccess(view, linkTo("mine"), "mine2")).toBe("none");
    const mixed = withPages([page("top", null), priv("under", "top", "member")]);
    expect(linkAccess(mixed, linkTo("top"), "top")).toBe("view");
    expect(linkAccess(mixed, linkTo("top"), "under")).toBe("none");
  });

  it("gives nothing for a deleted page, or a page in another workspace", () => {
    expect(linkAccess(view, linkTo("deleted"), "deleted")).toBe("none");
    expect(linkAccess(view, L1, "z")).toBe("none");
    expect(linkAccess(view, linkTo("b", { workspaceId: "w2" }), "b")).toBe("none");
  });
});

describe("edge cases", () => {
  it("follows the page tree as it is now: a page moved out from under the link loses it", () => {
    const moved = withPages(PAGES.map((p) => (p.id === "c" ? { ...p, parentId: "d" } : p)));
    expect(linkAccess(moved, L1, "c")).toBe("none");
    expect(linkAccess(moved, L1, "b")).toBe("view");
  });

  it("gives nothing once its creator is no longer a member who can make links, even if the server missed revoking it", () => {
    const without = (members: typeof MEMBERS) => withPages(PAGES, members);
    expect(linkAccess(without(MEMBERS.filter((m) => m.userId !== "member")), L1, "b")).toBe("none");
    expect(linkAccess(without(MEMBERS.map((m) => (m.userId === "member" && m.workspaceId === "w1" ? { ...m, removed: true } : m))), L1, "b")).toBe("none");
    expect(linkAccess(without(MEMBERS.map((m) => (m.userId === "member" ? member("member", "guest") : m))), L1, "b")).toBe("none");
  });

  it("works again only when re-owned by a member who can make links", () => {
    const left = withPages(PAGES, MEMBERS.filter((m) => m.userId !== "member"));
    expect(linkAccess(left, { ...L1, createdBy: "admin" }, "b")).toBe("view");
    expect(linkAccess(left, { ...L1, createdBy: "g1" }, "b")).toBe("none");
  });

  it("gives nothing for a target that doesn't exist under a valid link", () => {
    expect(linkAccess(view, L1, "nope")).toBe("none");
  });
});
