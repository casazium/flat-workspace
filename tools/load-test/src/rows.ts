/**
 * One device's row sync, as PowerSync's client does it, without the database behind it: it holds the stream open, keeps
 * its place in each bucket so a new connection gets only what's new, and passes on the changed rows once a checkpoint is
 * complete, which is when the app shows them. Keeping real
 * device databases for hundreds of people would measure this computer rather than the server.
 */
export type Change = { table: string; id: string; data: string | null };
type Bucket = { bucket: string; last: string };

export class Lines {
  private readonly places = new Map<string, string>();
  /** Received, but not shown until the checkpoint they belong to is complete. */
  private held: Change[] = [];
  /** True once the device holds everything the server had when it connected. */
  complete = false;
  expired = false;

  private readonly onChange: (change: Change) => void;
  constructor(onChange: (change: Change) => void) {
    this.onChange = onChange;
  }

  /** What to send on connecting: where this device is in each bucket it holds. */
  get buckets(): Array<{ name: string; after: string }> {
    return [...this.places].map(([name, after]) => ({ name, after }));
  }

  /** A new connection starts with nothing complete; places are kept. */
  reconnect(): void {
    this.complete = false;
    this.expired = false;
  }

  take(line: string): void {
    if (line.trim() === "") return;
    const said = JSON.parse(line) as Record<string, unknown>;
    if ("data" in said) {
      const { bucket, data, next_after } = said["data"] as { bucket: string; data: Array<{ op_id: string; op: string; object_type?: string; object_id?: string; data?: string | null }>; next_after?: string };
      for (const op of data) if (op.op === "PUT" || op.op === "REMOVE") this.held.push({ table: op.object_type ?? "", id: op.object_id ?? "", data: op.op === "PUT" ? (op.data ?? null) : null });
      const last = next_after ?? data.at(-1)?.op_id;
      if (last !== undefined) this.places.set(bucket, last);
    } else if ("checkpoint" in said) {
      const names = new Set((said["checkpoint"] as { buckets: Bucket[] }).buckets.map((b) => b.bucket));
      for (const name of this.places.keys()) if (!names.has(name)) this.places.delete(name);
    } else if ("checkpoint_diff" in said) {
      for (const name of (said["checkpoint_diff"] as { removed_buckets: string[] }).removed_buckets) this.places.delete(name);
    } else if ("checkpoint_complete" in said) {
      this.complete = true;
      for (const change of this.held.splice(0)) this.onChange(change);
    } else if ("token_expires_in" in said) {
      if (Number(said["token_expires_in"]) <= 0) this.expired = true;
    }
  }
}

/** Splits a stream of bytes into lines; what follows the last newline waits for more. */
export async function* linesOf(stream: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop()!;
    yield* parts;
  }
  rest += decoder.decode();
  if (rest !== "") yield rest;
}

export type RowsOptions = {
  site: string;
  clientId: string;
  token: () => Promise<string>;
  onChange: (change: Change) => void;
  /** Refused, dropped or unreadable; the device tries again after `retryMs`, as the app does. */
  onFailure: (why: string) => void;
  fetcher?: typeof fetch;
  retryMs?: number;
};

export class Rows {
  readonly lines: Lines;
  private readonly options: RowsOptions;
  private stopper = new AbortController();
  private waiting: Array<() => void> = [];
  private running: Promise<void> | null = null;

  constructor(options: RowsOptions) {
    this.options = options;
    this.lines = new Lines(options.onChange);
  }

  /** Connects, and stays connected until `close`. Resolves once the device has everything. */
  open(): Promise<void> {
    if (this.running !== null) throw new Error("already open");
    this.stopper = new AbortController();
    this.running = this.run(this.stopper.signal);
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  /** Disconnects, keeping the device's place, as closing the app does. */
  async close(): Promise<void> {
    this.stopper.abort();
    await this.running;
    this.running = null;
    this.waiting = [];
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.once(signal);
      } catch (error) {
        if (signal.aborted) break;
        this.options.onFailure(error instanceof Refused ? `rows refused (${error.status})` : "rows dropped");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.options.retryMs ?? 1_000);
          signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
        });
      }
    }
  }

  private async once(signal: AbortSignal): Promise<void> {
    const { site, clientId, token, fetcher = fetch } = this.options;
    const authorization = `Token ${await token()}`;
    this.lines.reconnect();
    const response = await fetcher(`${site}/powersync/sync/stream`, {
      method: "POST",
      signal,
      headers: { authorization, "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify({ buckets: this.lines.buckets, include_checksum: true, raw_data: true, client_id: clientId, parameters: {} }),
    });
    if (!response.ok || response.body === null) {
      await response.body?.cancel();
      throw new Refused(response.status);
    }
    for await (const line of linesOf(response.body)) {
      this.lines.take(line);
      if (this.lines.complete) for (const done of this.waiting.splice(0)) done();
      // The app asks for a new token and connects again. So do we, at once: it isn't a failure.
      if (this.lines.expired) return;
    }
    if (!this.lines.expired) throw new Error("the stream ended");
  }
}

class Refused extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`refused with ${status}`);
    this.status = status;
  }
}
