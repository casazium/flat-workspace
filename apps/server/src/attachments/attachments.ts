import { loadLinkAccess, loadPageAccess } from "@workspace/db/access";
import { randomBytes } from "node:crypto";
import type { ReadStream } from "node:fs";
import type { Readable } from "node:stream";
import type pg from "pg";
import { storageQuota } from "../plans/plans.ts";
import { Malware, recordVerdict, ScannerDown, SCANNING_OFF, TooManyScans, type Scanning } from "../scan/scanning.ts";
import type { FileStore } from "./files.ts";
import { mediaTypeOf, storedName, type MediaType } from "./kind.ts";
import { lookIsDue, maySeeVersionShowing, mayOpenAPageShowing, type Reader } from "./shown.ts";

export type { Reader } from "./shown.ts";

/**
 * Attachments (M4 PR 1; docs/design/m4-import.md, "Attachments"; decision 0060): files uploaded to a page, read by
 * whoever may read that page.
 *
 * Uploading needs edit access to the page, checked before the body is read and again before the upload is recorded,
 * so a share revoked mid-upload stops it. Each workspace may store `quotaBytes`, counting each distinct file once; the
 * check and the insert happen under a lock per workspace, so two uploads at once can't both squeeze under the limit.
 */

/** 25 MB a file (the plan's question 5). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** 2 GB a workspace, the free plan's storage in the proposal's pricing. */
export const DEFAULT_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
export const ATTACHMENT_ID = /^a_[A-Za-z0-9_-]{16,64}$/;

