import { HocuspocusProvider, HocuspocusProviderWebsocket, WebSocketStatus } from "@hocuspocus/provider";
import * as Y from "yjs";
import type { ServerNote } from "./server.ts";

/**
 * Client wrapper (design 1.2, 1.4, 1.5): many pages over one websocket. It stops a page the server rejected,
 * so its updates can't pile up and get the shared socket terminated, re-attaches on a resync, and reports
 * "saved" only when the server has confirmed the edits are in Postgres.
 */

/**
 * "too-large": this page tried to send an update over the server's limit, or the page is full; it stops rather than
 * resend it forever.
 * "blocked": the server isn't opening the page for now, whatever the person's access (4429): nothing held is deleted.
 * "access-changed": the user's access moved between view and edit (4430, M2 PR 6b). The app reopens the page from
 * the server at the new level, after recovering any text that was unsent (`unsent`).
 */
export type PageStatus = "connecting" | "open" | "rejected" | "too-large" | "revoked" | "expired" | "denied" | "blocked" | "access-changed" | "closed";

/** The server's code for a change between view and edit. */
export const ACCESS_CHANGED = 4430;
/** The server's code for "not now": too many refused edits from a person to a page, or too many viewers of it. */
export const TOO_MANY = 4429;

/** The server's largest accepted update (apps/sync's gate default). A page never sends a message bigger than this. */
export const MAX_UPDATE_BYTES = 8 * 1024 * 1024;

/** The server's code, from the start of a close reason. */
export const closeCode = (reason: string | undefined): number | null => {
  const match = /^(\d{4}) /.exec(reason ?? "");
  return match ? Number(match[1]) : null;
};

/**
 * A token, or a function that fetches a fresh one each time the page connects or reconnects. A function that fails
 * with an error whose `status` is 401 says the person's session is over (M7 PR 6b): the page stops as "expired",
 * where any other failure is retried.
 */
export type TokenSource = string | (() => Promise<string>);

/** The reason a page gets when its token can't be had because the session is over. */
export const SIGNED_OUT = "4401 signed out";

export class PageHandle {
  readonly doc: Y.Doc;
  readonly provider: HocuspocusProvider;
  private readonly socket: HocuspocusProviderWebsocket;
  status: PageStatus = "connecting";
  reason: string | null = null;
  resyncs = 0;
  /** Access was revoked and the local copy has been destroyed. The app must also delete any cached copy. */
  purged = false;
  /** The server opened this page view only: the app must not let the user edit it. */
  readOnly = false;
  /** When the page stopped, edits were waiting that the server hadn't acknowledged. */
  unsent = false;
  private highest = 0;
  private persisted = 0;
  private handlingClose = false;
  private holdingUpdates = false;
  /** Updates typed during a resync, not sent yet. */
  private held = 0;
  private opened = false;
  private backoffMs = 0;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<() => void>();

  private readonly maxBytes: number;

