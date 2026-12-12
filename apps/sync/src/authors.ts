import * as Y from "yjs";
import type { Credit, Span } from "./writer.ts";

/**
 * Who wrote what in a page (M5 PR 2; decision 0066). A Yjs item names only the client it was made on, and a client can
 * claim any client id, so authorship comes from the connection that sent the item: the first person to send a clock of
 * a client is its author, whatever the item says. `load` and `append` keep the spans in Postgres.
 */
export class Authors {
  private readonly spans = new Map<number, Span[]>();

  constructor(stored: readonly Span[] = []) {
    for (const span of stored) this.add(span);
  }

  private add(span: Span): void {
    const list = this.spans.get(span.client);
    if (list === undefined) this.spans.set(span.client, [span]);
    else list.push(span);
  }

  /** Who sent this item, or null if it is from before authors were recorded, or the server's own. */
  of(client: number, clock: number): string | null {
    let user: string | null = null;
    for (const span of this.spans.get(client) ?? []) if (span.clock <= clock) user = span.user;
    return user;
  }

  /**
   * What an update from `user` adds, read against the document before it is applied: the items it holds that the page
   * doesn't. Nothing is recorded until `credit` is given it back, once the gate has accepted the update.
   */
  claims(doc: Y.Doc, update: Uint8Array, user: string): Span[] {
    const claimed: Span[] = [];
    for (const [client, end] of Y.parseUpdateMeta(update).to) {
      const clock = Y.getState(doc.store, client);
      if (end > clock && this.spans.get(client)?.at(-1)?.user !== user) claimed.push({ client, clock, user });
    }
    return claimed;
  }

  credit(user: string, claimed: readonly Span[]): Credit {
    for (const span of claimed) this.add(span);
    return { author: user, spans: claimed };
  }
}
