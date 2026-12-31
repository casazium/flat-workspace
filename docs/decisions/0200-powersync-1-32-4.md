# 0200: PowerSync 1.32.4

- Status: accepted
- Date: 2026-12-31
- Supersedes: [0102](0102-ws-in-powersync.md). Updates [0018](0018-m2-dependencies-and-providers.md), "The PowerSync service".
- Evidence: `deploy/staging/Dockerfile` (target `powersync`); `tools/advisories/src/powersync-pins.test.ts`; `apps/server/src/powersync*.test.ts` and `compaction.test.ts`; `spikes/row-sync`

## Context

We ran 1.29.1. 1.32.4 came out on 2026-12-24 and has two things we want:

- **A fix for joins in the sync rules** ([GHSA-p587-8wpc-h8pp](https://github.com/powersync-ja/powersync-service/security/advisories/GHSA-p587-8wpc-h8pp)). A stream that compares one row of a join with several values at once could mix values from different rows, and send more than its query says. **Ours don't do this:** every query looks up one value at a time, and PowerSync's own config checker finds nothing in `powersync/sync-config.yaml`, while it does find the advisory's example. A stream added later could have.
- **ws 8.23.4,** the version we were putting in its place by hand.

## Decision

- **PowerSync is 1.32.4 everywhere:** the deployed image, pinned by digest, and the compose file that development, the tests and CI use. Both name it by version and digest, and a test fails if they differ.
- **Nothing is replaced in the image.** The build still fails if the package that uses ws would load one older than 8.23.4.
- **PowerSync's Rust add-on is removed from our image.** It is new since 1.31 and works only with MongoDB storage; ours is Postgres, and our entrypoint never loaded it. One of its crates (`foldhash`) is under the Zlib license, which isn't on our list. The others are MIT, Apache-2.0, BSD, ISC or Unlicense, or offer one of those. PowerSync itself is still Apache-2.0. Development and CI run PowerSync's image as it is, add-on included, and ship nothing.
- **The scan has no exceptions of PowerSync's own any more:** its four are gone from `.trivyignore.yaml`, and it needs none of those the Alpine images share. Trivy finds nothing high or critical in the new image without any.

## What was checked

- **On storage that 1.29.1 made:** PowerSync carried on with the same stream and replication slot, and the operations already stored were the same. A device that had 3,000 pages downloaded the one page added meanwhile, not all of them. Going back to 1.29.1 and forward again worked the same way.
- **The tables apps/server reads** (`powersync.sync_rules`, `powersync.bucket_data`): compaction, defragmentation and the sync watch pass against the image we deploy.
- **The limits** are still 1,000 buckets and 1,000 parameter results, counted the same way in both versions.
- **The benches that [0018](0018-m2-dependencies-and-providers.md) asks for** show no difference. Medians, on one machine; the browser bench ran twice per version, taking turns, on compacted storage, and the fan-out bench once:

  | Measure | 1.29.1 | 1.32.4 |
  | --- | --- | --- |
  | First sync, 10,000 rows, Chromium | 351 and 363 ms | 347 and 355 ms |
  | First sync, 10,000 rows, WebKit | 521 and 528 ms | 516 and 522 ms |
  | Reopening the app's view, WebKit | 175 and 173 ms | 169 and 177 ms |
  | A move under 50 guests' share, 1,000 pages: every guest has them | 3,047 ms | 3,030 ms |
  | Someone else's edit made just after that move | 2,505 ms | 2,485 ms |

## Consequences

- `powersync/sync-config.yaml` isn't touched, its comments included: a changed config makes every device download its rows again ([0072](0072-favorites-and-installed-app.md)).
- The deployment needs no migration and no new setting.
- Since 1.32, PowerSync won't take a sync config or start replicating when its storage hasn't been migrated (`PSYNC_S1007`), when it can't tell (`PSYNC_S1008`), or when the storage's history doesn't fit its version (`PSYNC_S1009`). Our entrypoint starts it the way that migrates first, so look for these in the log only if sync doesn't come up.
- The next upgrade also makes the list of what is in the image again ([0202](0202-powersyncs-own-advisories.md)).
- The stall that [0186](0186-watching-that-sync-moves.md) watches for is still an open report, so the watch stays.
