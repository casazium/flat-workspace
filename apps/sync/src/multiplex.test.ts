import { BODY } from "@workspace/editor";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { closeCode, PageSocket, type PageHandle } from "./client.ts";
import { addParagraph, bodyText, newPage, storedText, token, until } from "./harness.ts";
import { startPageServer, type PageServer } from "./server.ts";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";

const db = await testDatabase(undefined, { max: 12 });
const pool = db.pool;
let server: PageServer;
let sockets: PageSocket[] = [];
/** Every websocket the server has seen: a socket that was terminated and reconnected counts twice. */
const socketIds = new Set<string>();

afterAll(() => db.drop());
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  socketIds.clear();
  server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: () => "edit", extensions: [{ connected: async ({ socketId }) => void socketIds.add(socketId) }] });
});
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await server.stop(500);
  vi.restoreAllMocks();
});

const socket = () => {
  const s = new PageSocket(server.url);
  sockets.push(s);
  return s;
};

async function openAll(count: number): Promise<{ ids: string[]; pages: PageHandle[]; s: PageSocket }> {
  const ids = await Promise.all(Array.from({ length: count }, () => newPage(pool, 3)));
  const s = socket();
  const pages = ids.map((id) => s.open(id, token()));
  await until(() => pages.every((p) => p.status === "open"), `${count} pages to open`, 20_000);
  return { ids, pages, s };
}

const openSockets = () => socketIds.size;

describe("multiplexing pages over one socket", () => {
  describe("positive", () => {
    it("syncs 50 pages over a single websocket, each with its own content", async () => {
      const { ids, pages } = await openAll(50);
      expect(openSockets()).toBe(1);
      pages.forEach((p, i) => addParagraph(p.doc, `only-${i}`));
      await until(() => pages.every((p) => p.saved), "all saves", 20_000);
      for (const i of [0, 24, 49]) {
        const text = await storedText(pool, ids[i]!);
        expect(text).toContain(`only-${i}"`);
        expect(text).not.toContain(`only-${(i + 1) % 50}"`);
      }
    }, 40_000);

    it("delivers edits to a second client on its own socket", async () => {
      const { ids, pages } = await openAll(10);
      const other = socket();
      const watchers = ids.map((id) => other.open(id, token("bob")));
      await until(() => watchers.every((w) => w.status === "open"), "watchers");
      expect(openSockets()).toBe(2);
      pages.forEach((p, i) => addParagraph(p.doc, `to-bob-${i}`));
      await until(() => watchers.every((w, i) => bodyText(w.doc).includes(`to-bob-${i}"`)), "delivery");
    }, 30_000);
  });

  describe("negative", () => {
    it("closes only the page with an invalid update, even if it keeps typing past the socket's limit", async () => {
      const { pages } = await openAll(50);
      const bad = pages[7]!;
      bad.doc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("script")]);
      await until(() => bad.status === "rejected", "the rejection");
      expect(closeCode(bad.reason ?? "")).toBe(4422);
      // More than the 1,000 queued messages that would make the server terminate the whole socket.
      for (let i = 0; i < 1_100; i++) addParagraph(bad.doc, `after-${i}`);
      const others = pages.filter((p) => p !== bad);
      others.forEach((p, i) => addParagraph(p.doc, `alive-${i}`));
      await until(() => others.every((p) => p.saved), "the other 49 to keep saving", 20_000);
      expect(openSockets()).toBe(1);
      expect(others.every((p) => p.status === "open")).toBe(true);
    }, 60_000);
  });

  describe("edge cases", () => {
    it("revoking one page leaves the others on the socket working", async () => {
      const { ids, pages } = await openAll(3);
      server.revoke("alice", ids[1]!);
      await until(() => pages[1]!.status === "revoked", "revocation");
      addParagraph(pages[0]!.doc, "still-here");
      await until(() => pages[0]!.saved, "save");
      expect(pages[2]!.status).toBe("open");
      expect(openSockets()).toBe(1);
    });

    it("works with a single page, and closing one page keeps the socket open", async () => {
      const { pages } = await openAll(2);
      pages[0]!.close();
      addParagraph(pages[1]!.doc, "one-left");
      await until(() => pages[1]!.saved, "save");
      expect(openSockets()).toBe(1);
    });
  });
});
