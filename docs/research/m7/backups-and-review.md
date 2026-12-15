# Backups, restore drill and security review before beta

Checked: 2026-12-15. Sources are official docs and project repositories. Licenses were read from each project's GitHub repository on that date. Anything marked **(unconfirmed)** is our inference or was not found in a primary source.

Our system: one VM (2 vCPU, 4 GB), Docker Compose behind Caddy, deployed with Coolify or plain Compose. Postgres holds application data, Yjs page-body updates (Hocuspocus) and PowerSync's bucket storage. Attachments live on a local disk volume. Expected data at beta: tens of GB at most.

## Part A: Backups and restore drill

### 1. Postgres backup options

**Logical dumps (`pg_dump`, `pg_dumpall`).** A dump "represents a snapshot of the database at the time pg_dump began running", and it does not block other work. `pg_dumpall` also saves roles and tablespaces, but snapshots of different databases are not synchronized with each other. Custom-format dumps are restored with `pg_restore`.
Source: https://www.postgresql.org/docs/current/backup-dump.html

- Recovery point: the time of the last dump. Nightly dumps mean up to 24 hours of loss.
- Recovery time: restore time grows with data size, because indexes are rebuilt. For tens of GB this is likely tens of minutes to a few hours on our VM **(unconfirmed; measure in the drill)**.
- Complexity: lowest. No server settings change.
- Encryption and off-site copies: not built in. Pipe the file through an encrypting uploader (restic, rclone crypt) or rely on the bucket's encryption.

**Physical base backups plus WAL archiving (point-in-time recovery).** A base backup plus continuous WAL archive lets you recover to a date/time or a named restore point. The docs warn that if archiving falls behind, more data is lost, and suggest `archive_timeout` "of a minute or so" on quiet servers.
Source: https://www.postgresql.org/docs/current/continuous-archiving.html

- Recovery point: about one minute with `archive_timeout = 60`.
- Recovery time: copy the base backup, then replay WAL. Usually faster than a logical restore for the same size **(unconfirmed for our sizes)**.
- Complexity: higher. Needs `archive_mode`, an archive command and a tool to manage retention.

**`pg_basebackup`** (built in) takes a base backup. With `-X stream` (default) it includes the WAL needed for that backup. Incremental backups need Postgres 17+ and `pg_combinebackup`. It does not manage the WAL archive, retention or S3.
Source: https://www.postgresql.org/docs/current/app-pgbasebackup.html

**Tools for base backups and WAL archiving:**

| Tool | License | Latest release | Notes |
|---|---|---|---|
| pgBackRest | MIT (allowed) | 2.60.1, 2026-11-16 | S3/Azure/GCS-compatible repos, repo encryption, full/diff/incremental, retention for full and differential backups and WAL. |
| WAL-G | Apache-2.0 (allowed), **but its LZO support is GPL-3.0-or-later** | v3.0.10, 2026-11-17 | S3 and other storages, libsodium or OpenPGP encryption, `delete retain/before`. Use a build or settings without LZO (e.g. lz4/zstd/brotli). |
| Barman | **GPL-3.0 (denied for install or bundling)** | 3.21.0, 2026-11-18 | Do not use. |
| pg_basebackup | PostgreSQL license (allowed) | ships with Postgres | No retention or S3 by itself. |

Sources: https://github.com/pgbackrest/pgbackrest, https://github.com/wal-g/wal-g, https://github.com/EnterpriseDB/barman

pgBackRest also notes that with versioned object storage, "a target time can be used to recover data from before the damage occurred."

**Off-site storage.** pgBackRest, WAL-G, restic, rclone and Kopia all speak S3, so Backblaze B2, Cloudflare R2 and AWS S3 all work. B2 and R2 offer object lock or bucket locks, which stop a compromised VM from deleting backups. Check prices and lock limits when we pick one.
Sources: https://www.backblaze.com/docs/cloud-storage-object-lock, https://developers.cloudflare.com/r2/buckets/bucket-locks/

