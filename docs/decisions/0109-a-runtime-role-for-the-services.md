# 0109: A runtime role for the services

Status: accepted, 20 December 2026

## Context

apps/server, apps/sync, PowerSync's setup and the backups all connected to Postgres as `app`, the role the official image makes as `POSTGRES_USER`. That role is a superuser. A flaw in either service that let someone run SQL would then reach past the product's data: to programs and files on the database server, its environment, and other databases.

## Decision

The server and sync connect as `app_runtime` (`packages/db/src/runtime.ts`). That role:

- may connect and make temporary tables;
- may read and write every table, sequence and function in `app`, `auth`, `meta` and `page_bodies`;
- may only read `meta.migration`: only migrations write it;
- may run `pg_ls_waldir()`, which the backup watch uses to read the write-ahead log's size, rather than all of `pg_monitor`;
- is not a superuser, can't make roles or databases, doesn't replicate or bypass row security, and inherits nothing;
- can't create, alter, drop or truncate tables, run `COPY ... PROGRAM`, or read server files.

A one-shot `db-setup` service (`node packages/db/src/bin.ts runtime`) runs as the owner on every start:

1. It migrates.
2. It makes the role or sets its password, from `APP_RUNTIME_PASSWORD`, which it requires. This happens in a transaction that keeps the statement out of the server's log.
3. It gives the role its rights again, so a table a migration adds is covered. Default privileges also cover tables the owner makes later.

The server and sync start only after `db-setup` succeeds, and no longer migrate (`SERVER_MIGRATE` and `SYNC_MIGRATE` are `false`). `db-setup` is separate from `powersync-setup`, so a problem readying PowerSync still takes down only row sync.

PowerSync's own roles are unchanged. The owner role is still used by both setups and by the backups, which dump and restore everything.

## Consequences

- Coolify generates the new password (`SERVICE_PASSWORD_64_APPRUNTIME`). The plain staging stack needs `APP_RUNTIME_PASSWORD` in `.env`, and `docker compose` refuses to start without it.
- If `db-setup` fails, the server and sync don't start. Its logs say why.
- A migration that adds a schema must also add it to `RUNTIME_SCHEMAS`. A test fails until it does.
- Admin commands run with `docker compose exec server …` use the same role, which is enough for all of them.
- The server and sync test suites were run once with every test connecting as this role. Only tests that break the schema on purpose (dropping, renaming or truncating tables, adding triggers) needed more, along with the PowerSync tests that can't run locally.
- Tests still connect as the owner, since they set up and break things the services can't.
- A restore from a dump recreates the role without a password; `db-setup` sets it again before the services start ([restore.md](../../deploy/restore.md), step 4).
