# 0116: The whole-workspace export format

Status: accepted, 21 December 2026

## Context

The proposal promises open formats out as well as in: a workspace can leave with everything in it, and come back to us exactly. The plan ([docs/design/workspace-export.md](../design/workspace-export.md), approved 21 December 2026) splits the work into three pull requests. This record is for the first: the format, its writer and its reader. Writing an import into a workspace, and the server's export job, come after it.

Two readers want different things from one archive. Someone leaving wants files any tool opens. Our importer wants every id, order and setting back exactly, and must assume the archive was edited or crafted.

## Decision

- **One snapshot, two forms.** Markdown with YAML front matter, CSV and YAML are for people; `_exact/*.jsonl` holds the same content as JSON of our own schema (`packages/editor`'s nodes, never an editor library's output) for the way back. `workspace.yaml` names the format and its version.
- **The writer is `@workspace/export/workspace`** (`writeWorkspace`). It takes a source of what the exporter can see and a sink for files, and knows nothing of Postgres, so the server job, tests and any later single-page export share it.
  - Page links, page mentions and files are relative paths in the export dialect of `writeMarkdown`. A page or file outside the export is written as text, never by id or path.
  - Rows and edges are written only when their pages are in the export, checked at the writer as well as by its source. A relation to a database outside the export, a rollup through one, and the id of any page or file outside it are never written, in the Markdown, the schema file or `_exact`.
  - The writer sorts everything it is given, so the same workspace makes the same bytes whatever order a snapshot returns it in.
  - File and folder names are claimed as they will be on disk, so no file shares a path with a folder however a file system folds case.
  - Formula and rollup columns in the CSV hold values computed at export over the exported rows only, by `packages/formula`, in UTC, as a device computes them. `_exact` keeps the formulas, not the values.
  - File names are made safe for Windows, macOS and Linux, cut to 60 bytes and deduplicated after NFC and case folding. A branch too deep or too long continues under `_deep/`, in a folder named with the page's id.
  - Each Markdown, CSV and schema file's SHA-256 is recorded in `_exact/hashes-*.jsonl`, so edits are noticed. Hashes are not a seal.
- **The reader is `packages/import/src/ours`** (`readWorkspaceExport`), beside the other open-format readers, on its own path with its own limits. It recognises the format by `workspace.yaml`, before the generic importer's checks.
  - It trusts nothing: every page, document, property, formula, view, cell, edge, comment and file is validated with the same schemas the app uses, file bytes are hashed by the reader, and anything that doesn't hold is left out and named in the result.
  - Loops of parents are broken; no property may take a database's derived title id; a view, rollup or backlink may name only what its database can reach; only values a person could write are kept, a deleted property's included; files are named and typed from their bytes as uploads are.
  - Its work is bounded by the archive, not by what the archive asks: each file is read once however many records name it, edited Markdown has its own total, and pages, rows, files, properties, views, edges and notes each have a limit.
  - An edited page is read from its Markdown, keeping the ids of unchanged blocks. An edited CSV or schema file is named and not taken; the database comes from `_exact`.
  - `remapWorkspace` gives every page, property, view, edge, thread, comment and file a new id and re-derives the ids made from them (a database's title property). People are kept only if the destination has them; comments are never by anyone.
- **Dependencies:** `packages/export` now uses `yaml` (ISC, no dependencies; approved in [decision 0008](0008-import-parsers.md)) and the workspace's own `@workspace/formula` and `@workspace/schema`. `packages/import` moves `@workspace/export` from a development dependency to a dependency, for the format's shared types and names. No new third-party package.

## Consequences

- The format has a version from the start. A reader refuses a version it doesn't know rather than guessing.
- Someone with no copy of our software can read every page, database and file. Our generic importer, given the layout without `_exact`, still makes the tree, links, databases and files; a test records what it can't take back (people, dates, toggles and callouts come back as text).
- Values in the CSV are a snapshot. A spreadsheet doesn't recompute them, and an import doesn't read them.
- Nothing here writes to a workspace or a server yet. The import (PR 2) and the export job (PR 3) build on this API.
