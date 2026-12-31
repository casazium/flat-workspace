# 0102: ws 8.23 in our PowerSync image

- Status: superseded by [0200](0200-powersync-1-32-4.md): PowerSync 1.32.4 has ws 8.23.4, so nothing is replaced any more
- Date: 2026-12-18
- Evidence: `deploy/staging/Dockerfile` (target `powersync`); `.trivyignore.yaml`, which no longer allows the advisory.
- Plan: [tasks](../tasks.md) ("PowerSync past ws 8.22"); [the security review](../security-review.md).

## Context

- **PowerSync's sync WebSocket runs on ws 8.22.0.** Before 8.23.0, a peer that sends pings and stops reading makes ws queue pongs with no bound until the process runs out of memory (CVE-2026-140009, GHSA-37g9-w4hg-h9qr).
- **Anyone can reach it.** PowerSync accepts the WebSocket upgrade on any path before a client signs in, and Caddy passes `/powersync/*`, upgrades included, to it. Our own client syncs over HTTP, but that doesn't close the socket to others.
- **No PowerSync release has the fix.** 1.31.1, the newest release, and 1.32.2-next, the newest pre-release, both ship ws 8.22.0. The exception that allowed it lapses on 2027-01-31.
- **We tried it.** One connection sending pings it never read took the 1.29.1 image from 134 to 404 MiB, and the memory stayed held. With ws 8.23.2 in its place, memory stayed at 134 MiB: ws stops reading from such a peer. Ordinary clients get pongs and compression as before. The end-to-end tests that sync rows passed against the patched image.

## Decision

- **The `powersync` image replaces ws 8.22.0 with 8.23.2 at build time.** It is fetched from the npm registry and checked against the registry's SHA-512. It goes into the same directory, so every package that loaded ws 8.22.0 now loads 8.23.2. 8.23.2 is a patch release that had been out nine days; 8.23.3 and 8.23.4 were two days and a few hours old. ws is MIT-licensed and has no dependencies.
- **Now 8.23.4 (2026-12-31),** which fixes GHSA-25qv-j4h4-x525 and GHSA-8862-65x6-997w, and had been out twelve days.
- **The build checks before and after.** It fails unless ws 8.22.0 is where it was, so a newer PowerSync base gets looked at rather than patched blind. It also fails unless PowerSync's `rsocket-router`, the package that uses ws, then loads ws 8.23.2 and finds its WebSocket server in it.
- **The Trivy exception for the advisory is removed,** so CI's image scan fails if the replacement stops working.
- **The build needs the npm registry,** as CI and Coolify builds already reach it; a build host that blocks it fails at the download.
- **Local development and CI's end-to-end PowerSync** still use the upstream image (`spikes/row-sync`), which listens on localhost only.

## Consequences

- When a PowerSync release ships ws 8.23 or later, take the step out and move the base image to that release. Until then, the build's first check stops a base-image bump that moves ws.
- A new ws advisory in the 8.23 line means changing the pinned version and its checksum here.
