import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { PageSocket, type PageHandle } from "./client.ts";
import { addParagraph, newPage, token, until } from "./harness.ts";
import { startPageServer, type PageServer } from "./server.ts";

/**
 * Presence identity comes from the token, not the client (decision 0007 follow-up, M1 plan PR 3). A recording
 * extension runs before the server's own hook, so each test can prove the forged state really reached the server.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let server: PageServer;
let sockets: PageSocket[] = [];
/** Client ids in each inbound awareness update, as received, before the server rewrites anything. */
let received: number[][] = [];
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets = [];
  await server.stop();
});

/** `userless`: users whose connections lose their user once connected, as a read-only link's will have none (PR 12). */
async function start(userless: string[] = []): Promise<void> {
  received = [];
  server = await startPageServer({
    address: "127.0.0.1",
    pool,
    tokenSecret: DEV_SECRET,
    access: () => "edit",
    extensions: [
      {
        connected: async ({ context }) => {
          if (userless.includes(context.userId)) delete context.userId;
        },
        beforeHandleAwareness: async ({ states, removedClients }) => void received.push([...states.keys(), ...[...removedClients].map((c) => -c)]),
      },
    ],
  });
}
function open(id: string, user: string): PageHandle {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  return socket.open(id, token(user));
}
const stateOf = (viewer: PageHandle, of: PageHandle) => viewer.provider.awareness!.getStates().get(of.doc.clientID);

/** Push another client's presence through this handle's provider, as a hostile client could. */
function forge(through: PageHandle, state: Record<string, unknown>): number {
  const foreign = new Awareness(new Y.Doc());
  foreign.setLocalState(state);
  applyAwarenessUpdate(through.provider.awareness!, encodeAwarenessUpdate(foreign, [foreign.clientID]), "forged");
  return foreign.clientID;
}

describe("positive", () => {
  it("shows each person under the name and id from their token, whatever they claim", async () => {
    await start();
    const id = await newPage(pool);
    const alice = open(id, "alice");
    const bob = open(id, "bob");
    await until(() => alice.status === "open" && bob.status === "open", "both open");
    alice.provider.setAwarenessField("user", { id: "carol", name: "Carol (not really)" });
    alice.provider.setAwarenessField("cursor", { anchor: 1, head: 2 });
    await until(() => stateOf(bob, alice)?.["cursor"] !== undefined, "bob sees alice's cursor");
    expect(stateOf(bob, alice)?.["user"]).toEqual({ id: "alice", name: "User alice" });
    expect(stateOf(bob, alice)?.["cursor"]).toEqual({ anchor: 1, head: 2 });
  });
});

describe("negative", () => {
  it("drops presence a connection publishes for another Yjs client", async () => {
    await start();
    const id = await newPage(pool);
    const mallory = open(id, "mallory");
    const bob = open(id, "bob");
    await until(() => mallory.status === "open" && bob.status === "open", "both open");
    mallory.provider.setAwarenessField("user", { name: "Mallory" });
    await until(() => stateOf(bob, mallory) !== undefined, "bob sees mallory");
    const ghost = forge(mallory, { user: { id: "bob", name: "Bob" } });
    // The forged client id did reach the server, so the check below can fail.
    await until(() => received.some((ids) => ids.includes(ghost)), "the server receives the forged state");
    mallory.provider.setAwarenessField("cursor", { anchor: 3, head: 3 });
    await until(() => stateOf(bob, mallory)?.["cursor"] !== undefined, "a later update from mallory arrives");
    expect(bob.provider.awareness!.getStates().has(ghost)).toBe(false);
  });

  it("doesn't let one connection remove another client's presence", async () => {
    await start();
    const id = await newPage(pool);
    const alice = open(id, "alice");
    const mallory = open(id, "mallory");
    const bob = open(id, "bob");
    await until(() => [alice, mallory, bob].every((h) => h.status === "open"), "all open");
    alice.provider.setAwarenessField("cursor", { anchor: 1, head: 1 });
    mallory.provider.setAwarenessField("cursor", { anchor: 2, head: 2 });
    await until(() => stateOf(bob, alice) !== undefined && stateOf(bob, mallory) !== undefined, "bob sees both");
    // A removal of alice's client id, with a clock far ahead of hers, sent through mallory's connection.
    const impostor = new Y.Doc();
    impostor.clientID = alice.doc.clientID;
    const removal = new Awareness(impostor);
    removal.meta.set(removal.clientID, { clock: 1_000_000, lastUpdated: Date.now() });
    removal.states.delete(removal.clientID);
    applyAwarenessUpdate(mallory.provider.awareness!, encodeAwarenessUpdate(removal, [removal.clientID]), "forged");
    await until(() => received.some((ids) => ids.includes(-alice.doc.clientID)), "the server receives the forged removal");
    mallory.provider.setAwarenessField("cursor", { anchor: 4, head: 4 });
    await until(() => (stateOf(bob, mallory)?.["cursor"] as { anchor?: number } | undefined)?.anchor === 4, "a later update from mallory arrives");
    expect(stateOf(bob, alice)).toBeDefined();
  });
});

