import type { Member, Page, Role, Scope, Share } from "./types.ts";
import { makeWorld, type World } from "./view.ts";

/**
 * A small workspace for the example tests, written in-house:
 *
 *   w1: a ─ b ─ c        shares: a→g2 view, b→g1 view, c→g1 edit, d→member edit (no effect on members)
 *       d
 *       mine ─ mine2     (Private, member's)
 *       theirs           (Private, admin's)
 *   w2: z                g1 is a member here, and z is shared with them (no guest rows: they aren't a guest in w2)
 *
 * Members of w1: owner, admin, member, guests g1 and g2, and `gone`, a removed member. Pages are created
 * by `member` unless noted: d by admin, z by owner, Private pages by their owners. L1 is a live link to b
 * by member; L2, to d, is revoked.
 */
export const page = (id: string, parentId: string | null, extra: Partial<Page> = {}): Page => ({
  id,
  workspaceId: "w1",
  scope: "workspace",
  ownerId: null,
  createdBy: "member",
  parentId,
  title: `Title ${id}`,
  icon: null,
  sortKey: id,
  trashedAt: null,
  ...extra,
});

export const priv = (id: string, parentId: string | null, ownerId: string): Page => page(id, parentId, { scope: "private" satisfies Scope, ownerId, createdBy: ownerId });

export const member = (userId: string, role: Role, workspaceId = "w1", removed = false): Member => ({ workspaceId, userId, role, removed });

export const MEMBERS: readonly Member[] = [
  member("owner", "owner"),
  member("admin", "admin"),
  member("member", "member"),
  member("g1", "guest"),
  member("g2", "guest"),
  member("gone", "member", "w1", true),
  member("owner", "owner", "w2"),
  member("g1", "member", "w2"),
];

export const PAGES: readonly Page[] = [
  page("a", null),
  page("b", "a"),
  page("c", "b"),
  page("d", null, { createdBy: "admin" }),
  priv("mine", null, "member"),
  priv("mine2", "mine", "member"),
  priv("theirs", null, "admin"),
  page("z", null, { workspaceId: "w2", createdBy: "owner" }),
];

export const SHARES: readonly Share[] = [
  { pageId: "a", userId: "g2", level: "view" },
  { pageId: "b", userId: "g1", level: "view" },
  { pageId: "c", userId: "g1", level: "edit" },
  { pageId: "d", userId: "member", level: "edit" },
  { pageId: "z", userId: "g1", level: "edit" },
];

export const fixture = (extra: { linksOff?: readonly string[] } = {}): World =>
  makeWorld({
    pages: PAGES,
    shares: SHARES,
    members: MEMBERS,
    links: [
      { id: "L1", pageId: "b", workspaceId: "w1", createdBy: "member", revoked: false },
      { id: "L2", pageId: "d", workspaceId: "w1", createdBy: "member", revoked: true },
    ],
    linksOff: extra.linksOff ?? [],
  });