export class AttachmentError extends Error {
  override name = "AttachmentError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Attachment = { id: string; workspaceId: string; /** Its own page; null once that was deleted for good. */ pageId: string | null; hash: string; size: number; mediaType: MediaType; name: string };
export type Saved = Pick<Attachment, "id" | "size" | "mediaType" | "name">;

const NOT_FOUND = () => new AttachmentError(404, "attachment not found");

/** The page's workspace, if the person may edit the page; otherwise the refusal they get. */
async function editablePage(pool: pg.Pool | pg.PoolClient, userId: string, pageId: string): Promise<string> {
  const level = await loadPageAccess(pool, userId, pageId);
  if (level === "none") throw new AttachmentError(404, "page not found");
  if (level !== "edit") throw new AttachmentError(403, "you can only view this page");
  const page = await pool.query<{ workspace_id: string }>("SELECT workspace_id FROM app.page WHERE id = $1", [pageId]);
  return page.rows[0]!.workspace_id;
}

export type UploadOptions = {
  userId: string;
  pageId: string;
  name: string | undefined;
  body: Readable;
  maxBytes: number;
  quotaBytes: number;
  /** The malware check (M7 PR 6c); off when not given. */
  scanning?: Scanning;
  /** One file under one name for the page (decision 0160): given the one that's there when another request was first. */
  once?: boolean;
  /** Told of each file refused for malware, for the log: never the file's name or bytes. */
  found?: (finding: { workspaceId: string; hash: string; signature: string; userId: string }) => void;
};

const newId = () => `a_${randomBytes(18).toString("base64url")}`;

/**
 * Whether one more use of these bytes fits the workspace's plan, by the connection that holds the uploads' lock: bytes
 * it already stores and counts cost nothing more. Refuses with 413 when it doesn't.
 */
async function checkRoom(client: pg.PoolClient, workspaceId: string, { hash, size }: { hash: string; size: number }, quotaBytes: number): Promise<void> {
  const stored = await client.query<{ bytes: string; known: boolean }>(
    // An open import's upload counts too (M4 PR 2), so the two can't both squeeze under the quota.
    "SELECT app.workspace_attachment_bytes($1) + app.workspace_import_bytes($1) AS bytes, EXISTS (SELECT 1 FROM app.attachment WHERE workspace_id = $1 AND content_hash = $2 AND after_page IS DISTINCT FROM 'alone') AS known",
    [workspaceId, hash],
  );
  const { bytes, known } = stored.rows[0]!;
  // The plan's quota (M7 PR 1); `quotaBytes` is Free's, as the server is set up.
  const quota = await storageQuota(client, workspaceId, quotaBytes);
  if (!known && Number(bytes) + size > quota) throw new AttachmentError(413, `this workspace's storage is full: it holds ${Number(bytes)} of ${quota} bytes`);
}

/**
 * The page's own file with these bytes and this name, by the connection that holds the uploads' lock, which the daily
 * check deletes by too: it's in use again, though the page may not be saved yet.
 */
async function copyOn(client: pg.PoolClient, pageId: string, hash: string, name: string): Promise<string | undefined> {
  const { rows } = await client.query<{ id: string }>(
    "UPDATE app.attachment SET unused_days = 0 WHERE id = (SELECT id FROM app.attachment WHERE page_id = $1 AND content_hash = $2 AND name = $3 ORDER BY id LIMIT 1) RETURNING id",
    [pageId, hash, name],
  );
  return rows[0]?.id;
}

/**
 * Stores an upload and records it, or refuses it and keeps nothing. Access is checked before the body is read. The
 * file is checked for malware once it's here, before a database connection is taken (M7 PR 6c): a file with malware is
 * refused with 422, and while the scanner can't check files, every upload is refused with 503.
 */
export async function saveAttachment(
  pool: pg.Pool,
  files: FileStore,
  { userId, pageId, name, body, maxBytes, quotaBytes, scanning = SCANNING_OFF, once = false, found }: UploadOptions,
): Promise<Saved> {
  const workspaceBefore = await editablePage(pool, userId, pageId);
  const received = await files.receive(body, maxBytes);
  let checked: { engine: string | null } | null;
  const scannedAt = new Date();
  try {
    checked = await scanning.check(() => files.readReceived(received), userId);
  } catch (error) {
    await files.discard(received);
    if (error instanceof Malware) {
      found?.({ workspaceId: workspaceBefore, hash: received.hash, signature: error.signature, userId });
      throw new AttachmentError(422, `this file holds malware (${error.signature}), so it wasn't added`);
    }
    if (error instanceof ScannerDown) throw new AttachmentError(503, error.message);
    if (error instanceof TooManyScans) throw new AttachmentError(429, error.message);
    throw error;
  }
  const client = await pool.connect();
  let kept = false;
  try {
    // Again, now that the file is here: a share revoked during the upload stops it.
    // By this connection: with each upload holding one and waiting for another, a few at once would stop the server.
    const workspaceId = await editablePage(client, userId, pageId);
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [workspaceId]);
    const saved: Saved = { id: newId(), size: received.size, mediaType: mediaTypeOf(received.head), name: storedName(name, mediaTypeOf(received.head)) };
    const there = once ? await copyOn(client, pageId, received.hash, saved.name) : undefined;
    if (there !== undefined) {
      await client.query("COMMIT");
      await files.discard(received);
      kept = true;
      return { ...saved, id: there };
    }
    await checkRoom(client, workspaceId, received, quotaBytes);
    // Kept before the row commits: a failed commit leaves an unrecorded file, which the sweep removes, never a row
    // without its file.
    await files.keep(received, workspaceId);
    kept = true;
    await client.query(
      "INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [saved.id, workspaceId, pageId, received.hash, saved.size, saved.mediaType, saved.name, userId],
    );
    if (checked !== null) await recordVerdict(client, workspaceId, received.hash, { kind: "clean" }, checked.engine, scannedAt);
    await client.query("COMMIT");
    return saved;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (!kept) await files.discard(received);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The attachment and its bytes, if the reader may read its page; or, once that page is in the trash or gone, a page that
 * shows it, or `version`, a version in page history that does (decision 0159). A missing attachment, a missing file and one the
 * reader may not read all get the same 404, so the answer says nothing about what exists. `malware` says the scanner
 * found malware in it (M7 PR 6c): the caller refuses it before anything else, an ETag's 304 included.
 *
 * While the workspace's files are due a look, the answer to someone in it is 503 rather than 404: the page asks again,
 * and a device keeps the copy it has for offline use.
 */
export async function readAttachment(
  pool: pg.Pool,
  files: FileStore,
  reader: Reader,
  id: string,
  version: string | null = null,
): Promise<{ attachment: Attachment; malware: boolean; open: () => Promise<ReadStream> }> {
  if (!ATTACHMENT_ID.test(id)) throw NOT_FOUND();
  const found = await pool.query<{ workspace_id: string; page_id: string | null; live: boolean; content_hash: string; size: string; media_type: MediaType; name: string; infected: boolean }>(
    `SELECT a.workspace_id, a.page_id, p.id IS NOT NULL AND p.trashed_at IS NULL AS live, a.content_hash, a.size, a.media_type, a.name, coalesce(s.verdict = 'infected', false) AS infected
     FROM app.attachment a LEFT JOIN app.page p ON p.id = a.page_id LEFT JOIN app.file_scan s ON s.workspace_id = a.workspace_id AND s.content_hash = a.content_hash
     WHERE a.id = $1`,
    [id],
  );
  const row = found.rows[0];
  if (row === undefined) throw NOT_FOUND();
  if (row.live && row.page_id !== null) {
    const level = reader.kind === "user" ? await loadPageAccess(pool, reader.userId, row.page_id) : (await loadLinkAccess(pool, reader.linkId, row.page_id)).level;
    if (level === "none") throw NOT_FOUND();
  } else if (!(await mayOpenAPageShowing(pool, reader, row.workspace_id, id)) && (version === null || !(await maySeeVersionShowing(pool, reader, row.workspace_id, id, version)))) {
    if (await lookIsDue(pool, reader, row.workspace_id)) throw new AttachmentError(503, "this file is being looked for: ask again in a moment");
    throw NOT_FOUND();
  }
  const attachment: Attachment = { id, workspaceId: row.workspace_id, pageId: row.page_id, hash: row.content_hash, size: Number(row.size), mediaType: row.media_type, name: row.name };
  return {
    attachment,
    malware: row.infected,
    open: async () => {
      const stream = await files.open(row.workspace_id, row.content_hash);
      if (stream === null) throw NOT_FOUND();
      return stream;
    },
  };
}

export type CopyOptions = Omit<UploadOptions, "name" | "body" | "once"> & { /** The file that was pasted. */ id: string };

/**
 * The page's own copy of a file pasted on it (decision 0160), so that whoever may open the page sees it, and it goes
 * with the page. Needs what a download and an upload would need: read access to the file, and edit access to the page.
 *
 * In one workspace the copy is a row naming the same stored bytes. From another workspace the bytes are stored again,
 * exactly as if the person had downloaded the file and uploaded it here, since workspaces never share files.
 * A page has one copy of a file under one name, however often it is pasted; its own files are given back as they are.
 */
export async function copyAttachment(pool: pg.Pool, files: FileStore, { id, ...upload }: CopyOptions): Promise<Saved> {
  const { userId, pageId, quotaBytes } = upload;
  const workspaceId = await editablePage(pool, userId, pageId);
  const { attachment, malware, open } = await readAttachment(pool, files, { kind: "user", userId }, id);
  if (malware) throw new AttachmentError(422, "this file was found to hold malware, so it can't be copied");
  const { hash, size, mediaType, name } = attachment;
  if (attachment.pageId === pageId) return { id, size, mediaType, name };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [workspaceId]);
    let mine = await copyOn(client, pageId, hash, name);
    // Before the bytes are read, when they'd have to be stored again: a full workspace costs no work.
    if (mine === undefined) await checkRoom(client, workspaceId, attachment, quotaBytes);
    if (mine === undefined && attachment.workspaceId === workspaceId) {
      // Only while the file is still recorded: then its bytes are still kept.
      const made = await client.query<{ id: string }>(
        `INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name, created_by)
         SELECT $1, a.workspace_id, $3, a.content_hash, a.size, a.media_type, a.name, $4 FROM app.attachment a WHERE a.id = $2 RETURNING id`,
        [newId(), id, pageId, userId],
      );
      mine = made.rows[0]?.id;
      if (mine === undefined) throw NOT_FOUND();
    }
    await client.query("COMMIT");
    if (mine !== undefined) return { id: mine, size, mediaType, name };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const body = await open();
  // It may fail before anything reads it, and a failure nobody listens for would stop the server.
  body.on("error", () => {});
  try {
    return await saveAttachment(pool, files, { ...upload, name, body, once: true });
  } finally {
    // Refused before it was read, it would stay open.
    body.destroy();
  }
}

/** Whether any attachment row still names this file. */
export async function fileUsed(pool: pg.Pool, workspaceId: string, hash: string): Promise<boolean> {
  const found = await pool.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1 AND content_hash = $2 LIMIT 1", [workspaceId, hash]);
  return (found.rowCount ?? 0) > 0;
}

/** How long a file is kept once no row uses it, so a database restored up to a week back still finds it (M7 PR 5). */
export const UNUSED_KEEP_DAYS = 7;

/**
 * For the file store's sweep: removes this file with `remove` if no row has used it for `days`, and says whether it did.
 * The first time it's found unused, that moment is recorded (`app.attachment_unused`); a row using it again forgets it,
 * here and by trigger at once.
 *
 * It all happens under the lock uploads and imports hold while they keep a file and add its row, so a file is never
 * removed between those two steps, and an upload still in flight is never mistaken for none.
 */
export async function fileDeletable(
  pool: pg.Pool,
  workspaceId: string,
  hash: string,
  options: { now?: Date; days?: number; remove?: () => Promise<void> } = {},
): Promise<boolean> {
  const now = options.now ?? new Date();
  const days = options.days ?? UNUSED_KEEP_DAYS;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [workspaceId]);
    const used = await client.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1 AND content_hash = $2 LIMIT 1", [workspaceId, hash]);
    if ((used.rowCount ?? 0) > 0) {
      await client.query("DELETE FROM app.attachment_unused WHERE workspace_id = $1 AND content_hash = $2", [workspaceId, hash]);
      await client.query("COMMIT");
      return false;
    }
    await client.query("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [workspaceId, hash, now]);
    const { rows } = await client.query<{ since: Date }>("SELECT since FROM app.attachment_unused WHERE workspace_id = $1 AND content_hash = $2", [workspaceId, hash]);
    if (now.getTime() - rows[0]!.since.getTime() < days * 24 * 60 * 60 * 1000) {
      await client.query("COMMIT");
      return false;
    }
    await client.query("DELETE FROM app.attachment_unused WHERE workspace_id = $1 AND content_hash = $2", [workspaceId, hash]);
    // Its scan goes with it (M7 PR 6c): the same bytes added again are scanned again.
    await client.query("DELETE FROM app.file_scan WHERE workspace_id = $1 AND content_hash = $2", [workspaceId, hash]);
    // Still under the lock: if removing fails, the record stays and the next sweep tries again.
    await options.remove?.();
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

