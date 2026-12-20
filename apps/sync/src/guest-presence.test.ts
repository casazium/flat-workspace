import { OutgoingMessage } from "@hocuspocus/server";
import { notifyAccess } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { applyAwarenessUpdate, Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { loadIsGuest, memberIsGuest } from "./access.ts";
import { PageSocket, type PageHandle } from "./client.ts";
import { addParagraph, bodyText, memberRow, newPage, pageRow, token, until, WORKSPACE } from "./harness.ts";
import { messageType, noteClient, presenceFor, withoutClients } from "./presence.ts";
import { startPageServer, type PageServer } from "./server.ts";

/**
 * Guests see no other guest's presence (M2 PR 14d), as the rows show a guest no other guest (decision 7). Owners,
 * admins and members see everyone, and guests see them. The filter rewrites each presence message a guest is sent,
 * so the first half tests it on messages made as Hocuspocus makes them, and the second on real connections.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

// ── Messages ────────────────────────────────────────────────────────────────

/** A presence message as Hocuspocus sends it, for these clients' states, under a page address. */
function message(states: Array<[number, Record<string, unknown> | null]>, address = "page-1"): Uint8Array {
  const awareness = new Awareness(new Y.Doc());
  for (const [clientId, state] of states) {
    awareness.states.set(clientId, state as Record<string, unknown>);
    awareness.meta.set(clientId, { clock: 3, lastUpdated: 0 });
  }
  awareness.states.delete(awareness.clientID);
  return new OutgoingMessage(address).createAwarenessUpdateMessage(awareness, states.map(([id]) => id)).toUint8Array();
}
/** The client ids and states a presence message carries, read with y-protocols. */
function read(bytes: Uint8Array): Map<number, unknown> {
  let at = 0;
  const varUint = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
  };
  const nameLength = varUint();
  at += nameLength;
  expect(varUint()).toBe(1);
  const length = varUint();
  expect(at + length).toBe(bytes.length);
  const awareness = new Awareness(new Y.Doc());
  awareness.setLocalState(null);
  applyAwarenessUpdate(awareness, bytes.subarray(at), "test");
  return awareness.getStates();
}

// ── Connections ─────────────────────────────────────────────────────────────

let server: PageServer | null = null;
let sockets: PageSocket[] = [];
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets = [];
  await server?.stop();
  server = null;
});
async function start(): Promise<PageServer> {
  server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: () => "edit", isGuest: memberIsGuest(pool), retryBaseMs: 5, listenRetryMs: 50 });
  return server;
}
function open(user: string, page: string): PageHandle {
  const socket = new PageSocket(server!.url);
  sockets.push(socket);
  return socket.open(page, token(user));
}
const stateOf = (viewer: PageHandle, of: PageHandle) => viewer.provider.awareness!.getStates().get(of.doc.clientID);
const cursorOf = (viewer: PageHandle, of: PageHandle) => (stateOf(viewer, of)?.["cursor"] as { anchor?: number } | undefined)?.anchor;
const at = (handle: PageHandle, anchor: number) => handle.provider.setAwarenessField("cursor", { anchor, head: anchor });
/** People in WORKSPACE with these roles, under names unique to the test. */
async function people(...roles: Array<"member" | "guest">): Promise<string[]> {
  const names = roles.map((role) => `${role}-${randomUUID()}`);
  for (const [i, name] of names.entries()) await memberRow(pool, name, roles[i]!);
  return names;
}
/** Waits until every handle is open. */
async function opened(...handles: PageHandle[]): Promise<void> {
  await until(() => handles.every((h) => h.status === "open"), "all open");
}

