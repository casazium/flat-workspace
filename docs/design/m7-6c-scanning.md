# M7 PR 6c: scanning files for malware

Status: **built 2026-12-17**, after it was reviewed and changed for it ("The review"; what the build changed is in "As built", at the end). Follows [the security review](../security-review.md): V5.4.3 ("Not met"), its "Left for later PRs" row for 6c, and the threat model's guest who attaches a malicious file. The user approved running ClamAV, which is GPL-2.0, as a separate container (2026-12-17); [decision 0097](../decisions/0097-malware-scanning.md) records the exception.

## What's wrong today

Nothing checks a file people add. Non-images are never shown on our origin (they're sandboxed downloads), so a file can't attack the app. But a guest with edit access can still attach a known-malicious file, and a member may download and open it. Files inside an import come in the same way.

## The scanner

- **ClamAV's `clamd`, in its own container:** Cisco's `clamav/clamav-debian` image, pinned by version. The plain `clamav/clamav` image is amd64 only; the Debian one is also built for arm64, which this Mac and many small servers are. Only apps/server reaches it, on the compose network; it publishes no port.
- **No ClamAV code in the repo.** We speak clamd's documented socket protocol ourselves (`zPING`, `zVERSION`, `zINSTREAM`): about 200 lines of `node:net`. No library is linked; nothing of ClamAV is copied. The deployment pulls the image from Docker Hub; we don't rebuild or redistribute it.
- **Its signatures** update through `freshclam`, which runs in the same container, into a volume of its own.
- **Its settings,** given as the image's `CLAMD_CONF_*` environment variables, which its entrypoint writes into `clamd.conf`:
  - `StreamMaxLength` above our 25 MB limit (clamd's default is exactly 25 MB);
  - `ConcurrentDatabaseReload no`, so a signature reload doesn't double its memory: scans wait during a reload instead;
  - its limits on archives (`MaxScanSize`, `MaxFileSize`, `MaxRecursion`) left at clamd's defaults, with `AlertExceedsMax` off, so an archive too deep to check is "clean", as clamd says it is, and the decision records that.
- **Memory and start-up, measured** (`clamav-debian:1.4.7`, arm64): about 970 MB resident with the signatures it ships, answering 6 s after it starts. Signature updates add more. The staging README's "2 vCPU and 4 GB" becomes 6 GB.
- **Its health check** is the image's own `clamdcheck.sh` (a PING), with a start period of 6 minutes.
- **EICAR's signature in clamd is a hash of the whole file:** EICAR inside other bytes is clean to clamd. The fake behaves the same, so no test passes on behaviour real clamd lacks.

## Where files are checked

Every file reaches storage through `FileStore.receive` (a temporary file), then `keep`. A file is checked between the two:

- **Uploads (`saveAttachment`):**
  - after `receive` and before the transaction;
  - malware: the file is discarded, and the answer is 422 "this file holds malware (<signature>), so it wasn't added";
  - the scanner fails or is unreachable: the file is discarded, and the answer is 503 "files can't be checked for malware right now; try again in a minute". Nothing unchecked is kept while scanning is on.
  - Every file is scanned, even one the workspace already holds: a shortcut for repeated bytes isn't worth its edge cases.
- **Imports (`imports/write.ts`):** each file is checked after it is read from the upload.
  - malware: it is left out, with "it holds malware (<signature>)" in the import's results, as any file left out is;
  - the scanner fails: ~~the import job fails~~ (superseded: it waits and resumes, below in "The review"). Silently leaving files out is worse. Jobs don't retry today, and this doesn't add retries.
- **What's recorded:** `app.file_scan (workspace_id, content_hash, verdict, signature, engine, scanned_at)`, keyed by workspace and hash as files are.
  - `verdict` is `clean` or `infected`; `engine` is clamd's version line, signatures included.
  - It is deleted with the workspace (foreign key) and with the file (the sweep).

## Files already stored, and new signatures

- **A rescan,** like compaction's schedule: every night it checks files that were never scanned first, then files last scanned more than 7 days ago. It works in batches, at most an hour a night.
- **A file later found infected** is marked so and isn't deleted: the page still names it, and the person who added it can see what happened.
- **Downloads** of an infected file get 403 "this file was found to hold malware, so it can't be downloaded", for members and link viewers alike. The page shows it in place of the file.
- **Files never scanned yet** (from before this PR, until the rescan reaches them) download as they did. The rescan reaches them on its first nights.
- Each finding is logged (workspace, hash, signature), never the file's name or contents.

## Configuration

- `CLAMD_ADDRESS` (`host:port`) turns scanning on.
- **In production** it is required, unless `MALWARE_SCAN=off` says so explicitly, which logs a warning at start. A self-hoster can run without the 1 GB, knowingly.
- **In development** it's off unless set, so tests and e2e need no ClamAV.
- `/api/health` adds `scanner: "ok" | "down" | "off"`, as totals only.

## The web app

- **An upload refused** for malware or an unavailable scanner shows the server's message where upload errors show today.
- **An attachment found infected** shows its name and "found to hold malware" in place of its preview or download.
- **An import's results** list files left out for malware as other files left out.

## Tests

All three suites in each file, as always.

- **The client, against a fake clamd** written in-house: a TCP server in the test that speaks the protocol.
  - clean, infected with its signature, and clamd's size-limit error;
  - garbage, an empty answer, a dropped connection, a refused connection, a server that never answers (timeouts), and a server that answers before reading everything;
  - chunking, including exactly at the chunk size and one over;
  - an empty file, and one of exactly 25 MB.
- **Uploads and imports with the fake:**
  - a clean file is kept and recorded;
  - an infected one is refused and nothing is kept: no temporary file, no row, no quota used;
  - with the scanner down, a 503 and nothing kept;
  - an import with one infected file among clean ones, and an import whose scanner fails.
- **Downloads:**
  - an infected file gets 403, for a member and for a link viewer;
  - a file never scanned downloads.
- **The rescan:**
  - never-scanned files go first, then the oldest;
  - a run stops at its batch and time limits;
  - a file found infected later is marked so;
  - the sweep and workspace deletion remove scan rows.
- **Config:**
  - production without `CLAMD_ADDRESS` refuses to start, unless `MALWARE_SCAN=off`;
  - bad addresses are refused.
- **EICAR,** the standard test file, is built at run time from pieces, so no file in the repo is one: antivirus on a developer's machine would quarantine it.
- **A `scanner` CI job:** the real `clamav/clamav-debian` image (with its signatures baked in), and our client checks EICAR and a clean file against it. The test file skips without `CLAMD_ADDRESS`, like other tests that need a service.

## Deployments

- **`deploy/staging` and `deploy/coolify`:**
  - a `clamav` service with its signature volume, a health check, and `CLAMD_ADDRESS` given to the server;
  - the server doesn't wait for clamd (`service_started`, not `service_healthy`): a clamd that never comes up must not keep pages and sync down. Until it answers, uploads get 503.
- **The staging README:** the VM size, and the first start's wait for signatures.
- **The compose-config check in CI** covers both files, as it does now.

## Docs

- **Decision 0097:**
  - the licence exception: GPL-2.0, run unlinked as a separate service, never in our images or repo, pulled by the deployer;
  - why not YARA (BSD-3: an engine without maintained rules), and why not a hosted scanning service (it would send people's files to a third party);
  - what clamd doesn't catch: new malware, and archives beyond its limits;
  - the memory cost.
- **The security review:** V5.4.3 Met, the threat model's guest line, the 6c row, and the totals.
- **Elsewhere:**
  - `docs/security.md`, the page people read, says files are checked;
  - the deploy READMEs;
  - `docs/tasks.md`.
- **CLAUDE.md** is the user's: suggest noting the exception beside the licence policy, without changing it.

## Not in this PR

- Scanning page bodies or Markdown text (they aren't files, and aren't run).
- Telling the uploader or workspace admins by email when a rescan finds malware; the log and the page say it.
- Retrying import jobs.

## The review

An independent reviewer read this plan against the code and clamd's behaviour. What changed:

- **Downloads: the check comes before the 304.** `readAttachment` reads the verdict with the attachment, and an infected file gets 403 before the ETag is compared, so a browser holding a copy can't keep it by revalidating. The service worker already drops its copy on 403. A device that is offline keeps serving its copy until it is online again; decision 0097 says so.
- **The page can say why.** `GET /api/attachments/:id/state` answers `{ malware: boolean }` to whoever may read the file. Image and file views ask it when a file fails to load, and say "found to hold malware" instead of "unavailable". The 403's own body can't be read from `<img>` or `<a download>`.
- **The web shows the server's words.** `refusal()` maps 422 to the server's message. The scanner's 503 is told apart from "this server isn't set up to store files" by its error text. Tests cover both.
- **Health:** `/api/health` stays 200 whatever the scanner says; only the database decides that. A background probe every minute (`zVERSION`, 5 s timeout) keeps the scanner's state and its signatures' age, and logs a warning when they are over 3 days old.
- **Reloads:** `ConcurrentDatabaseReload no` keeps memory at about 1 GB. Scans wait during a reload, which is 30–60 s, and the client's 120 s timeout covers that, so uploads wait instead of failing.
- **Imports pause instead of failing.** A `ScannerDown` from `prepare()` is treated like `Stopped`: the job stays in `writing`, and its lease lapses after 120 s, so it resumes from its cursor. After an hour without progress it fails with "Files couldn't be checked for malware for an hour, so the import stopped. Run it again." The hour counts from its first wait since its last batch.
- **Denial of service:**
  - **Limits:** at most 4 uploads are scanned at once across the server, and the rescan uses 1. At most 2 are scanned at once per person; past that they get 429.
  - **Timeouts:** the client has its own connect and total timeouts, since Fastify and Caddy set none.
- **The rescan:**
  - **Scheduling:** its own daily timer, not compaction's, which only runs with PowerSync's storage configured. An advisory lock keeps two servers from rescanning at once.
  - **What it picks:** files that pages still name, from `app.attachment`, in workspaces that aren't deleted.
  - **Infected files are rescanned too,** so a false positive clears when its signature is withdrawn.
  - **Its log** says how many files are left behind.
- **Verdicts:**
  - **Where they are written:** under the workspace's attachments lock, and only while an attachment row names the hash. An older scan never overwrites a newer one.
  - **Order:** an upload's scan runs before it takes a pool client, and its verdict is inserted in the same transaction as the attachment row.
- **After a restore,** `admin rescan` marks every file due, so a restored "clean" is checked again within the next nights (the rescan takes an hour a night); deploy/restore.md says to run it.
- **Configuration:**
  - `MALWARE_SCAN` takes only `on` or `off`. `MALWARE_SCAN=off` wins over an address ([decision 0118](../decisions/0118-configuration-slips.md); it was refused before).
  - Upgrading needs the new compose file: the READMEs say so.
- **Logs:** a finding logs the workspace, the hash, the signature (as clamd's text, which the client already limits to printable ASCII) and the uploader's id.
- **Tests:**
  - **Fake clamd:** checks the framing it receives.
  - **Uploads:** a clean upload asserts the fake saw its bytes. A refused one asserts no temporary file, no row and no verdict are left.
  - **Downloads:** an infected file sent with a matching If-None-Match gets 403.
  - **Health:** stays 200 with the scanner down.
  - **Real clamd:** an exactly 25 MB file, and EICAR inside a gzip file.
- **Settings checked in the image** (`clamav-debian:1.4.7`): its entrypoint writes `CLAMD_CONF_*` variables into `clamd.conf`, so no file is mounted and Coolify needs nothing new. No ClamAV text enters the repo.

## As built

Where the build differs from the plan above, or settles what it left open:

- **File blocks ask about malware when they're shown,** not when they fail: a download link that gets 403 has no failure the page can see. Images still ask only when they fail to load. A source without `state`, or a `state` that fails, changes nothing.
- **Imports count as one person for the limits:** the job's files are checked one at a time, as `import:<job id>`. A check refused for the limits waits like a scanner that's down.
- **A scanner failure partway through a batch discards every file that batch read,** not just the ones it reached. A test found that the first version left the rest as temporary files.
- **`/api/health`** carries `malwareScanner: { scanner, signaturesDays }`.
- **The rescan** checks one file at a time, outside the upload limits. A file it couldn't check because clamd stopped answering counts as still due, and one missing from disk is counted as missing and stays due.
- **The table's rules** are in the migration: a signature only on infected verdicts, printable ASCII up to 200 characters, an engine line up to 300.
- **A fresh start** with `freshclam` on was measured at a few seconds to healthy on this Mac.

After a second review of the built code:

- **The file is closed whatever happens.** A scan whose connection was refused left its read stream open, and with it the temporary file's space after the file was deleted. The client now closes the file in every case, and a file that can't be read is passed on as its own error, not as the scanner failing.
- **Probes have their own client** with a 5 s timeout, and only one runs at a time.
- **A file waits at most a minute for one of the 4 places,** then gets 503 like a scanner that's down; past 2 of one person's at once, 429.
- **The rescan carries on past one file clamd fails on** while clamd still answers its PING (counted as "couldn't be checked"), and stops only when clamd doesn't. It stops between files at shutdown, which waits for it.
- **An import's hour of waiting counts from its first wait** (`app.import_job.scanner_waiting_since`, cleared by a batch), so a job that sat in the queue isn't given up at once. A batch's files are read and checked before anything is asked of apps/sync, so a wait repeats nothing.
- **`MALWARE_SCAN=off` works in both deployments:** set it; an empty `CLAMD_ADDRESS` is the clamav service's (decision 0118).
- **The web:** a link viewer's `/state` asks again with a new token after a 401; 429's text is shown only for the scanner's 429; a file found infected never gets its link back from a URL that arrives later.
