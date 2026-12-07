import { ACCESS_CHANNEL, parseNotice, type AccessNotice } from "@workspace/db";
import type pg from "pg";

/**
 * Listens for access notices (docs/design/m2-sync.md, "Page bodies", revocation; M2 PR 6b) on a connection of its own.
 * Notices sent while that connection is down are lost, so each time it connects, the first time included, the caller
 * hears `onConnected` and re-checks every connection it holds.
 */
export type NoticeHandlers = { onNotice: (notice: AccessNotice) => void; onConnected: () => void };
export type NoticeListener = { ready: Promise<void>; stop: () => Promise<void> };

export const RETRY_MS = 1_000;

export function listenForAccess(pool: pg.Pool, handlers: NoticeHandlers, { retryMs = RETRY_MS } = {}): NoticeListener {
  let stopped = false;
  let current: pg.PoolClient | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let markReady = () => {};
  const ready = new Promise<void>((resolve) => (markReady = resolve));

  const schedule = () => {
    if (stopped || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void connect();
    }, retryMs);
    timer.unref();
  };

  /** Lets go of a connection that failed, and tries again later. */
  const drop = (client: pg.PoolClient) => {
    if (current === client) current = null;
    client.removeAllListeners("notification");
    try {
      client.release(true);
    } catch {
      // Already released.
    }
    schedule();
  };

  async function connect(): Promise<void> {
    let client: pg.PoolClient;
    try {
      client = await pool.connect();
    } catch {
      markReady();
      return schedule();
    }
    if (stopped) return void client.release();
    client.on("notification", (message) => {
      if (message.channel !== ACCESS_CHANNEL) return;
      const notice = parseNotice(message.payload);
      if (notice !== null) handlers.onNotice(notice);
    });
    // A checked-out client reports a lost backend as an error event; without a handler it would crash the process.
    client.on("error", () => drop(client));
    try {
      await client.query(`LISTEN ${ACCESS_CHANNEL}`);
    } catch {
      markReady();
      return drop(client);
    }
    if (stopped) return void client.release();
    current = client;
    handlers.onConnected();
    markReady();
  }

  void connect();
  return {
    ready,
    stop: async () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      const client = current;
      current = null;
      if (client === null) return;
      client.removeAllListeners("notification");
      try {
        await client.query(`UNLISTEN ${ACCESS_CHANNEL}`);
        client.release();
      } catch {
        client.release(true);
      }
    },
  };
}
