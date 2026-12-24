import { Server, type Connection, type Document, type Extension } from "@hocuspocus/server";
import { BODY, decodeDoc, DocumentError } from "@workspace/editor";
import type { Duplex } from "node:stream";
import type pg from "pg";
import * as Y from "yjs";
import { Authors } from "./authors.ts";
import { edit } from "./capture.ts";
import { copyDoc, GateRejection, PAGE_FULL, REJECTED, RESYNC, UpdateGate, type GateOptions } from "./gate.ts";
import { LINK_AUDIENCE, TokenError, verifyToken, type AgentNote, type KeepKind } from "@workspace/tokens";
import { asksHealth, healthCheck, type HealthOptions } from "./health.ts";
import { mentionsIn, recordMentions } from "./mentions.ts";
import { CorruptPage, isValid, repair } from "./repair.ts";
import { acquire, append, compact, createBody, Fenced, load, PageNotFound, recordRepair } from "./store.ts";
import { listenForAccess, type NoticeListener } from "./notices.ts";
import { keepPresenceFromUserless, noteClient } from "./presence.ts";
import type { Before } from "./history.ts";
import { PageWriter, type Credit } from "./writer.ts";
import type { AccessNotice } from "@workspace/db";
import type { LinkLevel } from "./access.ts";

/**
 * Spike C's collaboration server (design sections 1.2 to 1.5): Hocuspocus with access checks, the update
 * gate, an update log with compaction in Postgres, fencing, and "persisted" acknowledgements.
 *
 * A per-document close reaches the provider with only its reason string, so every reason starts with its code.
 */

export const EXPIRED = 4401;
export const REVOKED = 4403;
export const GONE = 4404;
export const TOO_MANY = 4429;
/** Access changed between view and edit: reopen, keeping unsent text for recovery (M2 PR 6b). */
export const LEVEL_CHANGED = 4430;
/** The stored page can't be read; retrying won't help. */
export const UNREADABLE = 4500;

/** What a person may do with a page body. Comment (M5) is view-only here: comments aren't in the body. */
export type Access = "edit" | "comment" | "view" | "none";
/** Whether a check's answer opens the body at all: a level it doesn't know is refused, as none is. */
const opens = (level: Access): boolean => level === "edit" || level === "comment" || level === "view";

/** Who is asking, from the verified token: a user, and nothing about what they may reach (M2 PR 6a). */
export type Identity = { userId: string };

export type ServerOptions = {
  pool: pg.Pool;
  /** Signs and verifies tokens; `checkSecret` from `@workspace/tokens` decides which secrets a deployment may use. */
  tokenSecret: string;
  audience?: string;
  access: (identity: Identity, pageId: string) => Access | Promise<Access>;
  /**
   * What a read-only link gives on a page (M2 PR 12b). Without it, link tokens are refused like any token for another
   * audience.
   */
  linkAccess?: (linkId: string, pageId: string) => LinkLevel | Promise<LinkLevel>;
  /**
   * Whether the user is a guest in the page's workspace (M2 PR 14d): a guest is sent no other guest's presence.
   * Without it, nobody is taken for a guest.
   */
  isGuest?: (userId: string, pageId: string) => boolean | Promise<boolean>;
  /** At most this many link viewers on one page at once; more are refused with TOO_MANY. */
  maxLinkViewers?: number;
  port?: number;
  /** The interface to listen on; Hocuspocus listens on all of them when this is unset. */
  address?: string;
  gate?: GateOptions;
  /** Compact after this many rows since the last compaction. */
  compactEvery?: number;
  /** Compact after this long without changes. */
  idleMs?: number;
  historyIntervalMs?: number;
  /** Look for new mentions after this long without changes (M5 PR 2). */
  mentionQuietMs?: number;
  /** Compare shadow and live document every N handled messages (0 = never). */
  selfCheckEvery?: number;
  rejectLimit?: { max: number; windowMs: number; blockMs: number };
  /**
   * What one person may send to one page in `windowMs` (decision 0114): at most `bytes` of updates in at most `updates`
   * messages. Past it they're kept out for `blockMs`, like after refused edits, and the device keeps what it has.
   */
  writeLimit?: { bytes: number; updates: number; windowMs: number; blockMs: number; agentBytes?: number };
  retryBaseMs?: number;
  now?: () => number;
  /** How the health check waits and keeps its answer; tests shorten both. */
  health?: HealthOptions;
  extensions?: Extension[];
  /**
   * Listen for access notices from apps/server and re-check the connections they name (M2 PR 6b). On by default;
   * `false` only for tests that need no database listener.
   */
  listen?: boolean;
  /** How long the listener waits before reconnecting. */
  listenRetryMs?: number;
  /** For tests: replace the store's append. */
  appendRow?: typeof append;
};

/**
 * `generation` is the user's forced-revocation count for this page (`revoke`); `stamp` is the access-notice count
 * that applied to this user and page when access was last checked. A changed generation closes the connection; a
 * changed stamp checks access again.
 */
/**
 * `keep`: the page is kept as a version just before this connection first changes it (M5 PR 4), by a restore, whose
 * mentions are nobody's news, or a re-import; `kept` once it has been. For an agent (`agent` says how it was reached:
 * M6 PR 2b), around every change, and its mentions are nobody's news either.
 * `guest` says the user is a guest in the page's workspace, and `clientId` is the Yjs client the connection publishes
 * presence for: both decide what presence it is sent (presence.ts).
 */
type Context = { keep?: KeepKind; agent?: AgentNote; kept?: boolean; sid?: string; userId?: string; name?: string; exp?: number; generation?: number; stamp?: number; linkId?: string; root?: string | null; maker?: string | null; guest?: boolean; clientId?: number };