describe("negative, connections without a user", () => {
  it("refuses presence from a connection without a user, and its removals too", async () => {
    await start(["viewer"]);
    const id = await newPage(pool);
    const viewer = open(id, "viewer");
    const alice = open(id, "alice");
    const bob = open(id, "bob");
    await until(() => [viewer, alice, bob].every((h) => h.status === "open"), "all open");
    alice.provider.setAwarenessField("cursor", { anchor: 1, head: 1 });
    await until(() => stateOf(bob, alice) !== undefined, "bob sees alice");
    viewer.provider.setAwarenessField("cursor", { anchor: 5, head: 5 });
    // The viewer's state did reach the server, so the check below can fail.
    await until(() => received.some((ids) => ids.includes(viewer.doc.clientID)), "the server receives the viewer's presence");
    alice.provider.setAwarenessField("cursor", { anchor: 2, head: 2 });
    await until(() => (stateOf(bob, alice)?.["cursor"] as { anchor?: number } | undefined)?.anchor === 2, "a later update from alice arrives");
    expect(stateOf(bob, viewer)).toBeUndefined();
    // Nor can it remove anyone's presence, its own included.
    viewer.provider.awareness!.setLocalState(null);
    await until(() => received.some((ids) => ids.includes(-viewer.doc.clientID)), "the server receives the viewer's removal");
    expect(stateOf(bob, alice)).toBeDefined();
  });

  it("sends a connection without a user nobody's presence, while it still gets the page's edits", async () => {
    await start(["viewer"]);
    const id = await newPage(pool);
    const alice = open(id, "alice");
    const viewer = open(id, "viewer");
    const bob = open(id, "bob");
    await until(() => [viewer, alice, bob].every((h) => h.status === "open"), "all open");
    alice.provider.setAwarenessField("cursor", { anchor: 7, head: 7 });
    bob.provider.setAwarenessField("cursor", { anchor: 8, head: 8 });
    await until(() => stateOf(bob, alice) !== undefined && stateOf(alice, bob) !== undefined, "members see each other");
    addParagraph(alice.doc, "b_for_viewer");
    // The edit was sent after the presence, over the same socket: once it arrives, the presence would have too.
    await until(() => viewer.doc.getXmlFragment("body").length === alice.doc.getXmlFragment("body").length, "the viewer gets the edit");
    expect(stateOf(viewer, alice)).toBeUndefined();
    expect(stateOf(viewer, bob)).toBeUndefined();
  });
});

describe("edge cases", () => {
  it("lets a client clear its own presence when it leaves", async () => {
    await start();
    const id = await newPage(pool);
    const alice = open(id, "alice");
    const bob = open(id, "bob");
    await until(() => alice.status === "open" && bob.status === "open", "both open");
    alice.provider.setAwarenessField("cursor", { anchor: 1, head: 1 });
    await until(() => stateOf(bob, alice) !== undefined, "bob sees alice");
    alice.provider.awareness!.setLocalState(null);
    await until(() => stateOf(bob, alice) === undefined, "alice's presence is gone for bob");
  });

  it("keeps the token's identity when a client sends no user field at all", async () => {
    await start();
    const id = await newPage(pool);
    const alice = open(id, "alice");
    const bob = open(id, "bob");
    await until(() => alice.status === "open" && bob.status === "open", "both open");
    alice.provider.awareness!.setLocalState({ cursor: null });
    await until(() => stateOf(bob, alice) !== undefined, "bob sees alice");
    expect(stateOf(bob, alice)?.["user"]).toEqual({ id: "alice", name: "User alice" });
  });
});