  constructor(socket: HocuspocusProviderWebsocket, pageId: string, token: TokenSource, doc = new Y.Doc(), maxBytes = MAX_UPDATE_BYTES) {
    this.maxBytes = maxBytes;
    this.doc = doc;
    this.socket = socket;
    this.provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: pageId,
      document: doc,
      token:
        typeof token === "string"
          ? token
          : async () => {
              try {
                return await token();
              } catch (error) {
                // The provider only retries a failed fetch; a refusal of the session itself is final.
                if ((error as { status?: unknown } | null)?.status === 401) queueMicrotask(() => this.stop("expired", SIGNED_OUT));
                throw error;
              }
            },
      onSynced: () => {
        if (this.status === "connecting") this.status = "open";
        this.opened = true;
        this.notify();
      },
      onUnsyncedChanges: () => this.notify(),
      onAuthenticated: ({ scope }) => {
        this.readOnly = scope === "readonly";
        this.notify();
      },
      onAuthenticationFailed: ({ reason }) => this.onDenied(reason),
      onStateless: ({ payload }) => this.onNote(payload),
      onClose: ({ event }) => this.onClosed(event.reason),
      // The provider can't hold a message back, so a page that sends one over the limit stops itself at once. The server
      // then refuses it or drops the socket, and the other pages on the socket resync as after any drop.
      onOutgoingMessage: ({ message }) => {
        if (this.isStopped) return;
        const bytes = message.toUint8Array().byteLength;
        if (bytes > this.maxBytes) queueMicrotask(() => this.stop("too-large", `an update of ${bytes} bytes is over the ${this.maxBytes}-byte limit`));
      },
    });
    this.provider.attach();
  }

  /** True when no local edit is waiting: acknowledged and stored in Postgres. */
  get saved(): boolean {
    return this.status === "open" && !this.provider.hasUnsyncedChanges && this.highest <= this.persisted;
  }

  close(): void {
    this.stop("closed", null);
  }

  /** Calls `listener` whenever `status` or `saved` may have changed. Returns a function that removes it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private get isStopped(): boolean {
    return ["rejected", "too-large", "revoked", "expired", "denied", "blocked", "access-changed", "closed"].includes(this.status);
  }

  /**
   * The server refused the handshake. Coded refusals are final; anything else means it failed (say, a page
   * load hit a database error), so keep the local edits and retry.
   */
  private onDenied(reason: string): void {
    const code = closeCode(reason);
    if (code === 4403 || code === 4404) {
      // Access or the page is gone: whatever is held locally must go too.
      if (this.opened || this.doc.store.clients.size > 0) this.purge(reason);
      else this.stop("denied", reason);
    } else if (code === TOO_MANY) {
      // Not now, whatever the person's access: too many refused edits, or too many viewers.
      this.stop("blocked", reason);
    } else if (code !== null) {
      this.stop("denied", reason);
    } else {
      this.resync();
    }
  }

  private onNote(payload: string): void {
    let note: ServerNote;
    try {
      note = JSON.parse(payload) as ServerNote;
    } catch {
      return;
    }
    if (note.t === "accepted") {
      this.backoffMs = 0; // only now do we know the server took our state
      this.highest = Math.max(this.highest, note.n);
      this.persisted = Math.max(this.persisted, note.persisted);
    } else if (note.t === "persisted") {
      this.persisted = Math.max(this.persisted, note.n);
    }
    this.notify();
  }

  private onClosed(reason: string | undefined): void {
    // The provider reports one per-document close through two callbacks.
    if (this.handlingClose) return;
    this.handlingClose = true;
    queueMicrotask(() => {
      this.handlingClose = false;
    });
    const code = closeCode(reason);
    if (code === 4422) this.stop("rejected", reason ?? null);
    // The page is full: what this device added can't be saved (decision 0114).
    else if (code === 4413) this.stop("too-large", reason ?? null);
    // Too many edits: kept out a while, keeping what this device has, as when the handshake is refused for it.
    else if (code === TOO_MANY) this.stop("blocked", reason ?? null);
    else if (code === 4403 || code === 4404) this.purge(reason ?? null);
    else if (code === 4401) this.stop("expired", reason ?? null);
    else if (code === ACCESS_CHANGED) this.stop("access-changed", reason ?? null);
    // A resync request, the socket dropping, or the server resetting this page while the socket stays up.
    else this.resync();
  }

  /** Revision numbers belong to one server's loaded copy of the page, so they don't survive a reconnect. */
  private reset(): void {
    if (this.status === "open") this.status = "connecting";
    this.highest = 0;
    this.persisted = 0;
  }

  /**
   * Redo the handshake on the same socket. Not detach() + attach(): detach sends a close message that the
   * server queues and replays onto the new connection, closing it again. Outgoing updates are held back
   * until the page has re-synced, because each would depend on history the server is missing; the final
   * forced sync picks up anything typed in the gap.
   */
  private resync(): void {
    this.resyncs++;
    this.reset();
    this.status = "connecting";
    this.notify();
    if (!this.holdingUpdates) this.holdUpdates();
    // Back off, so a server that keeps asking can't put the client in a tight loop.
    this.backoffMs = Math.min(2_000, this.backoffMs === 0 ? 25 : this.backoffMs * 2);
    if (this.resyncTimer) clearTimeout(this.resyncTimer);
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      // If the socket is down, the provider runs the handshake itself when it reconnects.
      if (!this.isStopped && this.socket.status === WebSocketStatus.Connected) void this.provider.onOpen(new Event("open"));
    }, this.backoffMs);
  }

  /** Buffer outgoing updates until re-synced, then send what was typed meanwhile as one update. */
  private holdUpdates(): void {
    this.holdingUpdates = true;
    const send = this.provider.boundDocumentUpdateHandler;
    const held: Uint8Array[] = [];
    const hold = (update: Uint8Array, origin: unknown) => {
      if (origin === this.provider) return;
      held.push(update);
      this.held = held.length;
    };
    this.doc.off("update", send);
    this.doc.on("update", hold);
    const resume = () => {
      this.provider.off("synced", resume);
      this.holdingUpdates = false;
      this.held = 0;
      this.doc.off("update", hold);
      if (this.doc.isDestroyed || this.isStopped) return;
      this.doc.on("update", send);
      if (held.length > 0) send(Y.mergeUpdates(held), null);
    };
    this.provider.on("synced", resume);
  }

  /** The revocation close is the purge event: drop the provider and the local content. */
  private purge(reason: string | null): void {
    this.stop("revoked", reason);
    this.purged = true;
    this.doc.destroy();
  }

  private stop(status: PageStatus, reason: string | null): void {
    if (this.isStopped) return;
    if (this.resyncTimer) clearTimeout(this.resyncTimer);
    this.unsent = this.provider.hasUnsyncedChanges || this.held > 0;
    this.status = status;
    this.reason = reason;
    this.provider.destroy();
    this.notify();
  }
}

/** Reconnect timing in milliseconds. Tests retry fast; a browser backs off to `maxDelay`. */
export type Backoff = { delay: number; minDelay: number; maxDelay: number };
export const TEST_BACKOFF: Backoff = { delay: 50, minDelay: 50, maxDelay: 200 };
export const BROWSER_BACKOFF: Backoff = { delay: 1_000, minDelay: 1_000, maxDelay: 30_000 };

/** One websocket shared by every open page. */
export class PageSocket {
  readonly socket: HocuspocusProviderWebsocket;

  constructor(url: string, backoff: Backoff = TEST_BACKOFF) {
    this.socket = new HocuspocusProviderWebsocket({ url, ...backoff });
  }

  open(pageId: string, token: TokenSource, doc?: Y.Doc, maxBytes?: number): PageHandle {
    return new PageHandle(this.socket, pageId, token, doc, maxBytes);
  }

  destroy(): void {
    this.socket.destroy();
  }
}
