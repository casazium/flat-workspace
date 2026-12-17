import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { PageSocket, SIGNED_OUT, type PageStatus } from "./client.ts";
import { newPage, sleep, storedText, token, until } from "./harness.ts";
import { startPageServer, type PageServer } from "./server.ts";
import { paragraph } from "./testkit.ts";

/** The client's change notifications and fetched tokens, which the web app relies on (M1 plan, PR 5). */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let server: PageServer;
let sockets: PageSocket[] = [];
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets = [];
  await server.stop();
});
async function socket(gate?: { maxUpdateBytes: number }): Promise<PageSocket> {
  server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: () => "edit", ...(gate === undefined ? {} : { gate }) });
  const s = new PageSocket(server.url);
  sockets.push(s);
  return s;
}

describe("positive", () => {
  it("tells listeners when the page opens and when an edit is saved", async () => {
    const s = await socket();
    const id = await newPage(pool);
    const h = s.open(id, token("alice"));
    const seen: Array<{ status: PageStatus; saved: boolean }> = [];
    h.onChange(() => seen.push({ status: h.status, saved: h.saved }));
    await until(() => seen.some((x) => x.status === "open"), "a notification for open");
    const before = seen.length;
    h.doc.transact(() => h.doc.getXmlFragment("body").insert(0, [paragraph("b_1", "hello")]));
    await until(() => seen.slice(before).some((x) => x.saved), "a notification that it's saved");
    expect(seen.slice(before).some((x) => !x.saved)).toBe(true);
  });

  it("fetches a token when it connects, and a new one when it reconnects", async () => {
    const s = await socket();
    const id = await newPage(pool);
    let fetched = 0;
    const h = s.open(id, async () => {
      fetched++;
      return token("alice");
    });
    await until(() => h.status === "open", "open");
    expect(fetched).toBe(1);
    s.socket.webSocket?.close();
    await until(() => fetched >= 2 && h.status === "open", "a second token after reconnecting");
  });
});

describe("negative", () => {
  it("stops a page that sends an update over the limit, once, while another page on the socket keeps saving", async () => {
    const s = await socket({ maxUpdateBytes: 4_000 });
    const big = await newPage(pool);
    const small = await newPage(pool);
    const heavy = s.open(big, token("alice"), undefined, 4_000);
    const light = s.open(small, token("alice"), undefined, 4_000);
    await until(() => heavy.status === "open" && light.status === "open", "both open");
    heavy.doc.transact(() => heavy.doc.getXmlFragment("body").insert(0, [paragraph("b_big", "x".repeat(20_000))]));
    await until(() => heavy.status === "too-large", "the heavy page stops");
    expect(heavy.reason).toMatch(/over the 4000-byte limit/);
    expect(heavy.resyncs).toBe(0);
    light.doc.transact(() => light.doc.getXmlFragment("body").insert(0, [paragraph("b_small", "still saving")]));
    await until(() => light.saved, "the other page saves");
    expect(await storedText(pool, small)).toContain("still saving");
    expect(await storedText(pool, big)).not.toContain("xxxx");
  });


  it("stops a page as expired when its token is refused because the session is over, and fetches no more (M7 PR 6b)", async () => {
    const s = await socket();
    const id = await newPage(pool);
    let asked = 0;
    const h = s.open(id, async () => {
      asked++;
      throw Object.assign(new Error("sign in first"), { status: 401 });
    });
    await until(() => h.status === "expired", "expired");
    expect(h.reason).toBe(SIGNED_OUT);
    const after = asked;
    await sleep(300);
    expect(asked).toBe(after);
  });

  it("reports a refused token as denied, and notifies", async () => {
    const s = await socket();
    const id = await newPage(pool);
    const h = s.open(id, async () => "not-a-token");
    const statuses: PageStatus[] = [];
    h.onChange(() => statuses.push(h.status));
    await until(() => h.status === "denied", "denied");
    expect(statuses).toContain("denied");
    expect(h.saved).toBe(false);
  });

  it("stops calling a listener once it is removed", async () => {
    const s = await socket();
    const id = await newPage(pool);
    const h = s.open(id, token("alice"));
    let calls = 0;
    const off = h.onChange(() => calls++);
    off();
    await until(() => h.status === "open", "open");
    h.close();
    expect(calls).toBe(0);
  });
});

describe("edge cases", () => {
  it("keeps trying when fetching a token fails for another reason, and opens once it works (M7 PR 6b)", async () => {
    const s = await socket();
    const id = await newPage(pool);
    let asked = 0;
    const h = s.open(id, async () => {
      if (++asked < 3) throw Object.assign(new Error("offline"), { status: asked === 1 ? 0 : 503 });
      return token("alice");
    });
    await until(() => h.status === "open", "opens on the third try");
    expect(asked).toBeGreaterThanOrEqual(3);
  });

  it("lets a listener remove itself while being called, without skipping the others", async () => {
    const s = await socket();
    const id = await newPage(pool);
    const h = s.open(id, token("alice"));
    let first = 0;
    let second = 0;
    const off = h.onChange(() => {
      first++;
      off();
    });
    h.onChange(() => second++);
    await until(() => h.status === "open", "open");
    h.close();
    expect(first).toBe(1);
    expect(second).toBeGreaterThanOrEqual(2);
  });

  it("notifies once for close and not again for a second close", async () => {
    const s = await socket();
    const id = await newPage(pool);
    const h = s.open(id, token("alice"));
    await until(() => h.status === "open", "open");
    let calls = 0;
    h.onChange(() => calls++);
    h.close();
    h.close();
    expect(h.status).toBe("closed");
    expect(calls).toBe(1);
  });
});
