# 0058: Reading exports in the browser: our own ZIP container code, fflate to inflate, and a size profile

- Status: accepted
- Date: 2026-12-10
- Evidence: `packages/import/src/archive/` (`zip.ts`, `gather.ts`, `dropped.ts`, `journal.ts`, `check.ts`, `root.ts`, `noise.ts`, `crc32.ts`, `cp437.ts`) and their tests; `PROFILES` in `limits.ts`; the importer's `totalBytes`, `outputBytes`, `refused` and `onParse` options; `apps/web/parity/`
- Plan: [the import check](../design/import-check.md), PR 2 of 3, sections 3 and 4

## Context

Most tools export a ZIP, and the import check opens it in the team's own browser. A ZIP can declare anything about itself: sizes that are wrong, names in an old code page, entries that are links or encrypted, or a few kilobytes that inflate to gigabytes. A browser can't contain a runaway reader the way a Node worker's memory limit can, so going over a limit can take the tab down.

## Decision

- **fflate 0.8.4** (MIT, no dependencies) inflates, and nothing else. Its streaming `Inflate` was tested before choosing it. It emits output for each push, at most about 1,032 times the compressed bytes pushed, so pushing 8 KB at a time (`INFLATE_CHUNK`) bounds what one push can produce to about 8 MB. Its own unzip functions size buffers from the archive's declared sizes, so they aren't used.
- **The container is parsed here** (`zip.ts`), from the central directory, read once:
  - The end record is believed only if its comment runs to the end of the file, or its directory ends where the record starts. The signature can appear inside a comment.
  - ZIP64 sizes, offsets and end records are read.
  - Split archives are refused.
  - The listing stops at `LIMITS.files` entries and says it did.
  - Encrypted entries, Unix symbolic links, and methods other than store (0) and deflate (8) are refused, each with its own reason.
  - Folders are skipped. Noise (`__MACOSX/`, `._*`, `.DS_Store`, `Thumbs.db`, `desktop.ini`) is ignored and listed, by the rule the CLI's folder reader now shares.
- **Reading an entry trusts nothing it declares:**
  - A declared size over the caller's limit is refused before anything is inflated.
  - Bytes are counted as they come out, and an entry that produces more than it declared is stopped at that point. A lying bomb therefore gets at most one push past its lie.
  - An entry that produces less than it declared, or whose CRC-32 doesn't match, is refused as damaged.
- **Names:** an Info-ZIP Unicode path field wins when its CRC matches the stored name. Otherwise a name is read as UTF-8 if it is valid UTF-8, whatever the flag says, and as CP437 if not. The importer's path rules then judge the result, as they do for folders.
- **One root rule** for a ZIP, a dropped folder and loose files: a leading `/` goes, and so does one top folder that every file shares.
- **Dropped folders** are walked iteratively, in name order, calling `readEntries` until it returns nothing, since browsers hand over entries in batches.
- **A size profile per host** (`PROFILES`):

  | | Node | Browser |
  |---|---|---|
  | Whole export | 500 MB | 200 MB |
  | Output held | 300 MB | 100 MB |
  | Workers | 2 | 1 |
  | Attachments | read and hashed | counted by size, never read |

  - `gather` reads files one at a time, never past what the profile has left. A file that doesn't fit is passed on by size, and the importer reports it as too large.
  - The importer takes `totalBytes` and `outputBytes`, which can lower its limits but never raise them.
- **Unread files:** an input file may carry only `size`.
  - An unread attachment becomes an attachment with `contentHash: null`. This is a change to `ImportAttachment`: nothing stored it yet, and the server import that will store it reads every file.
  - An unread page or table is reported as too large.
- **Crash recovery** (`journal.ts`): before each file is read or parsed (`onRead`, and the importer's `onParse`), the check records its path in session storage, and a finished check clears it. A record left behind names the file the tab went down on, and the next check can leave it out (`check-stopped-here`). If storage refuses, the check carries on without recovery.
- **Refusals reach the report.** The importer's `refused` option reports files the host refused before parsing, each with a plain sentence: `archive-not-zip`, `archive-damaged`, `archive-encrypted`, `archive-link`, `archive-method`, `archive-too-many-entries` and `check-stopped-here`.

## Options considered

| Option | Why not |
| --- | --- |
| fflate's `unzip`/`unzipSync` | Allocates from declared sizes, and trusts local headers over the central directory. |
| Our own inflater | DEFLATE is well specified, but an inflater is easy to get subtly wrong; fflate's is small, MIT and widely used. |
| `DecompressionStream("deflate-raw")` | Current engines have it, but how much it emits per chunk is up to each engine, so how far a bomb gets past a limit would differ between browsers; fflate behaves the same in all three and in Node. |
| Reading the whole archive into memory | Up to 200 MB held twice over; reading by offset keeps only what's being inflated. |
| Opening ZIPs inside the ZIP | A nested archive is rare in exports and multiplies every limit; it's counted as an attachment, as planned. |

## Consequences

- The ZIP tests build their archives with a writer in `zip-writer.ts` (exported as `@workspace/import/testing/zip` for the parity test), including archives no honest tool would write. Archives from it pass Info-ZIP's `unzip -t`, and the reader reads archives written by Python's `zipfile`, stream-written ones included; both were checked when this was written.
- The parity test now also runs every golden workspace as a dropped ZIP, the importer's adversarial regression inputs, refused archive entries, and a tab "crash" (a reload as a file starts) followed by a check that leaves that file out, in each engine.
