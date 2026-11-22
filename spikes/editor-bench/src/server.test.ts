import { HocuspocusProvider } from "@hocuspocus/provider";
import { BODY, yDocToDoc } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { startServer, type SpikeServer } from "./server.ts";

let server: SpikeServer | undefined;
const providers: HocuspocusProvider[] = [];

afterEach(async () => {
  for (const p of providers.splice(0)) p.destroy();
  await server?.stop();
  server = undefined;
});

/** Poll until the condition holds; fail with the label after the timeout. */
async function until(condition: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function connect(room: string, user?: string): Promise<{ provider: HocuspocusProvider; ydoc: Y.Doc }> {
  const ydoc = new Y.Doc();
  const provider = new HocuspocusProvider({ url: server!.url, name: room, document: ydoc });
  providers.push(provider);
  if (user) provider.setAwarenessField("user", { name: user });
  await until(() => provider.isSynced, `${room} sync`);
  return { provider, ydoc };
}

function appendParagraph(ydoc: Y.Doc, text: string, id: string): void {
  const p = new Y.XmlElement("paragraph");
  p.setAttribute("id", id);
  p.insert(0, [new Y.XmlText(text)]);
  const body = ydoc.getXmlFragment(BODY);
  body.insert(body.length, [p]);
}

describe("spike Hocuspocus server", () => {
  describe("positive", () => {
    it("seeds a new room with the benchmark page", async () => {
      server = await startServer({ seedBlocks: 50 });
      const { ydoc } = await connect("seeded");
      expect(yDocToDoc(ydoc).childCount).toBe(50);
    });

    it("starts a room empty when seeding is off, which reads as a new page", async () => {
      server = await startServer({ seedBlocks: 0 });
      const { ydoc } = await connect("blank");
      expect(ydoc.getXmlFragment(BODY).length).toBe(0);
      expect(yDocToDoc(ydoc).childCount).toBe(1);
    });

    it("merges concurrent edits from two clients into the same valid page", async () => {
      server = await startServer({ seedBlocks: 20 });
      const a = await connect("merge");
      const b = await connect("merge");
      appendParagraph(a.ydoc, "from A", "pa");
      appendParagraph(b.ydoc, "from B", "pb");
      await until(() => yDocToDoc(a.ydoc).childCount === 22 && yDocToDoc(b.ydoc).childCount === 22, "both edits on both clients");
      expect(yDocToDoc(a.ydoc).eq(yDocToDoc(b.ydoc))).toBe(true);
      expect(yDocToDoc(a.ydoc).textContent).toContain("from A");
      expect(yDocToDoc(a.ydoc).textContent).toContain("from B");
      expect(server.invalid).toEqual([]);
    });

    it("shares presence: each client sees the other's user", async () => {
      server = await startServer({ seedBlocks: 1 });
      const a = await connect("presence", "Ada");
      const b = await connect("presence", "Bo");
      const names = (p: HocuspocusProvider) =>
        [...(p.awareness?.getStates().values() ?? [])].map((s) => (s["user"] as { name?: string } | undefined)?.name).filter(Boolean);
      await until(() => names(a.provider).includes("Bo") && names(b.provider).includes("Ada"), "presence on both sides");
    });

    it("keeps rooms separate", async () => {
      server = await startServer({ seedBlocks: 5 });
      const one = await connect("room-1");
      const two = await connect("room-2");
      appendParagraph(one.ydoc, "only in room 1", "r1");
      await until(() => yDocToDoc(one.ydoc).childCount === 6, "local edit");
      await new Promise((r) => setTimeout(r, 100));
      expect(yDocToDoc(two.ydoc).textContent).not.toContain("only in room 1");
    });
  });

  describe("negative", () => {
    it("detects a client that pushes an unsafe link card", async () => {
      server = await startServer({ seedBlocks: 3 });
      const evil = await connect("attack");
      const card = new Y.XmlElement("linkCard");
      card.setAttribute("url", "javascript:alert(1)");
      evil.ydoc.getXmlFragment(BODY).insert(0, [card]);
      await until(() => server!.invalid.length > 0, "server-side detection");
      expect(server.invalid[0]).toMatchObject({ room: "attack", reason: expect.stringMatching(/url must be/) });
    });

    it("detects a duplicated block id from a client", async () => {
      server = await startServer({ seedBlocks: 0 });
      const c = await connect("dupes");
      appendParagraph(c.ydoc, "one", "same");
      appendParagraph(c.ydoc, "two", "same");
      await until(() => server!.invalid.some((i) => /duplicate block id/.test(i.reason)), "duplicate detection");
    });

    it("rejects a bad seed size", async () => {
      await expect(startServer({ seedBlocks: -1 })).rejects.toThrow(RangeError);
      await expect(startServer({ seedBlocks: 1.5 })).rejects.toThrow(RangeError);
    });

    it("disconnects clients when the server stops", async () => {
      server = await startServer({ seedBlocks: 1 });
      const { provider } = await connect("closing");
      // The provider reports a server-side shutdown as a "close" event (code 1000), not "disconnect".
      let closed = false;
      provider.on("close", () => (closed = true));
      await new Promise((r) => setTimeout(r, 50));
      expect(closed).toBe(false); // still connected while the server runs
      await server.stop();
      server = undefined;
      await until(() => closed, "close event");
    });
  });

  describe("edge cases", () => {
    it("seeds a room once: a second client doesn't duplicate the page", async () => {
      server = await startServer({ seedBlocks: 10 });
      const a = await connect("once");
      const b = await connect("once");
      await new Promise((r) => setTimeout(r, 100));
      expect(yDocToDoc(a.ydoc).childCount).toBe(10);
      expect(yDocToDoc(b.ydoc).childCount).toBe(10);
    });

    it("converges with five clients editing at once", async () => {
      server = await startServer({ seedBlocks: 0 });
      const clients = await Promise.all(Array.from({ length: 5 }, () => connect("crowd")));
      clients.forEach((c, i) => appendParagraph(c.ydoc, `client ${i}`, `c${i}`));
      // 5 appended paragraphs; the empty body reads as one empty paragraph only while nothing is there.
      await until(() => clients.every((c) => yDocToDoc(c.ydoc).childCount === 5), "all five edits everywhere");
      const first = yDocToDoc(clients[0]!.ydoc);
      for (const c of clients) expect(yDocToDoc(c.ydoc).eq(first)).toBe(true);
      expect(server.invalid).toEqual([]);
    });

    it("handles room names with Unicode and the maximum seed size boundary of 1", async () => {
      server = await startServer({ seedBlocks: 1 });
      const { ydoc } = await connect("ルーム-1");
      expect(yDocToDoc(ydoc).childCount).toBe(1);
    });

    it("keeps recording later problems after an invalid change (it doesn't stop checking)", async () => {
      server = await startServer({ seedBlocks: 0 });
      const c = await connect("repeat");
      appendParagraph(c.ydoc, "a", "dup");
      appendParagraph(c.ydoc, "b", "dup");
      await until(() => server!.invalid.length >= 1, "first detection");
      const before = server.invalid.length;
      appendParagraph(c.ydoc, "c", "other");
      await until(() => server!.invalid.length > before, "detection after a further change");
    });

    it("can be stopped twice without throwing", async () => {
      const s = await startServer({ seedBlocks: 0 });
      await s.stop();
      await expect(s.stop()).resolves.toBeUndefined();
    });

    it("picks a free port when given 0, and two servers get different ports", async () => {
      const one = await startServer({ port: 0, seedBlocks: 0 });
      const two = await startServer({ port: 0, seedBlocks: 0 });
      try {
        expect(one.port).toBeGreaterThan(0);
        expect(one.port).not.toBe(two.port);
        expect(one.url).toBe(`ws://127.0.0.1:${one.port}`);
      } finally {
        await one.stop();
        await two.stop();
      }
    });
  });
});
