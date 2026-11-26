# 0015: Staging on one VPS with Docker Compose and Caddy

- Status: accepted (hosting chosen by the product owner, 2026-11-26)
- Date: 2026-11-26
- Evidence: [deploy/staging](../../deploy/staging/README.md), [M1 plan](../design/m1-editor.md) step 6

## Context

Partners need a staging copy of M1 they can reach by invite link. It runs the web app, `apps/server`, `apps/sync` and Postgres, and gives decision 0007's page-load measurement real hardware. The web app's Content-Security-Policy allows connections to its own origin only, and the session cookie is first-party, so `/api` and the `/sync` websocket must share the app's HTTPS origin.

## Options

| Option | For | Against |
| --- | --- | --- |
| **One VPS: Docker Compose and Caddy** | One origin with two proxy rules; automatic HTTPS; cheap; real, fixed hardware for measurements; the same files run on a laptop | We patch the host and back up Postgres ourselves |
| Fly.io | Managed containers, HTTPS and websockets | One origin needs an extra proxy app; Postgres on Fly is still ours to run |
| Render | Managed services and Postgres | One origin needs an extra proxy service; costs more for always-on services |

## Decision

One small Linux VM running `deploy/staging/docker-compose.yml`:
- Postgres 17.6;
- one Node 24 image of the workspace, running `apps/sync` and `apps/server`;
- Caddy 2.10, serving the built web app and proxying `/api` and `/sync`.

The images are infrastructure, not code dependencies: Caddy is Apache-2.0, Postgres is under the PostgreSQL license, and Node is MIT.

## Consequences

- Staging data is disposable: partners must not put real data in it. The README says how to reset it.
- Production hosting is a separate decision, made when there is real data to protect.
- Revisit if staging needs more than one host, or when production hosting is decided.
