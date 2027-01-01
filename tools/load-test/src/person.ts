import { PageSocket, type PageHandle } from "@workspace/sync/client";
import * as Y from "yjs";
import { Board } from "./board.ts";
import type { Timed } from "./numbers.ts";
import type { Recorder } from "./recorder.ts";
import { Rows, type Change } from "./rows.ts";
import type { Person as Account, Team } from "./teams.ts";

/** What one busy person does, and how often. Between two things they read for `restMs`, a random time in that range. */
export const WORK: Readonly<Record<"type" | "cell" | "open" | "search" | "reload", number>> = { type: 45, cell: 25, open: 20, search: 5, reload: 5 };
export const REST_MS = [5_000, 25_000] as const;
/** A burst of typing: this many keys, this far apart. */
export const KEYS = [20, 60] as const;
export const KEY_MS = 200;
/** The longest anyone waits for anything before it counts as failed. */
export const GIVE_UP_MS = 30_000;
/** The app's own, in a browser (apps/sync/src/client.ts). */
const BACKOFF = { delay: 1_000, minDelay: 1_000, maxDelay: 30_000 };

const WORDS = ["draft", "supplier", "customers", "costs", "venue", "order", "room"];

export type Act = keyof typeof WORK;
/** Which thing to do, for a random number from 0 up to 1. */
export function choose(random: number): Act {
  const acts = Object.keys(WORK) as Act[];
  let left = random * acts.reduce((sum, a) => sum + WORK[a], 0);
  for (const act of acts) {
    left -= WORK[act];
    if (left < 0) return act;
  }
  return acts.at(-1)!;
}

/** What the people of one team share: who is there, and the changes on their way to them. */
export class Room {
  readonly team: Team;
  readonly cells: Board;
  readonly typing: Board;
  readonly here = new Map<string, Person>();
  constructor(team: Team, recorder: Recorder, lostMs?: number) {
    this.team = team;
    this.cells = new Board(recorder, "cellSeen", lostMs);
    this.typing = new Board(recorder, "typed", lostMs);
  }
}

export type PersonOptions = {
  site: string;
  account: Account;
  room: Room;
  recorder: Recorder;
  random: () => number;
  restMs?: readonly [number, number];
  keyMs?: number;
  giveUpMs?: number;
  fetcher?: typeof fetch;
  /** Aborted when everyone leaves: what they were in the middle of then isn't a failure. */
  leaving?: AbortSignal;
};

let marker = 1_000_000_000;
let operation = 0;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

/** Waits for `work`, at most `ms`, and no longer than until `leaving`. */
export async function within<T>(work: Promise<T>, ms: number, leaving?: AbortSignal): Promise<T> {
  let end = () => {};
  const late = new Promise<never>((_, reject) => {
    const left = () => reject(new Error("left"));
    const timer = setTimeout(() => reject(new Error(`took over ${ms} ms`)), ms);
    leaving?.addEventListener("abort", left, { once: true });
    if (leaving?.aborted) left();
    end = () => {
      clearTimeout(timer);
      leaving?.removeEventListener("abort", left);
    };
  });
  return Promise.race([work, late]).finally(end);
}

/** Every piece of text in a page, in order. */
export function textsIn(doc: Y.Doc): Y.XmlText[] {
  const found: Y.XmlText[] = [];
  for (const node of doc.getXmlFragment("body").createTreeWalker((n) => n instanceof Y.XmlText)) found.push(node as Y.XmlText);
  return found;
}

export class Person {
  readonly id: string;
  page: { id: string; handle: PageHandle } | null = null;
  private readonly o: Required<PersonOptions>;
  private readonly rows: Rows;
  private socket: PageSocket | null = null;
  private rowsToken = "";
  /** What went wrong last, for the report. */
  lastError: string | null = null;

  constructor(options: PersonOptions) {
    this.o = { restMs: REST_MS, keyMs: KEY_MS, giveUpMs: GIVE_UP_MS, fetcher: fetch, leaving: new AbortController().signal, ...options };
    this.id = options.account.userId;
    this.rows = new Rows({
      site: options.site,
      clientId: `load-${this.id}`,
      token: async () => (this.rowsToken = ((await this.ask("POST", "/api/powersync/token")) as { token: string }).token),
      onChange: (change) => this.changed(change),
      onFailure: (why) => this.o.recorder.note(why, this.id),
      fetcher: this.o.fetcher,
    });
  }

