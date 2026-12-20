# 0115: restic's cache on a volume

Status: accepted, 20 December 2026

## Context

restic caches each repository's index and tree data locally, so a backup only downloads what changed. The backups service ([decision 0093](0093-backups.md)) kept that cache in its user's home folder, inside the container. Every redeploy makes a new container, so the first run after each one downloaded the index and trees of both repositories (`files/`, `dumps/`) from the bucket again, and listed them again.

On a staging deployment that redeploys on every merge, a few redeploys in a day were enough to use the bucket provider's free daily downloads. Those are shared by every bucket on the account. While they're used up, nothing on the account can download, including restores.

## Decision

- The image sets `RESTIC_CACHE_DIR=/var/cache/restic`, a folder the service's user (uid 1000) owns.
- Both stacks (`deploy/staging`, `deploy/coolify`) mount a named volume, `restic_cache`, there. A new volume takes the folder's owner, so the non-root service can write it.
- Nothing passes `--no-cache`. A test checks the image, both compose files and the scripts, and `deploy/backup/test.sh` checks that a backup leaves the cache on its volume, owned by uid 1000.

## Consequences

- The first run after this change still downloads everything once. Later redeploys reuse the cache.
- The cache holds only data restic can download again. Deleting the volume costs one full download and loses nothing.
- The repositories are in an Object Lock bucket, so pruning can't delete packs until their lock ends. The repositories, and the cost of any run without a cache, keep growing with the retention period. That cost is the bucket's and is unchanged here.
