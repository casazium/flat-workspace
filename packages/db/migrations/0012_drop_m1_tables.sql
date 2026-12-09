-- The end of M1's sign-in (docs/design/m2-sync.md, PR 13; M2 PR 13c). Since 13a nothing signs in with M1's sessions
-- or invites, and since 13b devices read M1's members from app.legacy_member.

-- 1. Any member 0011's copy missed is copied now, so dropping app.member can lose no name a mention shows. Nothing has
--    written app.member since 13a; this only makes the drop safe whatever happened in between.
INSERT INTO app.legacy_member (id, workspace_id, name, created_at)
  SELECT id, workspace_id, name, created_at FROM app.member
  ON CONFLICT (id) DO NOTHING;

-- 2. PowerSync replicates the publication's tables, so app.member leaves it before the table goes. Dropping a table
--    would take it out anyway; saying so keeps the order plain. Guarded, as a deployment's publication is its own.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'powersync' AND schemaname = 'app' AND tablename = 'member') THEN
    ALTER PUBLICATION powersync DROP TABLE app.member;
  END IF;
END $$;

-- 3. M1's sessions, then its members (sessions reference them).
DROP TABLE app.session;
DROP TABLE app.member;

-- 4. M1's invites had no role, and sign-in has refused them since 13a. They go, with any pending redemption of one, and
--    every invite has a role from now on.
DELETE FROM app.invite WHERE role IS NULL;
ALTER TABLE app.invite ALTER COLUMN role SET NOT NULL;
