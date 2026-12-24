# What older versions of the app send

Each file holds the requests one past version of the app made to `POST /api/sync/upload`, in order, with who sent each and the hash that version's server gave each change. `src/upload/older-apps.test.ts` sends them to today's server, on a database upgraded from that version's ([decision 0136](../../../../docs/decisions/0136-upgrades-are-tested-whole.md)).

| File | Version | Commit | Last migration |
| --- | --- | --- | --- |
| `m2.json` | Pages, shares, links and members (10 December 2026) | c70b3e6 | 0014 |
| `m3.json` | With databases (11 December 2026) | 8730b53 | 0020 |
| `m5.json` | With comments, notifications and favorites (12 December 2026) | c00bda5 | 0026 |
| `m7.json` | With `x-changes-by`, the header that names whose changes they are (21 December 2026) | a1ad6f2 | 0047 |

They were recorded, not written: `record.ts` runs that version's own write functions, PowerSync queue and uploader on a made-up workspace, and that version's own hashing. **Never edit one so that a test passes.** A failure means a device that has been offline since then would have changes refused: a bug, unless a rule was made stricter on purpose, which the decision for that rule should say.

To record a version, such as the one before a change to the upload's format:

```bash
git worktree add --detach ../older <commit>
(cd ../older && pnpm install)
node apps/server/fixtures/older-apps/record.ts ../older <name>
```

Then add the name to `VERSIONS` and a stop to `SEEDS` in `packages/db/src/older-database.ts`, with rows of whatever tables came since, and to `APPS` in the test.
