# 0060: Attachments: files on a disk volume, by content hash, read through their page's access

- Status: accepted
- Date: 2026-12-10
- Evidence: `packages/db/migrations/0018_attachments.sql`, `packages/db/src/access.ts`; `apps/server/src/attachments/` (store, kinds, routes' logic) and `app.ts`, `config.ts`, `bin.ts`; `packages/editor/src/tiptap/attachments.ts`; `apps/web/src/attachments/`, `src/offline/sw.ts`, `src/workspace/PageEditor.tsx`, `SlashMenu.tsx`, `src/links/LinkPage.tsx`; `deploy/`
- Plan: [M4](../design/m4-import.md), PR 1 of 5 (answer 2: attachments in M4, on a disk volume; these are M1b's uploads)

## Context

Our schema has had `image` blocks with an `attachmentId` and `file` blocks since M1, but nothing could store a file. M4's imports bring images and files along, and people expect to paste a screenshot into a page. The plan settles the storage: a disk volume, not a cloud bucket, so a self-hosted deploy needs nothing more than Docker; the import answer counts files toward a workspace's storage.

Two things make files harder than rows. Anyone who can read a page must be able to read its images, including guests and read-only links' viewers, who have no session cookie. And a file a person uploads is served from our origin, so a file that a browser would run (HTML, SVG) must never run as this site.

## Decision

- **An attachment belongs to one page.** `app.attachment` holds its id (`a_` and 24 random base64url characters), workspace, page, SHA-256, size, media type and name. A trigger refuses a page in another workspace; deleting a page deletes its attachments' rows. Reading an attachment needs read access to its page, decided by the same loaders as `apps/sync` (`loadPageAccess`, `loadLinkAccess`, moved to `@workspace/db/access` so both services share them). Uploading needs edit access, checked before the body is read and again before it's recorded, so access revoked during an upload stops it.
- **Bytes on disk by content hash, per workspace.** `ATTACHMENTS_DIR/files/<sha256 of the workspace id>/<2>/<hash>`. The same file uploaded twice in a workspace is stored and counted once; workspaces never share files, so one can't learn what another stores. The body streams to a temp file while it's hashed and counted; past 25 MB the rest is read and dropped (up to a few times the limit, then cut off) so the client gets a 413. The file is moved into place before its row commits; a failed upload leaves no temp file.
- **Storage limit per workspace**: 2 GB unless `WORKSPACE_STORAGE_GB` says otherwise, counted over distinct files (`app.workspace_attachment_bytes`). The check and the insert run under an advisory lock per workspace, so uploads at once can't pass it together. A file the workspace already stores always fits.
- **Kinds are sniffed, never trusted.** The first bytes decide: PNG, JPEG, GIF and WebP are images, served inline; everything else, SVG and HTML included, is `application/octet-stream` and served as a download. The client's content type is ignored, and the upload route takes only `application/octet-stream`, so a cross-site form can't post one.
- **Serving** (`GET /api/attachments/:id`): with the session cookie, or with a read-only link's sync token as `Authorization: Bearer`. The response has `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`, a `Content-Disposition` with the cleaned name, `Cache-Control: private, no-cache` and the hash as ETag, so a browser revalidates each time and access is checked each time. An unknown id, a missing file and no access all answer the same 404.
- **Names** keep only their last path part, are NFC, lose control, format and line-separator characters, and are cut at 255 characters without splitting one; an empty name becomes "file".
- **A daily sweep** deletes files no row names and temp files older than a day. A file reused by a new upload is touched, so the sweep never deletes one being reused.
- **In the editor**, the app passes an `AttachmentSource`: where an attachment's bytes are read, and, where the reader may edit, how files are uploaded. Pasting or dropping files, or the slash menu's Upload, stores them one by one and inserts an image or file block for each once stored; a failed one is skipped and the page says why. An image that can't load shows its description instead.
- **Read-only links** fetch each file with the link's token and show it from a blob URL, released when the page closes. The `/s/` page's policy allows `blob:` images.
- **Offline**: the service worker asks the network first for `/api/attachments/:id` and keeps what it gets, within 200 MB, oldest first out; a 401, 403 or 404 deletes the kept copy. Requests with an `Authorization` header (link viewers) are never kept. The app deletes the copies at sign-out and when someone else signs in on the device. Uploading needs a connection, and says so.
- **Deploy**: an `attachments` volume at `/var/lib/attachments`, owned by the server's user; back it up with the database.

## Alternatives considered

- **Object storage (S3-compatible)**: better for many servers, but a self-hosted deploy would need a second service. The store is behind an interface (`FileStore`), so a bucket can replace the disk without changing the routes.
- **Files in Postgres**: simple backups, but large rows bloat the database PowerSync replicates from, and streaming is harder.
- **Signed URLs instead of checking access on each read**: cacheable, but a URL leaked or kept would outlive revoked access.
- **Trusting the browser's content type**: a renamed HTML file would be served as `text/html` from our origin.

## Consequences

- Since [0151](0151-removed-files.md), a file taken out of its page is deleted after 30 days on no page, once page history no longer shows it. Before, it stayed as long as its page.
- A file two pages show belongs to one of them, whose readers see it on both. Since [0159](0159-files-outlive-their-page.md), once that page is in the trash or gone, the other page's readers do. Pasting an image or file block doesn't work yet; giving the page it is pasted on a record of its own is left to a later PR.
- Images of pages shared with a guest are readable by the guest, and through a read-only link by anyone holding it, exactly as the page's text is.
- An attachment copy kept for offline use stays on the device after access to its page is revoked, until sign-out or the budget pushes it out, though the page's own copy is deleted then. Only the person who could read it before has it.
- Storage counts don't include page bodies or rows yet; the import PRs count imported files against the same limit.
