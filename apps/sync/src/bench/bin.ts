import { BODY, decodeDoc } from "@workspace/editor";
import { round, summarize } from "@workspace/editor/stats";
import * as Y from "yjs";
import { PageSocket } from "../client.ts";
import { edit } from "../capture.ts";
import { copyDoc, fullCheck, GateRejection, UpdateGate } from "../gate.ts";
import { addParagraph, newPage, token, until } from "../harness.ts";
import { startPageServer } from "../server.ts";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { acquire, append, compact, load } from "../store.ts";
import { elements, firstText, page, paragraph } from "../testkit.ts";

// Page-body benchmark (spike C design 1.7), on a fresh database next to the development one. Needs Postgres from
// spikes/row-sync. Run on a quiet machine.
// Usage: node --expose-gc src/bench/bin.ts [runs] [blocks]
const runs = Number(process.argv[2] ?? 10);
const blocks = Number(process.argv[3] ?? 5_000);
const db = await testDatabase();
const pool = db.pool;
console.error = () => {};

const timed = <T>(fn: () => T): [number, T] => {
  const t = performance.now();
  const value = fn();
  return [performance.now() - t, value];
};
const rows: string[] = [];
const report = (name: string, samples: number[]) => {
  const s = summarize(samples);
  rows.push(`| ${name} | ${round(s.median)} | ${round(s.p95)} |`);
};

/** Time keystrokes through the gate, spread over the page's text nodes. */
function keystrokes(doc: Y.Doc, targets: (body: Y.XmlFragment) => Y.XmlElement[], count = 200): number[] {
  const gate = new UpdateGate(doc);
  const client = copyDoc(doc);
  const nodes = targets(client.getXmlFragment(BODY));
  const samples: number[] = [];
  for (let i = 0; i < count; i++) {
    const node = nodes[Math.floor((i / count) * nodes.length)]!;
    const update = edit(client, () => firstText(node).insert(0, "x"));
    samples.push(timed(() => gate.check(update))[0]);
  }
  gate.destroy();
  client.destroy();
  return samples;
}

const li = (i: number) => {
  const item = new Y.XmlElement("listItem");
  item.insert(0, [paragraph(`li-${i}`, "list item text")]);
  return item;
};
function listPage(n: number): Y.Doc {
  const doc = new Y.Doc();
  const list = new Y.XmlElement("bulletList");
  list.setAttribute("id", "list");
  list.insert(0, Array.from({ length: n }, (_, i) => li(i)));
  doc.getXmlFragment(BODY).insert(0, [list]);
  return doc;
}
function tablePage(rowCount: number, cols: number): Y.Doc {
  const doc = new Y.Doc();
  const table = new Y.XmlElement("table");
  table.setAttribute("id", "table");
  table.insert(0, Array.from({ length: rowCount }, () => {
    const row = new Y.XmlElement("tableRow");
    row.insert(0, Array.from({ length: cols }, () => {
      const cell = new Y.XmlElement("tableCell");
      cell.insert(0, [paragraph(null, "cell")]);
      return cell;
    }));
    return row;
  }));
  doc.getXmlFragment(BODY).insert(0, [table]);
  return doc;
}

const base = page(blocks);
report(`Gate: keystroke, ${blocks}-block page`, keystrokes(base, (b) => elements(b, "paragraph")));
report(`Gate: keystroke, one ${blocks}-item list`, keystrokes(listPage(blocks), (b) => elements(b, "paragraph")));
report("Gate: keystroke, 100x20 table", keystrokes(tablePage(100, 20), (b) => elements(b, "paragraph")));
report(`Baseline: full validation, ${blocks} blocks`, Array.from({ length: runs }, () => timed(() => fullCheck(base))[0]));

const gate = new UpdateGate(copyDoc(base));
const rejectClient = copyDoc(base);
report("Rejection, including shadow rebuild", Array.from({ length: runs }, () => {
  const bad = edit(copyDoc(rejectClient), (b) => b.insert(0, [new Y.XmlElement("script")]));
  return timed(() => {
    try {
      gate.check(bad);
    } catch (e) {
      if (!(e instanceof GateRejection)) throw e;
    }
  })[0];
}));
gate.destroy();

