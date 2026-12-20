# 0118: Configuration slips fail safe and say what they are

Status: accepted, 20 December 2026

## Context

Editing a deployment's environment in bulk can leave a variable defined but empty, and other failures can look alike from outside. Three cases came up on staging:

- `CLAMD_ADDRESS` was given to the server as `${CLAMD_ADDRESS-clamav:3310}`, so a defined but empty variable overrode the default. The server then refused to start, as it should without a scanner ([decision 0097](0097-malware-scanning.md)). But the deployment lost a working default over an empty field.
- The files backups read the repository's `config` first and made a new repository on any failure. A read the bucket refused, for example once a daily transaction cap was reached, was reported as a failure to make a repository, which hides what happened.
- The AI settings hid the key field for an endpoint when the server has no `AI_KEY_KEY`, without saying why. An endpoint that wanted a key was then reported as having refused one.

## Decision

- **An empty `CLAMD_ADDRESS` is the clamav service's, as an unset one is:** both compose files use `${CLAMD_ADDRESS:-clamav:3310}`. A test reads both and refuses any `${VAR-default}` in them.
- **`MALWARE_SCAN=off` wins over an address** and is the only way to run without scanning. It is said knowingly; the server warns at start and `/api/health` says so. An empty address with scanning not off still stops a production server.
- **Backups make a repository only when restic says there is none** (exit 10, restic 0.17 and later). Any other failure to read it is reported with restic's own words, and nothing is made. `deploy/backup/test.sh` makes a repository unreadable and checks that the run fails, says so, and adds no key.
- **The AI settings say when a key can't be kept**, naming `AI_KEY_KEY` for whoever runs the server. An endpoint that asks for a key, checked without one, is reported as asking for one. Saving a key the server can't seal was already refused.

## Consequences

- To run without malware scanning, a deployment sets `MALWARE_SCAN=off`; it no longer needs to empty `CLAMD_ADDRESS` too.
- A backup that can't read its repository fails until the cause is fixed, and its log names the cause.
- Restic reports a missing repository as exit 10 when the backend says "not found". The end-to-end test covers the local backend only. On a bucket, a key that may not list can get a refusal for a missing `config`, and a bucket that doesn't exist isn't "not found" either. A new repository in either case fails loudly instead of being made, and the log says why.
- A `MALWARE_SCAN=off` left over in an environment now turns scanning off rather than stopping the server. The warning at start and `/api/health` still say so.
- The AI settings and the server agree: a key needs `AI_KEY_KEY`, on a stand-in server too.
