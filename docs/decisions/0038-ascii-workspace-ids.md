# 0038: Workspace ids are printable ASCII

- Status: accepted
- Date: 2026-12-09
- Evidence: `apps/server/src/invites.ts` (`WORKSPACE_ID`), `apps/server/src/app.ts`, `packages/db/migrations/0010_ascii_workspace_ids.sql`

## Context

Every route scoped to a workspace names it in the `x-workspace-id` header ([decision 0037](0037-remove-m1-sign-in.md)). Browsers refuse to send a header value with characters outside Latin-1, and Node reads each byte of a header as one Latin-1 character, so an id like `w_café` arrives as `w_cafÃ©`. Workspace ids were allowed to be any 1 to 200 characters without whitespace, so `admin invite` could make a workspace that no browser could open. Found while testing 13a.

## Decision

1. **A workspace id is 1 to 200 printable ASCII characters, `!` to `~`, so no spaces.** `ensureWorkspace` (and so `admin invite`) refuses anything else before writing, and the API answers a header outside it with the same 400 as any malformed workspace header.
2. **The database holds the rule too**, as `workspace_id_ascii` on `app.workspace`, added `NOT VALID`: every new or changed row must follow it, and a workspace made before it keeps its id. Such a workspace could never be opened in a browser, so it can still be read and deleted but not changed; its switch for links can't be flipped. An operator who has one deletes it or remakes it with a new id.
3. **Other ids are unchanged.** Page, user and link ids never travel in a header, and the device makes them from base64url.

## Consequences

- `admin invite` names the rule when it refuses an id.
- No existing deployment is known to have a workspace with such an id; the migration doesn't need one to be fixed first.
