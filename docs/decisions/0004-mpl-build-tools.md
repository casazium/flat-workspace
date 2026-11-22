# 0004: lightningcss (MPL-2.0) as a build-time tool

- Status: accepted, pending counsel's week-0 license review
- Date: 2026-11-22

## Context

Vite 8, used by the Spike A benchmark app and planned for `apps/web`, depends on `lightningcss` and one native binary package per platform (`lightningcss-darwin-arm64`, `lightningcss-linux-x64-gnu`, …). They are licensed MPL-2.0, which CLAUDE.md puts under manual review.

## Analysis

- MPL-2.0 is file-level copyleft: it requires sharing changes to MPL-licensed files we distribute. It places no obligations on our own code.
- lightningcss runs only at build time to transform CSS. Its code is not bundled into what we ship to users.
- We use it unmodified.

## Options

| Option | For | Against |
| --- | --- | --- |
| Accept as a build-time dependency | Keeps current Vite; no product exposure | One more exception to track |
| Pin Vite 7 | Avoids the question for now | Older toolchain; the same question returns on upgrade |

## Decision

Accept `lightningcss` and its platform packages as build-time dependencies, used unmodified. `tools/license-audit/exceptions.json` covers them with the prefix `lightningcss*`.

At the same time, the audit was tightened: an exception now covers only licenses under review (MPL, LGPL). Denied licenses and blocked packages can never be excepted.

## Revisit if

- lightningcss code would ship in the product bundle, or we would need to modify it.
- Counsel's week-0 review advises otherwise.
