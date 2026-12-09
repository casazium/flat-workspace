# 0040: M1's members, sessions and invites dropped

- Status: accepted
- Date: 2026-12-09
- Evidence: `packages/db/migrations/0012_drop_m1_tables.sql`, `packages/db/src/m1-tables.test.ts`, `deploy/staging/README.md` ("Move a host from M1's sign-in to accounts")

## Context

Since 13a ([decision 0037](0037-remove-m1-sign-in.md)) nothing signs in with M1's sessions or invites, and since 13b ([decision 0039](0039-legacy-members.md)) devices read M1's members from `app.legacy_member`. `app.member` and `app.session` were still in the database, `app.member` still in PowerSync's publication, and M1's role-less invites still in `app.invite`, refused at sign-in only by a check in the query.

## Decision

1. **Migration 0012 copies any M1 member 0011 missed** into `app.legacy_member` before dropping anything. An existing row, and any link an operator made, is left alone. Nothing should have written `app.member` since 13a; the copy makes the drop safe whatever happened in between.
2. **`app.member` leaves PowerSync's publication explicitly**, then `app.session` and `app.member` are dropped. The publication step is guarded, so a deployment whose publication no longer lists the table still migrates.
3. **M1's role-less invites are deleted**, whether live, used up, expired or revoked, and their pending redemptions go with them. `app.invite.role` becomes `NOT NULL`, so sign-in's query no longer checks for a role.
4. **A host that ran M1 moves once**, by the steps in the staging README, which Coolify's README points to:
   1. partners open the app online first;
   2. sign-in is set up;
   3. the update applies the migrations;
   4. partners are invited again;
   5. each M1 member is linked to their new account.

## Consequences

- The migration runs in one transaction: a failure leaves M1's tables as they were.
- M1's invite links and sessions can't be used again, even by restoring rows: their tables and the role-less form are gone.
- 13d remains: deleting other users' page copies from a device on first sign-in.