// Storage: a page with a snapshot and 100 log rows.
const id = await newPage(pool, 1);
const stored = copyDoc(base);
await pool.query("UPDATE page_bodies.page_body SET snapshot = $2 WHERE page_id = $1", [id, Y.encodeStateAsUpdate(stored)]);
const epoch = await acquire(pool, id);
const appends: number[] = [];
const storedParagraphs = elements(stored.getXmlFragment(BODY), "paragraph");
for (let i = 0; i < 100; i++) {
  const u = edit(stored, () => firstText(storedParagraphs[i % storedParagraphs.length]!).insert(0, "edit "));
  const t = performance.now();
  await append(pool, id, epoch, u);
  appends.push(performance.now() - t);
}
report("Append one update to the log", appends);
const loads: number[] = [];
for (let i = 0; i < runs; i++) {
  const t = performance.now();
  const s = await load(pool, id);
  const doc = decodeDoc(s.snapshot, ...s.updates);
  const g = new UpdateGate(doc);
  loads.push(performance.now() - t);
  g.destroy();
  doc.destroy();
}
report(`Load ${blocks} blocks + 100 log rows, validated, gate built`, loads);
report("Encode snapshot (blocks the event loop)", Array.from({ length: runs }, () => timed(() => Y.encodeStateAsUpdate(stored))[0]));
const before = (await load(pool, id)).updates.reduce((n, u) => n + u.length, 0);
const compactTime = performance.now();
const result = await compact(pool, id, epoch, () => Y.encodeStateAsUpdate(stored));
rows.push(`| Compact 100 rows (one run) | ${round(performance.now() - compactTime)} | |`);

// 50 pages over one socket.
const server = await startPageServer({ pool, tokenSecret: DEV_SECRET, access: () => "edit" });
const sync: number[] = [];
const saves: number[] = [];
for (let r = 0; r < runs; r++) {
  const ids = await Promise.all(Array.from({ length: 50 }, () => newPage(pool, 20)));
  const socket = new PageSocket(server.url);
  const t = performance.now();
  const pages = ids.map((p) => socket.open(p, token()));
  await until(() => pages.every((p) => p.status === "open"), "50 pages", 30_000);
  sync.push(performance.now() - t);
  const e = performance.now();
  pages.forEach((p, i) => addParagraph(p.doc, `bench-${i}`));
  await until(() => pages.every((p) => p.saved), "50 saves", 30_000);
  saves.push(performance.now() - e);
  pages.forEach((p) => p.close());
  socket.destroy();
  await until(() => ids.every((p) => server.page(p) === undefined), "unload", 30_000);
}
report("50 pages over one socket: all synced", sync);
report("50 pages: an edit on each, all saved in Postgres", saves);

// Rows produced by steady typing (one keystroke every 10 ms).
const typingId = await newPage(pool, 5);
const typingSocket = new PageSocket(server.url);
const typing = typingSocket.open(typingId, token());
await until(() => typing.status === "open", "typing page");
for (let i = 0; i < 200; i++) {
  firstText(elements(typing.doc.getXmlFragment(BODY), "paragraph")[0]!).insert(0, "k");
  await new Promise((r) => setTimeout(r, 10));
}
await until(() => typing.saved, "typing saved");
const typedRows = server.page(typingId)!.writer.rows;
typing.close();
typingSocket.destroy();
await server.stop();

// Memory of one loaded page, with and without its shadow.
// Settle first: closed sockets and unloaded pages from the runs above would otherwise be freed mid-measurement.
const heap = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 50));
    (globalThis as { gc?: () => void }).gc?.();
  }
  return process.memoryUsage().heapUsed / 1_048_576;
};
const h0 = await heap();
const memDoc = copyDoc(base);
const h1 = await heap();
const memGate = new UpdateGate(memDoc);
const h2 = await heap();
memGate.destroy();
memDoc.destroy();

console.log(`Spike C, ${blocks} blocks, ${runs} runs, Node ${process.version}, ${process.platform} ${process.arch}`);
console.log("| Measure | Median (ms) | p95 (ms) |\n| --- | --- | --- |");
console.log(rows.join("\n"));
console.log(`Log bytes before compaction ${before}, snapshot bytes ${result.snapshotBytes}`);
console.log(`Typing: 200 keystrokes produced ${typedRows} rows`);
console.log(`Heap: page ${round(h1 - h0)} MB, gate (shadow + index) ${round(h2 - h1)} MB`);
await db.drop();
process.exit(0);