/** A brand-new body: an empty Yjs document, which reads as a page with one empty paragraph. */
const EMPTY_BODY = Y.encodeStateAsUpdate(new Y.Doc());

/** A compaction put off: the page's document holds a change that must be stored first. */
class NotYet extends Error {
  override name = "NotYet";
}

export type PageState = {
  pageId: string;
  document: Document;
  gate: UpdateGate;
  writer: PageWriter;
  epoch: number;
  compactedRows: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  compacting: Promise<void> | null;
  /** Who sent each Yjs client's items, and who the update being applied now is from (null: the server's own). */
  authors: Authors;
  incoming: Credit | null;
  /** The body has changed since its mentions were last recorded; `since` is when it first did. */
  mentions: { due: boolean; since: number; timer: ReturnType<typeof setTimeout> | null; looking: Promise<void> | null };
  unloadQueued: boolean;
  messages: number;
};

export type Metrics = { rejected: number; resyncs: number; compactions: number; repairs: number; fenced: number; shadowRebuilds: number; writeErrors: number; mentionsTold: number };

/** The message a client receives as JSON over the stateless channel. */
export type ServerNote = { t: "accepted"; n: number; persisted: number } | { t: "persisted"; n: number };

/** A resync is allowed this many times as often as a rejection. */
const RESYNC_WEIGHT = 10;

/** A page that is never quiet has its mentions looked at this often all the same. */
export const MENTION_MAX_WAIT_MS = 15_000;

const closing = (code: number, reason: string) => ({ code, reason: `${code} ${reason}` });

/** Link viewers allowed on one page at once, by default: enough for a page posted to a team, not for a crowd. */
export const MAX_LINK_VIEWERS = 100;
/** Why someone is kept out of a page a while: too many refused edits, or too many edits at once. */
const TOO_MANY_EDITS = "too many edits to this page; try again in a few minutes";
/** Far above typing (about 600 updates a minute) or pasting (8 MB at most at once); see decision 0114. */
export const WRITE_LIMIT = { bytes: 16 * 1024 * 1024, updates: 3_000, windowMs: 60_000, blockMs: 60_000, agentBytes: 64 * 1024 * 1024 };
/** Marks an agent's own counts apart from its person's. */
const AGENT = "\u0001agent";