  /** The app is open, and its rows are up to date. */
  get isHere(): boolean {
    return this.o.room.here.has(this.id) && this.rows.lines.complete;
  }

  private async ask(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<unknown> {
    const response = await this.o.fetcher(`${this.o.site}${path}`, {
      method,
      headers: { cookie: this.o.account.cookie, "x-workspace-id": this.o.room.team.workspaceId, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // Whoever leaves stops waiting at once, and asks for nothing more: a server in trouble must be rid of them.
      signal: AbortSignal.any([AbortSignal.timeout(this.o.giveUpMs), this.o.leaving]),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${path.split("?")[0]} answered ${response.status}`);
    return text.startsWith("{") ? JSON.parse(text) : text;
  }

  private changed({ table, data }: Change): void {
    if (table !== "row_values" || data === null) return;
    for (const key of this.o.room.cells.keys) if (data.includes(key)) this.o.room.cells.saw(key, this.id);
  }

  /** Opens the app: who am I, the workspace's rows, and a page, all as the app asks for them. */
  async start(): Promise<void> {
    const { room, site } = this.o;
    await this.timed("start", async () => {
      await this.ask("GET", "/");
      await this.ask("GET", "/api/account");
      this.socket = new PageSocket(`${site.replace(/^http/, "ws")}/sync`, BACKOFF);
      await Promise.all([within(this.rows.open(), this.o.giveUpMs, this.o.leaving), this.ask("GET", "/api/ai"), this.showPage(this.pick(room.team.pages))]);
    });
    room.here.set(this.id, this);
  }

  /** Closes the app. The device keeps its rows, so opening it again fetches only what's new. */
  async stop(): Promise<void> {
    const { room } = this.o;
    room.here.delete(this.id);
    room.cells.gone(this.id);
    this.closePage();
    this.socket?.destroy();
    this.socket = null;
    await this.rows.close();
  }

  /** Times `work` as one attempt: done, or failed with what it threw. What it returns, if a number, is the time it took. */
  private async timed(what: Timed, work: () => Promise<number | void>): Promise<void> {
    const attempt = this.o.recorder.begin(what);
    try {
      const ms = await work();
      if (typeof ms === "number") attempt.done(ms);
      else attempt.done();
    } catch (error) {
      if (this.o.leaving.aborted) attempt.cancel();
      else attempt.fail((error as Error).message);
      throw error;
    }
  }

  private pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.o.random() * list.length)]!;
  }

  private closePage(): void {
    this.o.room.typing.gone(this.id);
    const page = this.page;
    this.page = null;
    if (page === null) return;
    page.handle.close();
    page.handle.doc.destroy();
  }

  openPage(id: string): Promise<void> {
    return this.timed("open", () => this.showPage(id));
  }

  private async showPage(id: string): Promise<void> {
    this.closePage();
    const handle = this.socket!.open(id, async () => ((await this.ask("POST", "/api/session/token")) as { token: string }).token);
    this.page = { id, handle };
    await this.until(handle, () => handle.status === "open");
    handle.doc.on("update", (_update: Uint8Array, origin: unknown) => {
      if (origin !== handle.provider) return;
      for (const key of this.o.room.typing.keys) {
        const [page, client, clock] = key.split(" ");
        if (page === id && Y.getState(handle.doc.store, Number(client)) >= Number(clock)) this.o.room.typing.saw(key, this.id);
      }
    });
  }

  /** Waits for the page to be as wanted; a page that stopped (refused, signed out) never will be. */
  private until(handle: PageHandle, wanted: () => boolean): Promise<void> {
    let off = () => {};
    const done = new Promise<void>((resolve, reject) => {
      const look = () => {
        if (wanted()) resolve();
        else if (handle.status !== "open" && handle.status !== "connecting") reject(new Error(`the page is ${handle.status}`));
      };
      off = handle.onChange(look);
      look();
    });
    return within(done, this.o.giveUpMs, this.o.leaving).finally(() => off());
  }

  /** Types a few words into a paragraph, key by key. */
  async type(signal?: AbortSignal): Promise<void> {
    const { page } = this;
    if (page === null) throw new Error("no page is open");
    const { handle } = page;
    const text = this.pick(textsIn(handle.doc));
    const keys = Math.round(KEYS[0] + this.o.random() * (KEYS[1] - KEYS[0]));
    for (let i = 0; i < keys && !signal?.aborted; i++) {
      if (i > 0) await sleep(this.o.keyMs, signal);
      text.insert(text.length, i % 6 === 0 ? " " : "abcdefghij"[i % 10]!);
    }
    const last = performance.now();
    const others = [...this.o.room.here.values()].filter((p) => p !== this && p.page?.id === page.id && p.page.handle.status === "open");
    const key = `${page.id} ${handle.doc.clientID} ${Y.getState(handle.doc.store, handle.doc.clientID)}`;
    this.o.room.typing.put(key, others.map((p) => p.id), last);
    try {
      await this.timed("saved", async () => {
        await this.until(handle, () => handle.saved);
        return performance.now() - last;
      });
    } catch (error) {
      this.o.room.typing.drop(key);
      throw error;
    }
  }

  /** Changes one cell, as the app sends it: all the row's cells, and which one is new. */
  async cell(): Promise<void> {
    const { team, cells, here } = this.o.room;
    const row = this.pick(team.rows);
    const key = String(++marker);
    row.cells[team.numberId] = Number(key);
    const opId = `o_load_${process.pid}_${++operation}_${key}`;
    const metadata = JSON.stringify({ opId, createdAt: Date.now(), props: [team.numberId] });
    const body = { installId: `load-${this.id}`, ops: [{ op: "PATCH", table: "row_values", id: row.id, data: { cells: JSON.stringify(row.cells) }, metadata }] };
    const others = [...here.values()].filter((p) => p !== this && p.rows.lines.complete).map((p) => p.id);
    const began = performance.now();
    cells.put(key, others, began);
    await this.timed("cell", async () => {
      const { results } = (await this.ask("POST", "/api/sync/upload", body, { "x-changes-by": encodeURIComponent(this.id) })) as { results: Array<{ status: string; reason?: string }> };
      if (results[0]?.status !== "applied") throw new Error(`the change was ${results[0]?.status}: ${results[0]?.reason}`);
      const took = performance.now() - began;
      // Then the app asks PowerSync where its own change is, to know when it has come back. Without an answer it isn't done.
      await this.ask("GET", `/powersync/write-checkpoint2.json?client_id=load-${this.id}`, undefined, { authorization: `Token ${this.rowsToken}` });
      return took;
    }).catch((error: unknown) => {
      cells.drop(key);
      throw error;
    });
  }

  async search(): Promise<void> {
    await this.timed("search", async () => {
      const { results } = (await this.ask("POST", "/api/search", { query: this.pick(WORDS) })) as { results: unknown[] };
      if (!Array.isArray(results)) throw new Error("no results came");
    });
  }

  async act(what: Act, signal?: AbortSignal): Promise<void> {
    if (what === "type") return this.type(signal);
    if (what === "cell") return this.cell();
    if (what === "search") return this.search();
    if (what === "open") return this.openPage(this.pick(this.o.room.team.pages));
    await this.stop();
    return this.start();
  }

  /** Arrives after `afterMs`, then works until told to stop. What fails is counted, and they carry on, as people do. */
  async live(signal: AbortSignal, afterMs = 0): Promise<void> {
    const { random, restMs } = this.o;
    await sleep(afterMs, signal);
    let started = false;
    while (!signal.aborted) {
      const what = started ? choose(random()) : "start";
      try {
        if (what === "start") await this.start();
        else await this.act(what, signal);
        started = true;
      } catch (error) {
        if (signal.aborted) break;
        this.lastError = (error as Error).message;
        // An app that didn't open, or a page that stopped, is opened again, as a person would.
        if (what === "start" || what === "reload" || this.page === null || this.page.handle.status !== "open") {
          await this.stop();
          started = false;
        }
      }
      await sleep(restMs[0] + random() * (restMs[1] - restMs[0]), signal);
    }
    await this.stop();
  }
}