**Replication slots and backups.** For low-level file backups, the docs advise omitting `pg_replslot/`, because copied slots can retain WAL forever and "will likely be badly out of date" on a new primary. The page does not say whether `pg_basebackup` omits them **(unconfirmed)**. `pg_dump` dumps one database's objects; slots are server runtime state, so a dump does not carry them **(unconfirmed in docs; standard behaviour)**.
Source: https://www.postgresql.org/docs/current/continuous-archiving.html

### 2. Coolify's database backups

From the Coolify docs:

- Supports PostgreSQL (also MySQL, MariaDB, MongoDB, ClickHouse, SQLite).
- Postgres method: `pg_dump` custom format for selected databases, or gzipped `pg_dumpall` when all are selected. This is a logical dump only; there is no WAL archiving or point-in-time recovery.
- Runs on the database's server, not through the Coolify instance. Local files go to `/data/coolify/backups`.
- Schedule: five-field cron or `hourly`/`daily`/etc. A run is skipped if the database is stopped. Default timeout 3,600 s.
- Off-server: uploads to S3-compatible, SFTP, FTPS or WebDAV destinations after a good local dump. Local copy can be removed only when every upload succeeded.
- Retention: count, days and max GB, separately for local and S3. `0` means no limit.
- Failure notifications: first failure, then at most once a day. Schedules are never disabled automatically.
- The docs say: "A successful backup only proves that Coolify created a file." They recommend restoring into a disposable database to test.