export async function startPageServer(options: ServerOptions) {
  const { pool, access } = options;
  const now = options.now ?? Date.now;
  const compactEvery = options.compactEvery ?? 100;
  const idleMs = options.idleMs ?? 5 * 60 * 1000;
  const mentionQuietMs = options.mentionQuietMs ?? 2_000;
  const keeping = { historyIntervalMs: options.historyIntervalMs };
  const selfCheckEvery = options.selfCheckEvery ?? 100;
  const limit = options.rejectLimit ?? { max: 3, windowMs: 60_000, blockMs: 5 * 60_000 };
  const writeLimit = options.writeLimit ?? WRITE_LIMIT;
  /** Each person's writes to each page, in 60 slots across the window: which slot of time each holds, and its counts. */
  const writes = new Map<string, { slot: number[]; updates: number[]; bytes: number[] }>();
  const SLOTS = 60;
  /** Keys with a look already scheduled by forgetLater. */
  const forgetting = new Set<string>();
  const appendRow = options.appendRow ?? append;
  const maxLinkViewers = options.maxLinkViewers ?? MAX_LINK_VIEWERS;
  const maxUpdateBytes = options.gate?.maxUpdateBytes ?? 8 * 1024 * 1024;

  const states = new WeakMap<Document, PageState>();
  const presenceOwner = new WeakMap<Connection<Context>, number>();
  // Whose each Yjs client id on a page is, for as long as the page is loaded, so nobody can take another person's id:
  // with it they would be sent that person's presence (a guest, another guest's) and could replace or remove it. The id
  // stays theirs while they reconnect, so any of their own connections may take it up again, and nobody else's.
  const presenceClaims = new WeakMap<object, Map<number, string>>();
  /** Claims `clientId` on the page for `userId`; false if it is someone else's. */
  function claimClient(document: object, userId: string, clientId: number): boolean {
    let claims = presenceClaims.get(document);
    if (claims === undefined) presenceClaims.set(document, (claims = new Map()));
    const holder = claims.get(clientId);
    if (holder !== undefined && holder !== userId) return false;
    claims.set(clientId, userId);
    return true;
  }
  const byName = new Map<string, PageState>();
  const connections = new Map<string, Set<Connection<Context>>>();
  /** Link viewers' connections, by page (M2 PR 12b). They name no user, so they aren't in `connections`. */
  const linkConnections = new Map<string, Set<Connection<Context>>>();
  const rejections = new Map<string, { at: number[]; blockedUntil: number }>();
  const metrics: Metrics = { rejected: 0, resyncs: 0, compactions: 0, repairs: 0, fenced: 0, shadowRebuilds: 0, writeErrors: 0, mentionsTold: 0 };
  const key = (userId: string, pageId: string) => `${userId}\0${pageId}`;
  const generations = new Map<string, number>();
  const generation = (userId: string, pageId: string) => generations.get(key(userId, pageId)) ?? 0;
  /**
   * Access notices bump counters, each only ever upward, so their sum changes whenever any of them does: one for
   * every connection (a workspace-wide notice, or the listener reconnecting after it may have missed some), one per
   * user and one per page.
   */
  let everyone = 0;
  const userNotices = new Map<string, number>();
  const pageNotices = new Map<string, number>();
  const stampOf = (userId: string, pageId: string) => everyone + (userNotices.get(userId) ?? 0) + (pageNotices.get(pageId) ?? 0);
  /**
   * Every notice received. A link viewer's connection checks again after any of them: which notices concern it
   * depends on the link's own page, which is known only once its access is checked, and link viewers send little.
   */
  let allNotices = 0;
  const stampFor = (context: Context, pageId: string) => (context.linkId !== undefined ? allNotices : stampOf(context.userId as string, pageId));
  const linkLevel = options.linkAccess;
  const guestOf = async (userId: string, pageId: string) => (options.isGuest === undefined ? false : (await options.isGuest(userId, pageId)) === true);
  /** The connection's level on a page now, its user's or its link's, and for a link, who made it now. */
  async function levelFor(context: Context, pageId: string): Promise<{ level: Access; maker?: string | null }> {
    if (context.linkId === undefined) return { level: await access({ userId: context.userId as string }, pageId) };
    if (linkLevel === undefined) return { level: "none" };
    const found = await linkLevel(context.linkId, pageId);
    return { level: found.level === "view" ? "view" : "none", maker: found.maker };
  }
  const bump = (map: Map<string, number>, id: string) => map.set(id, (map.get(id) ?? 0) + 1);
  /**
   * Whether the browser session a person's token came from is still live (M7 PR 6b): signed out, ended from the list
   * of sessions, ended by signing in again or by the operator, or past its end, and it isn't. Tokens made on the
   * server name no session and pass.
   */
  async function sessionLive(context: Context): Promise<boolean> {
    if (context.sid === undefined) return true;
    const found = await pool.query('SELECT 1 FROM auth."session" WHERE id = $1 AND "userId" = $2 AND "expiresAt" > now()', [context.sid, context.userId]);
    return found.rowCount === 1;
  }

  type Close = { code: number; reason: string };
  /** Checks in flight, which a connection's messages wait for: none is applied on access that may be gone. */
  const checking = new WeakMap<Connection<Context>, Promise<Close | null>>();
  /**
   * Checks a connection's access again, and says how it must close, or null if it may stay. Access gone closes it
   * with REVOKED; a change between view and edit with LEVEL_CHANGED, so the client reopens at the new level.
   */
  function recheck(connection: Connection<Context>, pageId: string): Promise<Close | null> {
    const stamp = stampFor(connection.context, pageId);
    connection.context.stamp = stamp;
    const check = (async () => {
      // EXPIRED, not REVOKED: the app asks for a new token, gets a 401 and goes to sign-in.
      if (!(await sessionLive(connection.context))) return closing(EXPIRED, "session ended");
      const { level, maker } = await levelFor(connection.context, pageId);
      // The maker can change (an account deleted hands its links on), so the next notice looks for the new one; but
      // only from the latest check, so one started earlier and answering later can't put back the old maker.
      if (maker !== undefined && connection.context.stamp === stamp) connection.context.maker = maker;
      if (!opens(level)) return closing(REVOKED, "access revoked");
      // A role may have changed with the notice: a member made a guest stops seeing other guests, and the reverse.
      if (connection.context.linkId === undefined) {
        const guest = await guestOf(connection.context.userId as string, pageId);
        connection.context.guest = guest;
        if (connection.context.clientId !== undefined) noteClient(connection.document, connection.context.clientId, guest);
      }
      if ((level !== "edit") !== connection.readOnly) return closing(LEVEL_CHANGED, level !== "edit" ? "access changed to view only" : "access changed to edit");
      return null;
    })();
    checking.set(connection, check);
    const done = () => {
      if (checking.get(connection) === check) checking.delete(connection);
    };
    check.then(done, done);
    return check;
  }

  /** Re-checks an open connection and closes it if it must; a failed check leaves it open until its next message. */
  function recheckOpen(connection: Connection<Context>, pageId: string): void {
    recheck(connection, pageId).then(
      (close) => {
        if (close !== null) connection.close(close);
      },
      (error) => {
        // The stamp is already current, so put it back: the next message checks again.
        connection.context.stamp = -1;
        console.error(`access re-check failed for ${pageId}`, (error as Error).message);
      },
    );
  }

  function forEachOpen(match: (userId: string, pageId: string) => boolean): void {
    for (const [k, set] of connections) {
      const [userId, pageId] = k.split("\0") as [string, string];
      if (match(userId, pageId)) for (const connection of set) recheckOpen(connection, pageId);
    }
  }

  /** Re-checks link viewers whose page, whose link's own page, or whose link's maker `match` names. */
  function forEachLinkOpen(match: (pageId: string, root: string | null, maker: string | null) => boolean): void {
    for (const [pageId, set] of linkConnections) {
      for (const connection of set) if (match(pageId, connection.context.root ?? null, connection.context.maker ?? null)) recheckOpen(connection, pageId);
    }
  }

  async function onNotice(notice: AccessNotice): Promise<void> {
    allNotices++;
    if ("users" in notice) {
      const users = new Set(notice.users);
      for (const id of users) bump(userNotices, id);
      forEachOpen((userId) => users.has(userId));
      // A link works only while its maker may make links: removed, made a guest, or deleted, and its viewers close.
      forEachLinkOpen((_, __, maker) => maker !== null && users.has(maker));
    } else if ("pages" in notice) {
      const pages = new Set(notice.pages);
      for (const id of pages) bump(pageNotices, id);
      forEachOpen((_, pageId) => pages.has(pageId));
      // A change to a link names the page it was made on; its viewers may be on pages under it.
      forEachLinkOpen((pageId, root) => pages.has(pageId) || (root !== null && pages.has(root)));
    } else {
      // Pages still loading aren't in `connections` yet; the global count makes them check at their next step.
      everyone++;
      const open = [...new Set([...[...connections.keys()].map((k) => k.split("\0")[1]!), ...linkConnections.keys()])];
      if (open.length === 0) return;
      const inWorkspace = await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND id = ANY($2)", [notice.workspace, open]);
      const ids = new Set(inWorkspace.rows.map((r) => r.id));
      forEachOpen((_, pageId) => ids.has(pageId));
      forEachLinkOpen((pageId) => ids.has(pageId));
    }
  }

  const isBlocked = (userId: string, pageId: string) => (rejections.get(key(userId, pageId))?.blockedUntil ?? 0) > now();

  function noteRejection(userId: string, pageId: string, max = limit.max): void {
    const k = key(userId, pageId);
    const entry = rejections.get(k) ?? { at: [], blockedUntil: 0 };
    const t = now();
    entry.at = [...entry.at.filter((a) => t - a < limit.windowMs), t];
    if (entry.at.length >= max) {
      entry.blockedUntil = t + limit.blockMs;
      entry.at = [];
    }
    rejections.set(k, entry);
  }

  /**
   * Counts a write and says whether it's within the limit. Past it, the person is kept out of the page a while and all
   * their connections to it close; the count stays, so reconnecting doesn't start a new window.
   */
  function noteWrite(userId: string, pageId: string, bytes: number, agent = false): boolean {
    // An agent has a budget of its own: going past it keeps out the agent, not its person's own editor.
    const k = key(agent ? userId + AGENT : userId, pageId);
    forgetLater(key(userId, pageId), k);
    const t = now();
    const slotMs = writeLimit.windowMs / SLOTS;
    const current = Math.floor(t / slotMs);
    const entry = writes.get(k) ?? { slot: new Array<number>(SLOTS).fill(-1), updates: new Array<number>(SLOTS).fill(0), bytes: new Array<number>(SLOTS).fill(0) };
    const i = current % SLOTS;
    if (entry.slot[i] !== current) {
      entry.slot[i] = current;
      entry.updates[i] = 0;
      entry.bytes[i] = 0;
    }
    entry.updates[i]! += 1;
    entry.bytes[i]! += bytes;
    writes.set(k, entry);
    let updates = 0;
    let total = 0;
    for (let j = 0; j < SLOTS; j++) {
      if (current - entry.slot[j]! >= SLOTS) continue;
      updates += entry.updates[j]!;
      total += entry.bytes[j]!;
    }
    if (updates <= writeLimit.updates && total <= (agent ? (writeLimit.agentBytes ?? WRITE_LIMIT.agentBytes) : writeLimit.bytes)) return true;
    const blocked = rejections.get(k) ?? { at: [], blockedUntil: 0 };
    blocked.blockedUntil = Math.max(blocked.blockedUntil, t + writeLimit.blockMs);
    rejections.set(k, blocked);
    for (const connection of [...(connections.get(key(userId, pageId)) ?? [])]) {
      if ((connection.context.keep === "agent") === agent) connection.close(closing(TOO_MANY, TOO_MANY_EDITS));
    }
    return false;
  }

  /**
   * Forgets counts kept under `k` once nothing in them can matter any more: no connection of the person (`person`) to the
   * page is open, every write counted is outside the window, and no block or refusal still counts. Looks again later
   * until then.
   */
  function forgetLater(person: string, k: string): void {
    if (forgetting.has(k)) return;
    forgetting.add(k);
    const look = () => {
      const t = now();
      const entry = writes.get(k);
      const current = Math.floor(t / (writeLimit.windowMs / SLOTS));
      const writing = entry !== undefined && entry.slot.some((slot) => current - slot < SLOTS);
      const refused = rejections.get(k);
      const holding = refused !== undefined && (refused.blockedUntil > t || refused.at.some((a) => t - a < limit.windowMs));
      if (connections.has(person) || writing || holding) {
        setTimeout(look, Math.max(writeLimit.windowMs, limit.windowMs)).unref();
        return;
      }
      forgetting.delete(k);
      writes.delete(k);
      rejections.delete(k);
    };
    setTimeout(look, Math.max(writeLimit.windowMs, limit.windowMs)).unref();
  }

  function compactNow(state: PageState): Promise<void> {
    state.compacting ??= (async () => {
      if (!state.gate.inSync()) {
        metrics.shadowRebuilds++;
        state.gate.rebuild();
      }
      const rowsAtStart = state.writer.rows;
      try {
        await compact(
          pool,
          state.pageId,
          state.epoch,
          () => {
            // The document has a restore whose version of the page before isn't kept yet. Storing it now, then failing to
            // store that, would leave the page before nowhere. Its row lands next, and compaction is due again.
            if (state.writer.keeping) throw new NotYet();
            const bytes = Y.encodeStateAsUpdate(state.document);
            // An exact measure of the page's size, which deletions may have shrunk since the gate's last.
            state.gate.resize(bytes.length);
            return bytes;
          },
          keeping,
        );
        state.compactedRows = rowsAtStart;
        metrics.compactions++;
      } catch (error) {
        if (error instanceof Fenced || error instanceof PageNotFound) onFenced(state, error);
        else if (!(error instanceof NotYet)) console.error(`compaction failed for ${state.pageId}`, error);
      }
    })().finally(() => {
      state.compacting = null;
    });
    return state.compacting;
  }

  function onFenced(state: PageState, error: Fenced | PageNotFound): void {
    state.writer.stop();
    const gone = error instanceof PageNotFound;
    if (!gone) metrics.fenced++;
    const close = gone ? closing(GONE, "page deleted") : closing(RESYNC, "page moved to another server");
    for (const connection of [...state.document.connections.keys()]) connection.close(close);
    void server.hocuspocus.unloadDocument(state.document).catch(() => {});
  }

  /**
   * Idle means no edits and no pending writes for `idleMs`. Rows are counted only once Postgres has them, so a
   * timer that fires while a write is still pending waits for the writer, then starts the idle period again;
   * otherwise a row landing after the delay would never be compacted.
   */
  function touch(state: PageState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (state.writer.pending) {
        void state.writer.idle().then(() => {
          // Not if the page was released or fenced meanwhile, or a newer edit has already restarted the timer.
          if (byName.get(state.pageId) === state && !state.writer.fenced && state.idleTimer === null) touch(state);
        });
        return;
      }
      if (state.writer.rows > state.compactedRows) void compactNow(state);
    }, idleMs);
    state.idleTimer.unref();
  }

  /**
   * Records the page's mentions and tells people newly mentioned, once every change so far is stored, so nobody hears
   * of a mention that a crash then loses. One look at a time; a change during one is looked at after it.
   */
  function lookForMentions(state: PageState): Promise<void> {
    const m = state.mentions;
    if (m.timer) clearTimeout(m.timer);
    m.timer = null;
    m.looking ??= (async () => {
      await state.writer.idle();
      if (state.writer.fenced || !m.due) return;
      m.due = false;
      try {
        const { told } = await recordMentions(pool, state.pageId, state.epoch, mentionsIn(state.document.getXmlFragment(BODY)), (client, clock) => state.authors.of(client, clock));
        metrics.mentionsTold += told;
      } catch (error) {
        if (error instanceof Fenced || error instanceof PageNotFound) return onFenced(state, error);
        // Still due: looked at again after a quiet spell, or as the page closes. The wait starts over, or a page that has
        // been due a while would try again at once, and again.
        m.due = true;
        m.since = now();
        console.error(`looking for mentions failed for ${state.pageId}`, (error as Error).message);
      }
    })().finally(() => {
      m.looking = null;
      // Changed during the look, or it failed: look again after the next quiet spell.
      if (m.due && m.timer === null && !state.writer.fenced && byName.get(state.pageId) === state) touchMentions(state);
    });
    return m.looking;
  }

  function touchMentions(state: PageState): void {
    const m = state.mentions;
    const t = now();
    if (!m.due) m.since = t;
    m.due = true;
    if (m.timer) clearTimeout(m.timer);
    const wait = Math.max(0, Math.min(mentionQuietMs, m.since + Math.max(MENTION_MAX_WAIT_MS, mentionQuietMs) - t));
    m.timer = setTimeout(() => void lookForMentions(state), wait);
    m.timer.unref();
  }

  function queueUnload(state: PageState): void {
    if (state.unloadQueued) return;
    state.unloadQueued = true;
    void state.writer.idle().then(() => {
      state.unloadQueued = false;
      return server.hocuspocus.unloadDocument(state.document);
    });
  }

  function release(state: PageState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = null;
    if (state.mentions.timer) clearTimeout(state.mentions.timer);
    state.mentions.timer = null;
    state.gate.destroy();
    if (byName.get(state.pageId) === state) byName.delete(state.pageId);
  }

  /** Applies a connection's update if the gate accepts it, as its user's: what it adds is theirs whatever it claims. */
  function checkFrom(state: PageState, payload: Uint8Array, connection: Connection<Context>) {
    const user = connection.context.userId as string;
    const keep = connection.context.keep;
    let claimed: ReturnType<Authors["claims"]> = [];
    try {
      // What a restore brings back isn't written by whoever restored it, and an agent's mentions aren't the person's
      // (M6, question 4): they tell nobody.
      if (keep !== "restore" && keep !== "agent") claimed = state.authors.claims(state.document, payload, user);
    } catch {
      // Not an update Yjs can read: the gate says so below.
    }
    const agent = connection.context.agent;
    // An agent keeps the page around every change it makes; the others only before their first.
    const before: Before | undefined =
      keep === "agent" && agent !== undefined
        ? { kind: "agent", snapshot: Y.encodeStateAsUpdate(state.document), agent }
        : keep === undefined || keep === "agent" || connection.context.kept === true
          ? undefined
          : { kind: keep, snapshot: Y.encodeStateAsUpdate(state.document) };
    state.incoming = { author: user, spans: claimed, ...(before === undefined ? {} : { before }) };
    try {
      const result = state.gate.check(payload, { source: "connection", connection });
      state.authors.credit(user, claimed);
      // Taken by the change it came before. A handshake that changed nothing leaves it for the next.
      if (state.incoming.before === undefined && keep !== undefined) connection.context.kept = true;
      return result;
    } finally {
      state.incoming = null;
    }
  }

  const healthNow = healthCheck(options.pool, options.health);
  const server = new Server<Context>({
    port: options.port ?? 0,
    ...(options.address === undefined ? {} : { address: options.address }),
    quiet: true,
    stopOnSignals: false,
    // We don't use onStoreDocument (the writer persists every update), so don't let its debounce delay unloads.
    debounce: 0,
    extensions: options.extensions ?? [],
    websocketOptions: { maxPayload: maxUpdateBytes + 64 * 1024 },

    // A request that isn't a WebSocket upgrade gets a plain answer of ours (M7 PR 6d; V4.1.1), typed with its charset,
    // instead of Hocuspocus's welcome. Rejecting with no reason is what tells Hocuspocus the answer is sent: a reason
    // would be thrown again from its request handler.
    async onRequest({ request, response }) {
      const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      // The one plain request with an answer: a monitor's (decision 0137).
      if (asksHealth(request.method, request.url)) {
        const health = await healthNow();
        response.writeHead(health.ok ? 200 : 503, { ...headers, "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(health));
        return Promise.reject();
      }
      response.writeHead(400, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
      response.end("This address is for the page-body connection, over WebSocket.\n");
      return Promise.reject();
    },

    async onAuthenticate({ token, documentName, connectionConfig }) {
      // Every refusal carries a code. Anything uncoded reaching the client means "the server failed, try again".
      const coded = (error: unknown) => Object.assign(error as Error, { reason: `${EXPIRED} ${(error as Error).message}` });
      let claims: ReturnType<typeof verifyToken>;
      try {
        claims = verifyToken(token, { secret: options.tokenSecret, now: now(), ...(options.audience === undefined ? {} : { audience: options.audience }) });
      } catch (error) {
        // A read-only link's token (M2 PR 12b) is for another audience: it names a link, not a person.
        if (linkLevel === undefined || !(error instanceof TokenError) || error.message !== "wrong audience") throw coded(error);
        let link: ReturnType<typeof verifyToken>;
        try {
          link = verifyToken(token, { secret: options.tokenSecret, now: now(), audience: LINK_AUDIENCE });
        } catch (linkError) {
          throw coded(linkError);
        }
        if ((linkConnections.get(documentName)?.size ?? 0) >= maxLinkViewers) {
          throw Object.assign(new TokenError("too many viewers"), { reason: `${TOO_MANY} too many link viewers on this page` });
        }
        // Taken before the access check, as for people: a notice from here on makes the connection check again.
        const stamp = allNotices;
        const { level, root, maker } = await linkLevel(link.sub, documentName);
        if (level !== "view") throw Object.assign(new TokenError("no access"), { reason: `${REVOKED} no access` });
        connectionConfig.readOnly = true;
        return { linkId: link.sub, root, maker, exp: link.exp, stamp };
      }
      // A token limited to one page (M4 PR 4: an import replacing a re-imported page's body) opens only that page.
      if (claims.page !== undefined && claims.page !== documentName) throw Object.assign(new TokenError("token is for another page"), { reason: `${REVOKED} token is for another page` });
      // An agent is kept out with its person, and on its own once past its own budget.
      if (isBlocked(claims.sub, documentName) || (claims.keep === "agent" && isBlocked(claims.sub + AGENT, documentName))) throw Object.assign(new TokenError("kept out of this page for now"), { reason: `${TOO_MANY} ${TOO_MANY_EDITS}` });
      // Taken before the access check: a revocation from here on is seen in beforeSync, before any content is sent.
      const seen = generation(claims.sub, documentName);
      const stamp = stampOf(claims.sub, documentName);
      if (!(await sessionLive({ userId: claims.sub, ...(claims.sid === undefined ? {} : { sid: claims.sid }) }))) {
        throw Object.assign(new TokenError("session ended"), { reason: `${EXPIRED} session ended` });
      }
      const level = await access({ userId: claims.sub }, documentName);
      if (!opens(level)) throw Object.assign(new TokenError("no access"), { reason: `${REVOKED} no access` });
      connectionConfig.readOnly = level !== "edit";
      const guest = await guestOf(claims.sub, documentName);
      return {
        userId: claims.sub,
        name: claims.name,
        exp: claims.exp,
        generation: seen,
        stamp,
        guest,
        ...(claims.keep === undefined ? {} : { keep: claims.keep }),
        ...(claims.agent === undefined ? {} : { agent: claims.agent }),
        ...(claims.sid === undefined ? {} : { sid: claims.sid }),
      };
    },

    async onLoadDocument({ document, documentName }) {
      let epoch: number;
      let stored: Awaited<ReturnType<typeof load>>;
      try {
        // The body is made by the server on first open, never by a client (decision 0007, condition 1).
        await createBody(pool, documentName, EMPTY_BODY);
        epoch = await acquire(pool, documentName);
        stored = await load(pool, documentName);
      } catch (error) {
        if (error instanceof PageNotFound) throw Object.assign(error, { reason: `${GONE} page not found` });
        throw error; // a database failure: uncoded, so clients retry
      }
      let decoded: Y.Doc;
      try {
        decoded = decodeDoc(stored.snapshot, ...stored.updates);
      } catch (error) {
        console.error(`refusing page ${documentName}: stored data can't be read`, error);
        throw Object.assign(new CorruptPage((error as Error).message), { reason: `${UNREADABLE} page can't be read` });
      }
      Y.applyUpdate(document, Y.encodeStateAsUpdate(decoded));
      decoded.destroy();

      let repairUpdate: Uint8Array | null = null;
      if (!isValid(document)) {
        let repaired: ReturnType<typeof repair>;
        try {
          repaired = repair(document);
        } catch (error) {
          console.error(`refusing page ${documentName}: it can't be repaired`, error);
          throw Object.assign(error as Error, { reason: `${UNREADABLE} page can't be read` });
        }
        await recordRepair(pool, documentName, Y.encodeStateAsUpdate(document), repaired.note, keeping);
        Y.applyUpdate(document, repaired.update);
        repairUpdate = repaired.update;
        metrics.repairs++;
        console.error(`repaired page ${documentName}`, JSON.stringify(repaired.note));
      }

      const gate = new UpdateGate(document, options.gate);
      const state: PageState = {
        pageId: documentName,
        document,
        gate,
        epoch,
        compactedRows: 0,
        idleTimer: null,
        compacting: null,
        authors: new Authors(stored.authors),
        incoming: null,
        mentions: { due: false, since: 0, timer: null, looking: null },
        unloadQueued: false,
        messages: 0,
        writer: new PageWriter({
          append: (update, credit) => appendRow(pool, documentName, epoch, update, credit, keeping),
          ...(options.retryBaseMs === undefined ? {} : { retryBaseMs: options.retryBaseMs }),
          onPersisted: (n) => document.broadcastStateless(JSON.stringify({ t: "persisted", n } satisfies ServerNote)),
          onRow: () => {
            if (state.writer.rows - state.compactedRows >= compactEvery) void compactNow(state);
          },
          onFenced: (error) => onFenced(state, error),
          onError: (error, attempt) => {
            metrics.writeErrors++;
            console.error(`write failed for ${documentName} (attempt ${attempt})`, (error as Error).message);
          },
        }),
      };
      document.on("update", (update: Uint8Array) => {
        state.writer.push(update, gate.revision, state.incoming ?? undefined);
        // Only the first change of an update carries the page before it.
        if (state.incoming?.before !== undefined) state.incoming = { author: state.incoming.author, spans: state.incoming.spans };
        touch(state);
        touchMentions(state);
      });
      if (repairUpdate) state.writer.push(repairUpdate, 0);
      states.set(document, state);
      byName.set(documentName, state);
      // Updates still in the log: the last holder may have stopped before it looked at them.
      if (stored.updates.length > 0) touchMentions(state);
      return document;
    },

    async connected({ connection, documentName, context }) {
      if (context.linkId !== undefined) {
        const viewers = linkConnections.get(documentName) ?? new Set();
        // Others may have been let in while this one's page loaded.
        if (viewers.size >= maxLinkViewers) {
          connection.close(closing(TOO_MANY, "too many link viewers on this page"));
          return;
        }
        viewers.add(connection);
        linkConnections.set(documentName, viewers);
        const delay = Math.max(0, (context.exp as number) * 1000 - now());
        const timer = setTimeout(() => connection.close(closing(EXPIRED, "token expired")), Math.min(delay, 2 ** 31 - 1));
        timer.unref();
        connection.onClose(() => {
          clearTimeout(timer);
          viewers.delete(connection);
          if (viewers.size === 0 && linkConnections.get(documentName) === viewers) linkConnections.delete(documentName);
        });
        if (context.stamp !== allNotices) recheckOpen(connection, documentName);
        return;
      }
      // Revoked while the page was loading: this connection must not stay on the broadcast list.
      if (generation(context.userId as string, documentName) !== context.generation) {
        connection.close(closing(REVOKED, "access revoked"));
        return;
      }
      const k = key(context.userId as string, documentName);
      const set = connections.get(k) ?? new Set();
      set.add(connection);
      connections.set(k, set);
      const delay = Math.max(0, (context.exp as number) * 1000 - now());
      const timer = setTimeout(() => connection.close(closing(EXPIRED, "token expired")), Math.min(delay, 2 ** 31 - 1));
      timer.unref();
      connection.onClose(() => {
        clearTimeout(timer);
        set.delete(connection);
        if (set.size === 0 && connections.get(k) === set) {
          connections.delete(k);
          forgetLater(k, k);
          forgetLater(k, key((context.userId as string) + AGENT, documentName));
        }
      });
      // Access changed while the page was loading: check again now that a notice can find this connection.
      if (context.stamp !== stampOf(context.userId as string, documentName)) recheckOpen(connection, documentName);
    },

    // Configuration-level hooks run after every extension's, so nothing can throw after the update is live.
    async beforeSync({ type, payload, document, documentName, connection, context }) {
      // Also for SyncStep1, whose reply carries the page: a revocation during load must not reach the client.
      if (context.userId !== undefined && generation(context.userId, documentName) !== context.generation) {
        throw closing(REVOKED, "access revoked");
      }
      // Access changed since it was last checked: check again before this message is answered or applied.
      if (context.userId !== undefined || context.linkId !== undefined) {
        const pending = context.stamp !== stampFor(context, documentName) ? recheck(connection, documentName) : checking.get(connection);
        const close = pending === undefined ? null : await pending;
        if (close !== null) throw close;
      }
      if (type === 0) return;
      const state = states.get(document);
      if (!state) throw closing(REJECTED, "page isn't ready");
      if (connection.readOnly) {
        // Hocuspocus drops a view-only connection's changes; the gate refuses them too, so a modified client can't
        // write even if that changes. A handshake that only repeats what the page already holds is fine.
        if (Y.snapshotContainsUpdate(Y.snapshot(document), payload)) return;
        metrics.rejected++;
        // A link's viewers share it, so one of them can't get the rest blocked; their connection still closes.
        if (context.userId !== undefined) noteRejection(context.userId, documentName);
        throw closing(REJECTED, "view only: this connection can't change the page");
      }
      // A client that reached this copy between fencing and unload must move to the new holder.
      if (state.writer.fenced) throw closing(RESYNC, "page moved to another server");
      if (!document.hasConnection(connection)) throw closing(REVOKED, "connection closed");
      if ((context.exp as number) * 1000 <= now()) throw closing(EXPIRED, "token expired");
      // Counted before it's checked, so a flood never reaches the gate. Restores and imports are the server's; an agent
      // works for its person, and each of its changes keeps the page before and after, so those count too.
      const agent = context.keep === "agent";
      const keeps = agent && !Y.snapshotContainsUpdate(Y.snapshot(document), payload);
      const counted = context.keep === undefined || agent ? payload.length + (keeps ? 2 * Y.encodeStateAsUpdate(document).length : 0) : 0;
      if (counted > 0) {
        // Kept out of the page on another connection: this one too.
        const blocked = isBlocked(context.userId as string, documentName) || (agent && isBlocked((context.userId as string) + AGENT, documentName));
        if (blocked) throw closing(TOO_MANY, TOO_MANY_EDITS);
        if (!noteWrite(context.userId as string, documentName, counted, agent)) throw closing(TOO_MANY, TOO_MANY_EDITS);
      }
      try {
        const { revision } = checkFrom(state, payload, connection);
        const note: ServerNote = { t: "accepted", n: revision, persisted: state.writer.persisted };
        connection.sendStateless(JSON.stringify(note));
      } catch (error) {
        if (!(error instanceof GateRejection)) throw error;
        // Resyncs are normal after a crash but each is a full handshake, so they have a looser limit.
        // An agent's refusals keep out the agent, not its person's own editor.
        const refusedAs = agent ? (context.userId as string) + AGENT : (context.userId as string);
        if (error.code === REJECTED) {
          metrics.rejected++;
          noteRejection(refusedAs, documentName);
        } else if (error.code === PAGE_FULL) {
          // A page others filled refuses this person's edits too: no reason to keep them out as soon as a bad one.
          metrics.rejected++;
          noteRejection(refusedAs, documentName, limit.max * RESYNC_WEIGHT);
        } else {
          metrics.resyncs++;
          noteRejection(refusedAs, documentName, limit.max * RESYNC_WEIGHT);
        }
        throw closing(error.code, error.reason);
      }
    },

    /**
     * Presence carries the identity from the token, never what the client claims (decision 0007 follow-up). Each
     * connection may publish and remove only its own Yjs client's state: the first client id it publishes is its own.
     * A connection without a user (a read-only link, from PR 12) publishes nothing (M2 PR 6a).
     */
    async beforeHandleAwareness({ states, removedClients, connection, context }) {
      if (connection === undefined) return;
      if (typeof context?.userId !== "string") {
        states.clear();
        removedClients.clear();
        return;
      }
      for (const [clientId, state] of states) {
        const own = presenceOwner.get(connection) ?? clientId;
        if (!presenceOwner.has(connection)) {
          // Someone else's id is refused, with everything else in the message; the connection may publish later with
          // one of its own.
          if (!claimClient(connection.document, context.userId, own)) {
            states.clear();
            removedClients.clear();
            return;
          }
          presenceOwner.set(connection, own);
          // Recorded before the state is applied and sent on, so no guest is ever sent it.
          connection.context.clientId = own;
          noteClient(connection.document, own, connection.context.guest === true);
        }
        if (clientId !== own) {
          states.delete(clientId);
          continue;
        }
        state["user"] = { id: context.userId, name: context.name };
      }
      for (const clientId of removedClients) if (presenceOwner.get(connection) !== clientId) removedClients.delete(clientId);
    },

    async afterHandleMessage({ document }) {
      const state = states.get(document);
      if (!state || selfCheckEvery === 0 || ++state.messages % selfCheckEvery !== 0) return;
      if (!state.gate.inSync()) {
        metrics.shadowRebuilds++;
        console.error(`shadow out of step for ${state.pageId}; rebuilding`);
        state.gate.rebuild();
      }
    },

    async beforeUnloadDocument({ document }) {
      const state = states.get(document);
      if (!state || state.writer.fenced) return;
      if (state.writer.pending) {
        queueUnload(state);
        throw new Error("writes pending");
      }
      // Twice: a look already under way may have started before the last change.
      for (let i = 0; i < 2 && (state.mentions.due || state.mentions.looking !== null); i++) await lookForMentions(state);
      if (state.writer.fenced) return;
      // With a look still due, the log is kept: a page opened with one is looked at again.
      if (state.writer.rows > state.compactedRows && !state.mentions.due) await compactNow(state);
      if (state.writer.pending) {
        queueUnload(state);
        throw new Error("writes pending");
      }
    },

    async afterUnloadDocument({ instance, documentName }) {
      const state = byName.get(documentName);
      if (state && instance.documents.get(documentName) !== state.document) release(state);
    },
  });

  keepPresenceFromUserless();
  let listener: NoticeListener | null = null;
  if (options.listen !== false) {
    listener = listenForAccess(
      pool,
      {
        onNotice: (notice) => {
          onNotice(notice).catch((error) => console.error("access notice failed", (error as Error).message));
        },
        // Notices may have been missed while the listener was down: every connection checks again.
        onConnected: () => {
          everyone++;
          allNotices++;
          forEachOpen(() => true);
          forEachLinkOpen(() => true);
        },
      },
      options.listenRetryMs === undefined ? {} : { retryMs: options.listenRetryMs },
    );
    await listener.ready;
  }

  // Hocuspocus's destroy() closes each page but leaves upgraded sockets open, so track them for a clean stop.
  const sockets = new Set<Duplex>();
  server.httpServer.on("upgrade", (_request, socket: Duplex) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await server.listen();
  const port = server.address.port;

  return {
    url: `ws://127.0.0.1:${port}`,
    port,
    server,
    metrics,
    /** The loaded page's internals, for tests and monitoring. */
    page: (pageId: string) => byName.get(pageId),
    /** Close a user's connections to a page right away. */
    revoke(userId: string, pageId: string): number {
      generations.set(key(userId, pageId), generation(userId, pageId) + 1);
      const set = connections.get(key(userId, pageId));
      if (!set) return 0;
      const open = [...set];
      for (const connection of open) connection.close(closing(REVOKED, "access revoked"));
      return open.length;
    },
    /** A server-side edit: built on a copy and checked by the gate like any client's update. */
    serverEdit(pageId: string, fn: (body: Y.XmlFragment) => void): void {
      const state = byName.get(pageId);
      if (!state) throw new DocumentError(`page ${pageId} isn't loaded`);
      const copy = copyDoc(state.document);
      try {
        state.gate.check(edit(copy, fn), { source: "local" });
      } finally {
        copy.destroy();
      }
    },
    /** Finish writes (up to a limit) and shut down. */
    async stop(waitMs = 2_000): Promise<void> {
      const pages = [...byName.values()];
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(pages.map((p) => p.writer.idle())),
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      clearTimeout(timer);
      await listener?.stop();
      for (const p of pages) p.writer.stop();
      await server.destroy();
      for (const socket of sockets) socket.destroy();
      for (const p of [...byName.values()]) release(p);
    },
  };
}

export type PageServer = Awaited<ReturnType<typeof startPageServer>>;
