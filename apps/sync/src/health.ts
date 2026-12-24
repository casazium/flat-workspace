import type pg from "pg";

/** Where a monitor outside the deployment asks after this service: Caddy passes on everything under /sync. */
export const HEALTH_PATH = "/sync/health";
/** How long one answer serves everyone who asks: the address is public, so asking often mustn't reach the database. */
export const HEALTH_KEEP_MS = 5_000;
/** How long the database has to answer. One that hangs is as good as down to someone opening a page. */
export const HEALTH_WAIT_MS = 3_000;

export type Health = { ok: boolean; database: "up" | "down" };
export type HealthOptions = { keepMs?: number; waitMs?: number; now?: () => number };

/**
 * Says whether this service is up and its database answers it (decision 0137). One question at a time: a database that
 * hangs would otherwise be asked again and again, until the check held every connection the pages need.
 */
export function healthCheck(pool: Pick<pg.Pool, "query">, { keepMs = HEALTH_KEEP_MS, waitMs = HEALTH_WAIT_MS, now = Date.now }: HealthOptions = {}): () => Promise<Health> {
  let last: { at: number; answer: Promise<Health> } | null = null;
  let asking: Promise<boolean> | null = null;
  const question = () =>
    Promise.resolve()
      .then(() => pool.query("SELECT 1"))
      .then(
        () => true,
        () => false,
      )
      .finally(() => (asking = null));
  const ask = async (): Promise<Health> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), waitMs)));
    const up = await Promise.race([(asking ??= question()), late]);
    clearTimeout(timer);
    return { ok: up, database: up ? "up" : "down" };
  };
  return () => {
    const at = now();
    // A clock set back would otherwise keep an old answer for as long as it was set back by.
    if (last === null || at - last.at >= keepMs || at < last.at) last = { at, answer: ask() };
    return last.answer;
  };
}

/** Whether a plain request is for the check: its path alone, read or asked for without a body. */
export function asksHealth(method: string | undefined, url: string | undefined): boolean {
  return (method === "GET" || method === "HEAD") && (url ?? "").split("?")[0] === HEALTH_PATH;
}