describe("positive", () => {
  it("shows a member every guest, and each guest the member but not the other guest", async () => {
    await start();
    const page = await newPage(pool);
    const [max, gil, gwen] = await people("member", "guest", "guest");
    const [m, g1, g2] = [open(max!, page), open(gil!, page), open(gwen!, page)];
    await opened(m, g1, g2);
    at(g1, 1);
    at(g2, 2);
    await until(() => cursorOf(m, g1) === 1 && cursorOf(m, g2) === 2, "the member sees both guests");
    at(m, 3);
    // The member's update is sent after the guests' to every connection: once it arrives, theirs would have too.
    await until(() => cursorOf(g1, m) === 3 && cursorOf(g2, m) === 3, "both guests see the member");
    expect(stateOf(g1, g2)).toBeUndefined();
    expect(stateOf(g2, g1)).toBeUndefined();
    expect(stateOf(m, g1)?.["user"]).toEqual({ id: gil, name: `User ${gil}` });
  });

  it("knows a guest from a member, in the page's own workspace only", async () => {
    const page = `page-${randomUUID()}`;
    const elsewhere = `page-${randomUUID()}`;
    await pageRow(pool, page);
    await pageRow(pool, elsewhere, `w_other_${randomUUID().slice(0, 8)}`);
    const [max, gil] = await people("member", "guest");
    expect(await loadIsGuest(pool, gil!, page)).toBe(true);
    expect(await loadIsGuest(pool, max!, page)).toBe(false);
    expect(await loadIsGuest(pool, gil!, elsewhere)).toBe(false);
  });

  it("keeps a message whole for a member, and takes other guests' states out of one for a guest", () => {
    const document = {};
    noteClient(document, 11, true);
    noteClient(document, 12, true);
    const both = message([
      [10, { user: { name: "Max" } }],
      [11, { user: { name: "Gil" } }],
      [12, { user: { name: "Gwen" } }],
    ]);
    expect(presenceFor({ userId: "max" }, document, both)).toBe(both);
    const forGil = presenceFor({ userId: "gil", guest: true, clientId: 11 }, document, both)!;
    expect([...read(forGil).keys()].sort()).toEqual([10, 11]);
    expect(messageType(forGil)).toBe(1);
  });
});

describe("negative", () => {
  it("refuses a Yjs client id another open connection on the page holds, so a guest can't take another guest's", async () => {
    const contexts = new Map<string, { clientId?: number }>();
    server = await startPageServer({
      address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: () => "edit", isGuest: memberIsGuest(pool), retryBaseMs: 5, listenRetryMs: 50,
      extensions: [{ connected: async ({ context }) => void contexts.set(context.userId, context) }],
    });
    const page = await newPage(pool);
    const [max, gil, gwen] = await people("member", "guest", "guest");
    const [m, g2] = [open(max!, page), open(gwen!, page)];
    await opened(m, g2);
    at(g2, 2);
    await until(() => cursorOf(m, g2) === 2, "the member sees gwen");
    // Gil connects with a document whose Yjs client id is Gwen's, and publishes under it.
    const borrowed = new Y.Doc();
    borrowed.clientID = g2.doc.clientID;
    const socket = new PageSocket(server.url);
    sockets.push(socket);
    const g1 = socket.open(page, token(gil!), borrowed);
    await opened(g1);
    at(g1, 9);
    at(g2, 3);
    await until(() => cursorOf(m, g2) === 3, "gwen's later update arrives");
    // The server never took Gwen's id as Gil's, so presence meant for her is not let through to him.
    expect(contexts.get(gil!)?.clientId).toBeUndefined();
    expect(contexts.get(gwen!)?.clientId).toBe(g2.doc.clientID);
    expect(cursorOf(m, g2)).toBe(3);
  });

  it("sends a guest who opens the page after another guest only the members' presence", async () => {
    await start();
    const page = await newPage(pool);
    const [max, gil, gwen] = await people("member", "guest", "guest");
    const [m, g1] = [open(max!, page), open(gil!, page)];
    await opened(m, g1);
    at(g1, 1);
    at(m, 2);
    await until(() => cursorOf(m, g1) === 1, "the member sees the first guest");
    // The second guest's first message is the page's presence as it stands, the first guest's included.
    const g2 = open(gwen!, page);
    await opened(g2);
    await until(() => cursorOf(g2, m) === 2, "the second guest gets the member from the snapshot");
    addParagraph(m.doc, "b_after");
    await until(() => g2.doc.getXmlFragment("body").length === m.doc.getXmlFragment("body").length, "a later edit arrives");
    expect(stateOf(g2, g1)).toBeUndefined();
  });

  it("sends nothing it can't read: cut short, with bytes left over, or with a length that doesn't match", () => {
    const whole = message([[10, { user: { name: "Max" } }]]);
    const hideNone = () => false;
    expect(withoutClients(whole.subarray(0, whole.length - 1), hideNone)).toBeNull();
    expect(withoutClients(Uint8Array.from([...whole, 0]), hideNone)).toBeNull();
    expect(withoutClients(new Uint8Array(0), hideNone)).toBeNull();
    expect(withoutClients(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), hideNone)).toBeNull();
    // A length prefix one too long, with the bytes to back it.
    const longer = Uint8Array.from(whole);
    const lengthAt = 1 + "page-1".length + 1;
    longer[lengthAt] = longer[lengthAt]! + 1;
    expect(withoutClients(Uint8Array.from([...longer, 0]), hideNone)).toBeNull();
    // A second entry that isn't there.
    const count = Uint8Array.from(whole);
    count[lengthAt + 1] = 2;
    expect(withoutClients(count, hideNone)).toBeNull();
    // A state whose length runs past the end: after the count come the client id (10) and the clock (3), one byte each.
    const state = Uint8Array.from(whole);
    state[lengthAt + 4] = state[lengthAt + 4]! + 5;
    expect(withoutClients(state, hideNone)).toBeNull();
    expect(withoutClients(state, () => true)).toBeNull();
  });

  it("sends a connection without a user nothing, and a guest nothing when only other guests are in the message", () => {
    const document = {};
    noteClient(document, 21, true);
    const onlyGuest = message([[21, { user: { name: "Gwen" } }]]);
    expect(presenceFor({}, document, onlyGuest)).toBeNull();
    expect(presenceFor(null, document, onlyGuest)).toBeNull();
    expect(presenceFor({ userId: "gil", guest: true, clientId: 20 }, document, onlyGuest)).toBeNull();
  });
});

