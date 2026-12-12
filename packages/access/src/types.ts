/**
 * The rows access is decided from, in the shapes the server and the client both use. Column names are
 * camelCase here; the services map them to and from SQL.
 */
export type Role = "owner" | "admin" | "member" | "guest";
/** Share levels, lowest first: read; read and comment (M5); read, comment and edit. */
export const LEVELS = ["view", "comment", "edit"] as const;
export type Level = (typeof LEVELS)[number];
/** What a person may do with a page: read it, comment on it, edit it, or nothing (it doesn't exist for them). */
export type Access = Level | "none";
/** A page is in the workspace, or in one member's Private section. */
export type Scope = "workspace" | "private";

/** What a page is (M3): a page, a database, or a row of the database that is its parent. Fixed when it is made. */
export type PageKind = "page" | "database" | "row";

export type Page = {
  readonly id: string;
  /** Absent on pages from before M3, and in tests that don't care: a plain page. */
  readonly kind?: PageKind;
  readonly workspaceId: string;
  readonly scope: Scope;
  /** The member whose Private section holds the page; null for workspace pages. */
  readonly ownerId: string | null;
  /** Who created the page; null for pages carried over from M1, which record no creator. */
  readonly createdBy: string | null;
  readonly parentId: string | null;
  readonly title: string;
  readonly icon: string | null;
  readonly sortKey: string;
  /** When the page (or the ancestor it was trashed with) went to the trash; null if it isn't there. */
  readonly trashedAt: string | null;
};

/** A share of a page, and everything under it, with one person. */
export type Share = { readonly pageId: string; readonly userId: string; readonly level: Level };

/** A membership. Removed members keep their row, so their Private pages come back if they're re-added. */
export type Member = { readonly workspaceId: string; readonly userId: string; readonly role: Role; readonly removed: boolean };

/**
 * A read-only link to a page and its subpages. The token's hash is the server's business, not this package's.
 * `createdBy` is the member accountable for it: whoever made it, or the owner or admin who kept it when its
 * maker left. A link works only while that person is a member who could make it.
 */
export type Link = { readonly id: string; readonly pageId: string; readonly workspaceId: string; readonly createdBy: string; readonly revoked: boolean };

/** A row of the derived guest table: one page one guest can see, with what their sidebar needs. */
export type GuestRow = {
  readonly userId: string;
  readonly pageId: string;
  readonly workspaceId: string;
  readonly level: Level;
  readonly title: string;
  readonly icon: string | null;
  readonly parentId: string | null;
  readonly sortKey: string;
  readonly trashedAt: string | null;
};

/** The guest row's primary key, as PowerSync sees it. */
export const guestRowId = (row: { readonly userId: string; readonly pageId: string }): string => `${row.userId}:${row.pageId}`;

/** The scope key: the workspace for shared pages, the owner for Private ones. Teamspaces become a third kind later. */
export const scopeId = (page: Page): string => (page.scope === "private" ? page.ownerId : null) ?? page.workspaceId;
