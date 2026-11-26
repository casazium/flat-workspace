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

## Update: Coolify (2026-11-26)

The product owner already runs Coolify on VPSs for other apps, so staging can go there instead of a new VM. [deploy/coolify](../../deploy/coolify/README.md) has a compose file with the same images:
- Coolify's proxy serves the domain over HTTPS, and our Caddy listens on plain HTTP inside;
- no host ports are published;
- the database password and token secret are Coolify-generated values;
- `PUBLIC_URL` is required.

It was checked locally, run the way Coolify runs it: from the repo root, with its generated variables supplied by hand. All four services passed their health checks. Invite and seed worked through the containers, sign-in through the web service, and a seeded page opened over the `/sync` WebSocket. Still to check on the real server: that Coolify's proxy passes the `/sync` WebSocket through.

`deploy/staging` stays as the option for a plain VM.

## Consequences

- Staging data is disposable: partners must not put real data in it. The README says how to reset it.
- Production hosting is a separate decision, made when there is real data to protect.
- Revisit if staging needs more than one host, or when production hosting is decided.