describe("edge cases", () => {
  it("keeps a client's id its person's while they're away, so another can't take it and they can take it up again", async () => {
    const contexts = new Map<string, { clientId?: number }>();
    server = await startPageServer({
      address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: () => "edit", isGuest: memberIsGuest(pool), retryBaseMs: 5, listenRetryMs: 50,
      extensions: [{ connected: async ({ context }) => void contexts.set(context.userId, context) }],
    });
    const page = await newPage(pool);
    const [max, gil, gwen] = await people("member", "guest", "guest");
    const m = open(max!, page);
    const away = new PageSocket(server.url);
    sockets.push(away);
    const g = away.open(page, token(gwen!));
    await opened(m, g);
    at(g, 2);
    await until(() => cursorOf(m, g) === 2, "the member sees gwen");
    // Gwen's connection goes, and while she's away Gil connects with a document whose Yjs client id is hers.
    away.destroy();
    await until(() => cursorOf(m, g) === undefined, "gwen's presence is gone");
    const borrowed = new Y.Doc();
    borrowed.clientID = g.doc.clientID;
    const thief = new PageSocket(server.url);
    sockets.push(thief);
    const g1 = thief.open(page, token(gil!), borrowed);
    await opened(g1);
    for (let i = 0; i < 20; i++) at(g1, 9);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(contexts.get(gil!)?.clientId).toBeUndefined();
    // Gwen comes back on a new connection, Gil still there, and takes her id up again.
    const back = new PageSocket(server.url);
    sockets.push(back);
    const g2 = back.open(page, token(gwen!), g.doc);
    await opened(g2);
    at(g2, 5);
    await until(() => contexts.get(gwen!)?.clientId === g.doc.clientID, "gwen holds her id again");
    expect(contexts.get(gil!)?.clientId).toBeUndefined();
  });

  it("lets a client that reconnects publish again under its own id", async () => {
    await start();
    const page = await newPage(pool);
    const [max, gwen] = await people("member", "guest");
    const m = open(max!, page);
    const socket = new PageSocket(server!.url);
    sockets.push(socket);
    const g = socket.open(page, token(gwen!));
    await opened(m, g);
    at(g, 2);
    await until(() => cursorOf(m, g) === 2, "the member sees gwen");
    // The connection drops and the provider reconnects, keeping its Yjs client id: a new connection claims it.
    socket.socket.webSocket?.close();
    await until(() => g.status !== "open", "gwen's connection drops");
    await until(() => g.status === "open", "gwen reconnects");
    at(g, 5);
    await until(() => cursorOf(m, g) === 5, "the member sees gwen again, under the same id");
  });

  it("follows a role change at the next notice: a member made a guest stops seeing guests, a guest made a member starts", async () => {
    await start();
    const page = await newPage(pool);
    const [max, gil] = await people("member", "guest");
    const [m, g] = [open(max!, page), open(gil!, page)];
    await opened(m, g);
    at(m, 1);
    await until(() => cursorOf(g, m) === 1, "the guest sees the member");

    // Max becomes a guest: once the notice is handled, Gil's presence and his are hidden from each other. Each round
    // sends new cursors, then an edit over the same sockets: once the edit has arrived, the cursors would have too.
    await memberRow(pool, max!, "guest");
    await notifyAccess(pool, { users: [max!] });
    let round = 10;
    await until(async () => {
      round++;
      at(g, round);
      at(m, round);
      addParagraph(g.doc, `b_round_${round}`);
      addParagraph(m.doc, `b_back_${round}`);
      await until(() => bodyText(m.doc).includes(`b_round_${round}`) && bodyText(g.doc).includes(`b_back_${round}`), "the round's edits arrive");
      return cursorOf(m, g) !== round && cursorOf(g, m) !== round;
    }, "neither guest gets the other's new cursor");
    expect(cursorOf(g, m)).toBeLessThan(round);

    // Gil becomes a member: Max, still a guest, sees him again, and Gil sees Max.
    await memberRow(pool, gil!, "member");
    await notifyAccess(pool, { users: [gil!] });
    // Only cursors sent from here on count: earlier rounds may have reached the other before the first notice.
    const since = round;
    await until(() => {
      round++;
      at(g, round);
      at(m, round);
      return (cursorOf(m, g) ?? 0) > since && (cursorOf(g, m) ?? 0) > since;
    }, "they see each other's new cursors again");
  });

  it("rewrites messages with many clients, large client ids, long and non-ASCII states, byte for byte", () => {
    const document = {};
    const big = 2 ** 31 + 5;
    noteClient(document, big, true);
    noteClient(document, 3, true);
    const long = { user: { name: "Ünïcødé 名前 🙂".repeat(40) }, cursor: { anchor: 300, head: 70_000 } };
    const states: Array<[number, Record<string, unknown> | null]> = [
      [1, long],
      [3, { user: { name: "Gwen" } }],
      [big, { user: { name: "Gil" } }],
      [2 ** 20, null],
      ...Array.from({ length: 140 }, (_, i): [number, Record<string, unknown>] => [1_000 + i, { n: i }]),
    ];
    const whole = message(states, "page-ünï\u0000session");
    const out = withoutClients(whole, (id) => id === 3 || id === big)!;
    const kept = read(out);
    expect(kept.size).toBe(141);
    expect(kept.get(1)).toEqual(long);
    expect(kept.has(3) || kept.has(big)).toBe(false);
    // The rest are what a message made for them alone would carry.
    expect(out).toEqual(message(states.filter(([id]) => id !== 3 && id !== big), "page-ünï\u0000session"));
  });

  it("answers the message itself when nothing is hidden, an empty one included, and nothing when all is", () => {
    const empty = message([]);
    expect(withoutClients(empty, () => true)).toBe(empty);
    const one = message([[5, { user: { name: "Max" } }]]);
    expect(withoutClients(one, () => false)).toBe(one);
    expect(withoutClients(one, () => true)).toBeNull();
    // A guest's own state, and a removal, pass; a page with no guest clients leaves every message alone.
    const document = {};
    noteClient(document, 5, true);
    expect(presenceFor({ userId: "gil", guest: true, clientId: 5 }, document, one)).toBe(one);
    expect(presenceFor({ userId: "gil", guest: true }, {}, one)).toBe(one);
    expect(presenceFor({ userId: "gil", guest: true }, null, one)).toBe(one);
    // Unmarking a client makes it visible again, and unmarking one never marked does nothing.
    noteClient(document, 5, false);
    noteClient(document, 6, false);
    expect(presenceFor({ userId: "gil", guest: true, clientId: 9 }, document, one)).toBe(one);
  });

  it("doesn't take a removed guest for one, nor anyone on a page that doesn't exist", async () => {
    const page = `page-${randomUUID()}`;
    await pageRow(pool, page);
    const [gil] = await people("guest");
    await memberRow(pool, gil!, "guest", WORKSPACE, true);
    expect(await loadIsGuest(pool, gil!, page)).toBe(false);
    expect(await loadIsGuest(pool, gil!, `page-${randomUUID()}`)).toBe(false);
  });
});
