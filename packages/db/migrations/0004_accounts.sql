-- M2 accounts (docs/design/m2-sync.md, "Accounts and tokens"; M2 PR 5a). Two parts:
--
-- 1. Better Auth's tables in their own schema, as Better Auth 1.7.29 generates them for apps/server's configuration
--    (src/better-auth.ts) with getMigrations' compileMigrations(). Committed as generated; apps/server's schema test
--    fails if Better Auth would change anything. Column names are Better Auth's.
-- 2. Ours: the name others see, memberships, roles on invites, pending invite redemptions and code-request counts.
--    M1's member and session tables stay, unused by accounts, until the cleanup PR (13).

create schema if not exists "auth";

create table "auth"."user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" boolean not null, "image" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "auth"."session" ("id" text not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" text not null references "auth"."user" ("id") on delete cascade);

create table "auth"."account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "auth"."user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null);

create table "auth"."verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "auth"."rate_limit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);

create index "session_userId_idx" on "auth"."session" ("userId");

create index "account_userId_idx" on "auth"."account" ("userId");

create index "verification_identifier_idx" on "auth"."verification" ("identifier");

-- The name others see. Synced member lists carry this, never the account's email.
CREATE TABLE app.profile (
  user_id    text PRIMARY KEY REFERENCES auth."user" (id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 100),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A membership. Removal keeps the row (removed_at), so a re-added member gets their Private pages back.
CREATE TABLE app.workspace_member (
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'guest')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  removed_at   timestamptz,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_member_user ON app.workspace_member (user_id) WHERE removed_at IS NULL;

-- An invite with a role is an account invite; one without is M1's, until 5b moves the web app to accounts.
ALTER TABLE app.invite
  ADD COLUMN role text CHECK (role IN ('owner', 'admin', 'member', 'guest')),
  ADD COLUMN created_by text REFERENCES auth."user" (id) ON DELETE SET NULL;

-- A pending redemption: its secret is in a short-lived httpOnly cookie, and while it is pending an account may be made.
CREATE TABLE app.invite_redemption (
  secret_hash text PRIMARY KEY CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  invite_id   text NOT NULL REFERENCES app.invite (id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invite_redemption_invite ON app.invite_redemption (invite_id);

-- Code requests per address, for the hourly limit. Only a SHA-256 of the lower-cased address is kept, for an hour.
CREATE TABLE app.code_request (
  email_hash   text NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  requested_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX code_request_email ON app.code_request (email_hash, requested_at);
