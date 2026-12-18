# 0100: Checking the backup bucket

- Status: accepted
- Date: 2026-12-18
- Evidence: [deploy/backup/bucket-check.sh](../../deploy/backup/bucket-check.sh); `deploy/backup/postgres.Dockerfile` (`ca-certificates`); `deploy/backup/backup-env.sh` and `files-backups.sh` (`BACKUP_RESTIC_HOST`); `deploy/backup/test.sh` (CA certificates in both images, the restic host's form). [deploy/backup.md](../../deploy/backup.md), "Setting it up". The run: [M7's acceptance list](../design/m7-acceptance.md#by-hand-pr-7b), "The bucket check".
- Plan: [M7 PR 7](../design/m7-7-acceptance.md), PR 7b's bucket check; [decision 0093](0093-backups.md) (one bucket, versioning, Object Lock in governance mode for 35 days, a server key and an operator key).

## Context

- **CI tests the backups against a folder** (`deploy/backup/test.sh`), so nothing there talks to S3 or TLS, and nothing checks the bucket's own protection: that a stolen server key can't remove a backup before its lock ends.
- **The first run against the real bucket found two things CI couldn't.**
  - B2's web console sets a bucket's default lock in compliance mode, with no choice, which even the operator can't bypass.
  - Our Postgres image had no CA certificates (`--no-install-recommends` leaves them out), so pgBackRest couldn't reach any bucket over TLS.
- **The check needs an S3 client for the bucket's settings and single versions.** Neither of our images has one: restic and pgBackRest don't expose versions or locks.

## Decision

- **`deploy/backup/bucket-check.sh <settings file>`**, run by the operator against a new bucket before backups are turned on. It checks the lock's mode and days and versioning; backs up through our own images and restores from the bucket; and checks that, with the server's key, a delete only hides a file and removing a locked version is refused with AccessDenied, with or without asking to bypass. The control is the operator's key, which may delete versions: it must be refused too without the bypass, so the refusals are the lock's. Then the operator's key removes the test version, which is checked as gone.
- **Settings stay off command lines and out of output.** They come from a file outside the repo and reach containers through `--env-file` files in a private temporary folder, removed on exit. Every container is named for the run, so an interrupted run removes them all, and the locked test file is removed with the operator's key even after a failure.
- **The S3 client is the `amazon/aws-cli` image (Apache-2.0), pinned to 2.27.50**, run only by this operator script. It isn't in any image we build or ship, nor a package the repo installs.
- **Test data stays apart.** The database goes to a stanza named `check-` and the time. Restic's snapshots go under the host `bucket-check`, through a new `BACKUP_RESTIC_HOST` setting ("app" unless set), so a deployment, which restores and prunes under "app", never restores them. They share the deployment's restic repositories, so the check uses the deployment's passphrase.
- **Our Postgres image installs `ca-certificates` by name**, and `test.sh` fails if either image lacks them.
- **On B2, the default lock and the keys are set with the `b2` tool**, and backup.md gives the commands. Keys are written straight into a file, never shown on screen or in a chat.

## Consequences

- A bucket is checked once, before backups go on; run it again after changing the bucket's lock or keys.
- Each run leaves a small locked stanza and two small restic snapshots for 35 days; the "app" prune never removes them, and they cost a few megabytes.
- The check proves the lock against the S3 API with the keys given. It doesn't prove a key's capabilities beyond what it tries.