Source: https://coolify.io/docs/databases/backups
Coolify itself is Apache-2.0 (https://github.com/coollabsio/coolify, v4.7.11 on 2026-12-14).

Coolify dumps are not encrypted by Coolify itself **(unconfirmed; the page does not mention encryption)**. Rely on bucket-side encryption or add our own step. Plain Compose deploys get nothing, so we need our own job either way.

### 3. Backing up the attachments volume

| Tool | License | Latest release | Encryption | Dedup | Retention | Verify |
|---|---|---|---|---|---|---|
| restic | BSD-2-Clause (allowed) | v0.20.0, 2026-11-19 | Always on: AES-256-CTR + Poly1305-AES, scrypt key derivation | Content-defined chunks, SHA-256 addressed | `forget --keep-daily/weekly/monthly/within`, then `prune` | `check`, `--read-data`, `--read-data-subset=n/t` or `x%` |
| Kopia | Apache-2.0 (allowed) | v0.23.1, 2026-06-16 | Always on: AES-256 or ChaCha20 | Yes, repository-wide | Policies per host/path | Consistency checks; `snapshot verify` |
| rclone | MIT (allowed) | v1.76.1, 2026-12-09 | Optional `crypt` remote | No (sync/copy, not snapshots) | None built in; use bucket versioning | `rclone check` |

Sources: https://github.com/restic/restic, https://restic.readthedocs.io/en/stable/100_references.html, https://restic.readthedocs.io/en/stable/045_working_with_repos.html, https://restic.readthedocs.io/en/stable/060_forget.html, https://github.com/kopia/kopia, https://kopia.io/docs/features/, https://kopia.io/docs/reference/command-line/common/snapshot-verify/, https://github.com/rclone/rclone

Restic warns that `forget`/`prune` need delete rights, so run them from a separate admin client. A compromised client can also add fake recent snapshots, which can push real ones out of count-based policies; `--keep-within` avoids that on append-only repos.

restic can also back up a `pg_dump` stream from stdin, so one tool could cover both dumps and files **(design option, not tested)**.

### 4. Consistency between Postgres and the file volume

A database backup and a file backup are taken at different moments. After a restore, rows can point at files that are missing (file backup older than the row), and files can exist with no row (file backup newer). Missing files are the real problem; extra files only waste space.

Common approaches (general practice; no single primary source):

- **Order the jobs.** Take the database backup first, then the files. Files written after the dump only add orphans.
- **Never overwrite a file in place.** New content gets a new file name or key. Then an old row never points at changed bytes.
- **Delay physical deletes.** When an attachment is deleted, keep the file for longer than the backup retention or at least longer than the gap between the two backups. Then a restored row still finds its file.
- **Reconcile after restore.** Run a script that lists rows whose file is missing and files with no row. Report both; quarantine orphans rather than delete them.
- **Point-in-time recovery makes this harder.** If Postgres is recovered to 14:05, the file snapshot should be the first one after 14:05, plus the delayed-delete rule.

### 5. PowerSync: what to back up and what to rebuild

PowerSync's self-hosting docs say: "None of the containers use any local storage, so no backups are required there." And: "Recover PowerSync's sync data by re-replicating from the source database. Allow for the time and capacity needed for full replication and for clients to download their data again." Back up non-secret config in version control and credentials in a secrets manager.
Source: https://docs.powersync.com/maintenance-ops/self-hosting/deployment-architecture (section "Backups"). The minimal setup section adds: "If bucket storage data is lost, re-replicate from the source database. All clients must then download their data again."

Replication slots, from the PowerSync Postgres maintenance page:

- A slot exists only on the server that created it. After a failover without slot failover, PowerSync "must replicate all data again".
- If a slot is dropped while PowerSync is disconnected, PowerSync recreates it on reconnect and restarts replication.
- An invalidated slot (`wal_status = lost`) needs a manual drop and restart; if invalidated during the initial snapshot, the service will not retry by itself.
- Unused slots prevent WAL cleanup and can fill the disk.

Source: https://docs.powersync.com/configuration/source-db/postgres-maintenance

Postgres warns that slots "will prevent removal of required resources even when there is no connection using them", and in extreme cases can force a shutdown to prevent transaction ID wraparound.
Source: https://www.postgresql.org/docs/current/logicaldecoding-explanation.html

The PowerSync docs do not describe restoring the source database from a backup **(gap)**. Our reading **(unconfirmed)**:

- Do not back up or restore the bucket storage database. After restoring the source, empty bucket storage (or use the service's reprocess endpoint, `/api/sync-rules/v1/reprocess`) so PowerSync re-replicates from the restored data. Otherwise bucket storage may hold rows newer than the restored source.
- A logical restore has no slot, so PowerSync creates a new one. A physical restore might carry an old slot; drop stale slots (`pg_replication_slots`) before starting PowerSync.
- Clients download all their data again. PowerSync checkpoints carry per-bucket checksums; a mismatch makes the client re-download the bucket (https://docs.powersync.com/architecture/powersync-protocol).
- Offline clients may hold queued uploads made after the restore point. When they reconnect, those writes reach our API. The API must handle writes that refer to rows the restore removed.
- The same applies to Yjs page bodies: browsers that kept local Yjs state can push updates newer than the restore, and CRDT merging may bring back content that the restore removed. Decide whether that is desirable or whether documents should be reset.

PowerSync's self-hosted dashboard has no sign-in and can start a reprocess; keep it on loopback or behind auth (same docs, dashboard page).
PowerSync Service root LICENSE is Apache-2.0 as of today (https://github.com/powersync-ja/powersync-service, v1.31.1); our existing decision record governs.

### 6. What a restore drill includes

Guidance:

- AWS Well-Architected REL09-BP04, "Perform periodic recovery of the data to verify backup integrity and processes": restore to a new location, validate the data, measure the time against RTO and the loss against RPO, notify on failure, automate it. Anti-patterns include restoring without querying any data and restoring without a runbook. https://docs.aws.amazon.com/wellarchitected/latest/reliability-pillar/rel_backing_up_data_periodic_recovery_testing_data.html
- Google SRE book, Data Integrity: "No one really wants to make backups; what people really want are restores." It advises continuous recovery testing and layered defences. https://sre.google/sre-book/data-integrity/
- PostgreSQL docs: test WAL archiving before the first base backup, monitor archiving, keep several backup sets, inspect the recovered database. https://www.postgresql.org/docs/current/continuous-archiving.html
- Coolify docs: restore into a disposable database and check the app can read it.

A drill for us:

1. A written runbook in the repo, run by someone other than its author when possible.
2. A fresh VM with no access to production, built from the deploy files.
3. Restore Postgres from off-site storage only, then attachments, then start the services. Empty PowerSync storage first.
4. Record start and finish times (RTO) and the newest restored row timestamp versus the incident time (RPO).
5. Verification: row counts per main table against numbers recorded at backup time; newest `created_at`/`updated_at`; open a sample of pages and check Yjs bodies decode; the attachment reconciliation script; sign in with a test account; a client syncs fully.
6. Write up the results and fix the runbook.
7. Frequency: no source sets one. Quarterly for a full drill plus an automated weekly restore check is a common choice **(unconfirmed; our proposal)**. Also run a drill after any change to backup tooling.

## Part B: Security review before beta

### 7. Checklists

- **OWASP ASVS 5.0.0**, released 2025-05-30. About 350 requirements in 17 chapters, including file handling, session management, authorization, self-contained tokens, and OAuth/OIDC. Three levels: L1 is about 20% of requirements, the "minimum" and "critical starting point"; L2 "most applications should be striving to achieve", about 70% in total; L3 adds defence-in-depth. The standard says an early-stage startup with limited sensitive data "may decide to focus on Level 1". Sources: https://asvs.owasp.org/, https://github.com/OWASP/ASVS/blob/master/5.0/en/0x03-What-is-the-ASVS.md
- **ASVS license: CC BY-SA 4.0.** If we copy requirement text into our repo, we must attribute it and license that file under CC BY-SA. Referencing requirement IDs (e.g. "V7.2.1") avoids this. Source: https://github.com/OWASP/ASVS/blob/master/5.0/en/0x01-Frontispiece.md
- **OWASP Top 10:2025** (latest): A01 Broken Access Control, A02 Security Misconfiguration, A03 Software Supply Chain Failures, A04 Cryptographic Failures, A05 Injection, A06 Insecure Design, A07 Authentication Failures, A08 Software or Data Integrity Failures, A09 Security Logging and Alerting Failures, A10 Mishandling of Exceptional Conditions. Source: https://top10.owasp.org/2025/
- **OWASP API Security Top 10 2023** (still the latest edition linked): API1 Broken Object Level Authorization, API2 Broken Authentication, API3 Broken Object Property Level Authorization, API4 Unrestricted Resource Consumption, API5 Broken Function Level Authorization, API6 Unrestricted Access to Sensitive Business Flows, API7 SSRF, API8 Security Misconfiguration, API9 Improper Inventory Management, API10 Unsafe Consumption of APIs. Source: https://api-security.owasp.org/editions/2023/en/0x11-t10
- **Cheat sheets** most relevant to us:
  - Session cookies: https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
  - CSRF: https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
  - CSP: https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html
  - Headers: https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html
  - File upload: https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html
  - SSRF (link previews, imports): https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html
  - OAuth 2.0: https://cheatsheetseries.owasp.org/cheatsheets/OAuth2_Cheat_Sheet.html
  - Authorization: https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html

### 8. Automated tooling and licenses

| Purpose | Tool | License | Latest release | Status |
|---|---|---|---|---|
| Dependency audit | `pnpm audit` | part of pnpm (MIT) | — | Allowed. https://pnpm.io/cli/audit |
| Dependency audit | OSV-Scanner | Apache-2.0 | v2.7.1 | Allowed. https://github.com/google/osv-scanner |
| Secret scanning | gitleaks | MIT | v8.30.1 | Allowed. https://github.com/gitleaks/gitleaks |
| Secret scanning | TruffleHog | **AGPL-3.0** | v3.100.1 | **Flag.** Never bundle. Running it in CI as an external tool does not distribute it, but our policy denies AGPL; prefer gitleaks. https://github.com/trufflesecurity/trufflehog |
| Image scanning | Trivy | Apache-2.0 | v0.77.0 | Allowed. https://github.com/aquasecurity/trivy |
| Image scanning | Grype | Apache-2.0 | v0.122.1 | Allowed. https://github.com/anchore/grype |
| DAST | ZAP | Apache-2.0 | v2.17.1 | Allowed. Baseline scan in Docker: https://www.zaproxy.org/docs/docker/baseline-scan/ |
| SAST (for reference) | Semgrep CLI | **LGPL-2.1** | v1.189.0 | Manual review per policy if used. https://github.com/semgrep/semgrep |

Scanners' vulnerability databases have their own terms; check them if we redistribute results or databases **(unconfirmed)**.

### 9. External penetration test before a private beta

- No primary source says a pen test is required before a private beta. The UK NCSC calls a pen test a way of "gaining assurance", not a primary method for finding vulnerabilities, and compares it to an external audit of your own processes. It recommends scoping with risk owners and technical staff, and continued testing between pen tests. https://www.ncsc.gov.uk/guidance/penetration-testing
- For 10–20 invited teams, a common pattern is: internal ASVS L1 review plus automated scans now, and an external test before general availability or when a partner asks **(unconfirmed; industry practice)**. A typical scope: the web app and API, authentication and invites, tenant isolation (workspace A cannot read B), file upload and link previews (SSRF), the sync endpoints (Hocuspocus, PowerSync), OAuth/MCP tokens, and the VM's exposed ports.
- What partners usually ask for at this stage **(unconfirmed; industry practice)**: a filled security questionnaire (the Cloud Security Alliance CAIQ is a free, common format: https://cloudsecurityalliance.org/artifacts/star-level-1-security-questionnaire-caiq-v4), where data is hosted, encryption in transit and at rest, backup and restore practice, access control for staff, incident contact, and a data-processing agreement. SOC 2 is not expected from a pre-revenue beta, but a pen-test summary letter is often welcome.

## Implications for us

1. **Postgres:** use pgBackRest (MIT) for base backups plus WAL archiving to an S3-compatible bucket with object lock, `archive_timeout` around 60 s, and repo encryption. Keep a nightly `pg_dump` as a second, simpler layer. Do not use Barman (GPL-3.0). If we choose WAL-G, avoid its GPL LZO code.
2. **Coolify backups** are logical dumps only. Useful as a second layer on Coolify, but they give no point-in-time recovery and do nothing on plain Compose. Our own job must work on both.
3. **Attachments:** restic (BSD-2) to the same provider, different bucket or prefix, with `--keep-within` retention and a weekly `check --read-data-subset`. Run `prune` from a separate admin machine.
4. **Consistency:** back up Postgres before files, never overwrite attachment files, delay physical deletes beyond the backup gap, and write a reconciliation script for the drill.
5. **PowerSync:** do not back up bucket storage. After a restore, empty it and drop stale slots, then let it re-replicate; all clients re-download. Plan for queued offline writes and local Yjs state arriving from after the restore point. Alert on inactive slots and WAL size.
6. **Drill:** write the runbook, restore to a fresh VM from off-site copies, record RTO/RPO and verification results. Run one before the beta opens, then quarterly (our proposal).
7. **Security review:** self-assess against ASVS 5.0 Level 1, plus the L2 sections for sessions, authorization, file handling and OAuth. Reference requirement IDs instead of copying CC BY-SA text. Cross-check the Top 10:2025 and API Top 10 2023.
8. **CI tooling:** add gitleaks, OSV-Scanner (or `pnpm audit`), Trivy or Grype on our images, and a ZAP baseline scan against staging. All are MIT or Apache-2.0. Do not adopt TruffleHog (AGPL-3.0).
9. **Pen test:** not required for a private beta of this size; budget one before general availability. Prepare a CAIQ-style questionnaire and a short security overview for partners now.
