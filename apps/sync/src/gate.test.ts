import { BODY, decodeDoc, DocumentError, MAX_DEPTH } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addsContent, copyDoc, fullCheck, GateRejection, growthOf, MAX_PAGE_BYTES, missesHistory, PAGE_FULL, pendingBytes, REJECTED, RESYNC, SPLIT_BYTES, UpdateGate } from "./gate.ts";
import { edit, elements, firstText, oracle, page, paragraph, tableCell } from "./testkit.ts";

/** Long synchronous work yields between steps, so Vitest's worker can answer its heartbeat on a slow CI machine. */
const breathe = () => new Promise((resolve) => setImmediate(resolve));
afterEach(async () => void (await breathe()));

/** A live page, its gate, and a fresh client copy to make edits on. */
function setup(blocks = 30) {
  const live = page(blocks);
  const gate = new UpdateGate(live);
  return { live, gate, client: () => copyDoc(live) };
}

/** Assert the gate accepts the update, agrees with the reference, and leaves everything consistent. */
function accepts(gate: UpdateGate, update: Uint8Array) {
  expect(oracle(gate.live, update)).toBe(true);
  gate.check(update);
  fullCheck(gate.live);
  expect(gate.inSync()).toBe(true);
}

/** Assert the gate rejects the update with this reason, agrees with the reference, and the live page is unchanged. */
function rejects(gate: UpdateGate, update: Uint8Array, reason: RegExp, code = REJECTED, gateOnlyRule = false) {
  // Size and pending caps are the gate's own limits; every other rejection must match the reference check.
  if (code === REJECTED && !gateOnlyRule) expect(oracle(gate.live, update)).toBe(false);
  const before = Y.encodeStateAsUpdate(gate.live);
  let error: unknown;
  try {
    gate.check(update);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(GateRejection);
  expect((error as GateRejection).code).toBe(code);
  expect((error as GateRejection).reason).toMatch(reason);
  expect(Y.encodeStateAsUpdate(gate.live)).toEqual(before);
  expect(gate.inSync()).toBe(true);
}

const block = (body: Y.XmlFragment, i: number) => body.get(i) as Y.XmlElement;

/** A gate whose page may grow `room` bytes past its size now, with a clock the test moves. */
function sized(room: number, measureEveryMs = 10_000) {
  const live = page(30);
  const clock = { t: 0 };
  const gate = new UpdateGate(live, { maxPageBytes: Y.encodeStateAsUpdate(live).length + room, measureEveryMs, now: () => clock.t });
  return { live, gate, clock, client: () => copyDoc(live) };
}
const typing = (c: Y.Doc, text: string) => edit(c, (body) => firstText(block(body, 0)).insert(0, text));

/** Bytes in the encoding updates use: unsigned and signed variable-length integers, and strings. */
const bytes = {
  uint(n: number): number[] {
    const out: number[] = [];
    while (n > 127) {
      out.push(0x80 | n % 128);
      n = Math.floor(n / 128);
    }
    return [...out, n];
  },
  int(n: number): number[] {
    const out = [(n > 63 ? 0x80 : 0) | (n % 64)];
    n = Math.floor(n / 64);
    while (n > 0) {
      out.push((n > 127 ? 0x80 : 0) | n % 128);
      n = Math.floor(n / 128);
    }
    return out;
  },
  string: (text: string): number[] => [...bytes.uint(new TextEncoder().encode(text).length), ...new TextEncoder().encode(text)],
};

/** A page of one paragraph holding `chars` characters typed as one run, as a long paste is. */
function longRun(chars: number): Y.Doc {
  const live = new Y.Doc();
  live.getXmlFragment(BODY).insert(0, [paragraph("p-long", "a".repeat(chars))]);
  return live;
}
/** Deletes every other character of the first paragraph's text in [from, to): each a range of its own, each a split. */
const alternate = (c: Y.Doc, from: number, to: number) =>
  edit(c, (body) => {
    const text = firstText(block(body, 0));
    for (let i = to - 2; i >= from; i -= 2) text.delete(i, 1);
  });
/** Inserts one character at every other position of the first paragraph's text in [from, to). */
const sprinkle = (c: Y.Doc, from: number, to: number) =>
  edit(c, (body) => {
    const text = firstText(block(body, 0));
    for (let i = to - 2; i >= from; i -= 2) text.insert(i, "b");
  });

describe("UpdateGate", () => {
  describe("positive", () => {
    it("accepts typing, and applies it to the live page", () => {
      const { gate, client } = setup();
      const c = client();
      accepts(gate, edit(c, (body) => firstText(block(body, 0)).insert(0, "typed ")));
      expect(gate.live.getXmlFragment(BODY).toString()).toContain("typed ");
      expect(gate.accepted).toBe(1);
    });

    it("accepts inserting, deleting and moving blocks", () => {
      const { gate, client } = setup();
      accepts(gate, edit(client(), (body) => body.insert(2, [paragraph("new-a"), paragraph("new-b")])));
      accepts(gate, edit(client(), (body) => body.delete(0, 3)));
      accepts(
        gate,
        edit(client(), (body) => {
          const moved = block(body, 0).clone();
          body.delete(0, 1);
          body.insert(body.length, [moved]);
        }),
      );
    });

    it("accepts attribute and mark changes", () => {
      const { gate, client } = setup();
      accepts(gate, edit(client(), (body) => body.insert(0, [(() => { const h = new Y.XmlElement("heading"); h.setAttribute("id", "h-new"); h.setAttribute("level", 2 as never); return h; })()])));
      accepts(gate, edit(client(), (body) => block(body, 0).setAttribute("level", 3 as never)));
      accepts(gate, edit(client(), (body) => firstText(block(body, 1)).format(0, 2, { bold: {}, link: { href: "https://example.com" } })));
    });

    it("accepts a paste of many blocks and an offline batch of many edits in one update", () => {
      const { gate, client } = setup();
      accepts(gate, edit(client(), (body) => body.insert(0, Array.from({ length: 200 }, (_, i) => paragraph(`paste-${i}`)))));
      const offline = client();
      const updates: Uint8Array[] = [];
      for (let i = 0; i < 20; i++) updates.push(edit(offline, (body) => firstText(block(body, i)).insert(0, `${i}`)));
      accepts(gate, Y.mergeUpdates(updates));
    });

    it("accepts edits inside a 1,000-item list and a large table, validating only what changed", () => {
      const { gate, client } = setup(5);
      accepts(
        gate,
        edit(client(), (body) => {
          const list = new Y.XmlElement("bulletList");
          list.setAttribute("id", "big-list");
          list.insert(0, Array.from({ length: 1_000 }, (_, i) => { const li = new Y.XmlElement("listItem"); li.insert(0, [paragraph(`li-${i}`, "item")]); return li; }));
          const table = new Y.XmlElement("table");
          table.setAttribute("id", "big-table");
          table.insert(0, Array.from({ length: 50 }, () => { const row = new Y.XmlElement("tableRow"); row.insert(0, Array.from({ length: 10 }, () => { const cell = new Y.XmlElement("tableCell"); cell.insert(0, [paragraph(null, "c")]); return cell; })); return row; }));
          body.insert(0, [list, table]);
        }),
      );
      accepts(gate, edit(client(), (body) => firstText(elements(body, "listItem")[500]!).insert(0, "x")));
      accepts(gate, edit(client(), (body) => firstText(elements(body, "tableCell")[255]!).insert(0, "y")));
    });

    it("accepts two clients' concurrent edits, merged", () => {
      const { gate, client } = setup();
      const a = edit(client(), (body) => body.insert(0, [paragraph("from-a")]));
      const b = edit(client(), (body) => body.insert(0, [paragraph("from-b")]));
      accepts(gate, a);
      accepts(gate, b);
      expect(gate.live.getXmlFragment(BODY).length).toBe(32);
    });
  });

  describe("positive, the page's size (decision 0114)", () => {
    it("knows the page's size from the start, and adds each update it takes", () => {
      const { gate, live, client } = sized(10_000);
      const start = Y.encodeStateAsUpdate(live).length;
      expect(gate.size).toBe(start);
      const update = typing(client(), "more ");
      const growth = growthOf(update, live);
      // Typing adds one struct and deletes nothing; its delete set is the one byte saying so.
      expect(growth).toBe(update.length - 1 + SPLIT_BYTES);
      gate.check(update);
      expect(gate.size).toBe(start + growth);
      // An estimate that errs high: never below the exact size.
      expect(gate.size).toBeGreaterThanOrEqual(Y.encodeStateAsUpdate(live).length);
    });

    it("takes additions while the page has room", () => {
      const { gate, client } = sized(10_000);
      for (let i = 0; i < 5; i++) accepts(gate, typing(client(), `line ${i} `));
    });
  });

  describe("negative", () => {
    it("refuses an addition past the page's size limit, leaving the page as it was", () => {
      const { gate, client } = sized(100);
      rejects(gate, typing(client(), "x".repeat(500)), /^page larger than \d+ bytes$/, PAGE_FULL);
    });

    it.each([
      ["an unknown node type", (body: Y.XmlFragment) => body.insert(0, [new Y.XmlElement("script")]), /unknown node type "script"/],
      ["the doc node as a block", (body: Y.XmlFragment) => body.insert(0, [new Y.XmlElement("doc")]), /unknown node type "doc"/],
      ["a node in the wrong place", (body: Y.XmlFragment) => body.insert(0, [new Y.XmlElement("listItem")]), /blocks|content/],
      ["a bad heading level", (body: Y.XmlFragment) => { const h = new Y.XmlElement("heading"); h.setAttribute("level", 7 as never); body.insert(0, [h]); }, /level must be one of/],
      ["an unsafe link", (body: Y.XmlFragment) => firstText(block(body, 0)).format(0, 1, { link: { href: "javascript:alert(1)" } }), /link href/],
      ["an unsafe link card", (body: Y.XmlFragment) => { const c = new Y.XmlElement("linkCard"); c.setAttribute("url", "data:text/html,x"); body.insert(0, [c]); }, /url must be/],
      ["a duplicate id across blocks", (body: Y.XmlFragment) => body.insert(0, [paragraph(block(body, 3).getAttribute("id") as string)]), /duplicate block id/],
      ["a duplicate id within one paste", (body: Y.XmlFragment) => body.insert(0, [paragraph("twin"), paragraph("twin")]), /duplicate block id "twin"/],
      ["a duplicate id within one block", (body: Y.XmlFragment) => { const q = new Y.XmlElement("quote"); q.setAttribute("id", "q"); q.insert(0, [paragraph("q")]); body.insert(0, [q]); }, /duplicate block id "q"/],
      ["a duplicate id via an id change", (body: Y.XmlFragment) => block(body, 0).setAttribute("id", block(body, 1).getAttribute("id") as string), /duplicate block id/],
      ["a blank id", (body: Y.XmlFragment) => block(body, 0).setAttribute("id", " "), /non-blank/],
      ["an extra root type", (_body: Y.XmlFragment, doc: Y.Doc) => doc.getMap("side-channel").set("k", "v"), /unexpected root type "side-channel"/],
      ["a map entry on the body", (body: Y.XmlFragment) => Y.XmlElement.prototype.setAttribute.call(body, "k", "v"), /body can't have attributes/],
      ["formatting items in an element", (body: Y.XmlFragment) => Y.XmlText.prototype.insert.call(block(body, 0) as unknown as Y.XmlText, 0, "x", { bold: {} }), /children must be elements or text/],
      ["a subdocument", (body: Y.XmlFragment) => Y.Array.prototype.insert.call(block(body, 0) as unknown as Y.Array<unknown>, 0, [new Y.Doc()]), /children must be elements or text/],
      ["an undeclared attribute on a node", (body: Y.XmlFragment) => block(body, 0).setAttribute("onclick", "x"), /attribute "onclick" isn't part of the schema/],
      ["an undeclared attribute on a mark", (body: Y.XmlFragment) => firstText(block(body, 0)).format(0, 1, { link: { href: "https://e.com", target: "_blank" } }), /mark "link": attribute "target"/],
      ["an unknown mark", (body: Y.XmlFragment) => firstText(block(body, 0)).format(0, 1, { blink: {} }), /unknown mark "blink"/],
      ["an object as an attribute value", (body: Y.XmlFragment) => block(body, 0).setAttribute("id", { x: 1 } as never), /must be a string, number, boolean or null/],
      ["a Y type as an attribute value", (body: Y.XmlFragment) => block(body, 0).setAttribute("id", new Y.Text() as never), /must be a string, number, boolean or null/],
      ["an embed in text", (body: Y.XmlFragment) => firstText(block(body, 0)).insertEmbed(0, { x: 1 }), /only contain characters and formatting/],
      ["an attribute on text", (body: Y.XmlFragment) => firstText(block(body, 0)).setAttribute("k", "v"), /text can't have attributes/],
      ["bare text at the top level", (body: Y.XmlFragment) => body.insert(0, [new Y.XmlText("loose")]), /only contain blocks/],
      ["text in an element that takes no text", (body: Y.XmlFragment) => { const d = new Y.XmlElement("divider"); d.insert(0, [new Y.XmlText("x")]); body.insert(0, [d]); }, /text isn't allowed here/],
    ])("rejects %s", (_name, fn, reason) => {
      const { gate, client } = setup();
      const c = client();
      rejects(gate, edit(c, fn), reason);
    });

    it("rejects garbage bytes, and updates over the size cap", () => {
      const live = page(5);
      const gate = new UpdateGate(live, { maxUpdateBytes: 1_000 });
      rejects(gate, new Uint8Array([1, 2, 3, 250, 251]), /invalid update/);
      rejects(gate, edit(copyDoc(live), (body) => body.insert(0, Array.from({ length: 50 }, (_, i) => paragraph(`big-${i}`, "x".repeat(50))))), /larger than 1000 bytes/, REJECTED, true);
    });

    it("rejects nesting deeper than the limit, even when added deep inside an existing tree", () => {
      const { gate, client } = setup(3);
      let inner = paragraph(null, "deep");
      for (let i = 0; i < MAX_DEPTH - 2; i++) {
        const q = new Y.XmlElement("quote");
        q.insert(0, [inner]);
        inner = q;
      }
      accepts(gate, edit(client(), (body) => body.insert(0, [inner])));
      const deepest = () => elements(gate.live.getXmlFragment(BODY), "quote").at(-1)!;
      expect(deepest()).toBeDefined();
      // One more level inside the deepest quote crosses the limit.
      rejects(
        gate,
        edit(client(), (body) => {
          const quotes = elements(body, "quote");
          const q = new Y.XmlElement("quote");
          q.insert(0, [paragraph(null, "too deep")]);
          quotes.at(-1)!.insert(0, [q]);
        }),
        /deeper than/,
      );
    });

    it("refuses to build a gate over an invalid page", () => {
      const live = page(5);
      live.getXmlFragment(BODY).insert(0, [new Y.XmlElement("bogus")]);
      expect(() => new UpdateGate(live)).toThrow(DocumentError);
    });
  });

  describe("edge cases", () => {
    it("takes deletions on a full page, and additions again once a measure finds the room they freed", () => {
      const { gate, clock, client } = sized(100);
      rejects(gate, typing(client(), "y".repeat(500)), /^page larger than/, PAGE_FULL);
      // Deleting most of the page: allowed, though the running size, which deletions don't lower, stays high.
      accepts(gate, edit(client(), (body) => body.delete(0, 25)));
      // Within the measuring interval the size isn't measured again: refused on the estimate.
      rejects(gate, typing(client(), "y".repeat(500)), /^page larger than/, PAGE_FULL);
      // Something was deleted since the last measure: the next comes sooner, and finds the room.
      clock.t += 1_000;
      accepts(gate, typing(client(), "y".repeat(500)));
    });

    it("without a deletion since, waits the full interval to measure again", () => {
      const { gate, clock, client } = sized(100);
      rejects(gate, typing(client(), "y".repeat(500)), /^page larger than/, PAGE_FULL);
      clock.t += 1_000;
      rejects(gate, typing(client(), "y".repeat(500)), /^page larger than/, PAGE_FULL);
    });

    it("never lets the running size fall below the page's, through deletions or insertions that split text", () => {
      const live = longRun(20_000);
      const gate = new UpdateGate(live);
      for (let i = 0; i < 10; i++) {
        accepts(gate, alternate(copyDoc(live), i * 2_000, i * 2_000 + 1_000));
        expect(gate.size).toBeGreaterThanOrEqual(Y.encodeStateAsUpdate(live).length);
        accepts(gate, sprinkle(copyDoc(live), i * 2_000 + 1_000, i * 2_000 + 2_000));
        expect(gate.size).toBeGreaterThanOrEqual(Y.encodeStateAsUpdate(live).length);
      }
    });

    it("charges nothing for a handshake that brings nothing new, however many deletions the page has had", async () => {
      const live = longRun(20_000);
      const gate = new UpdateGate(live, { maxPageBytes: Y.encodeStateAsUpdate(live).length + 400_000, now: () => 0 });
      for (let i = 0; i < 5; i++) accepts(gate, alternate(copyDoc(live), i * 4_000, i * 4_000 + 2_000));
      const before = gate.size;
      // Each device opening the page sends all it has, every deletion included: the page doesn't change.
      for (let i = 0; i < 50; i++) {
        await breathe();
        const device = copyDoc(live);
        expect(growthOf(Y.encodeStateAsUpdate(device), live)).toBe(0);
        accepts(gate, Y.encodeStateAsUpdate(device));
      }
      expect(gate.size).toBe(before);
      // And typing is still taken, with no exact measure in between.
      accepts(gate, typing(copyDoc(live), "still room"));
      // CI's runners have taken 14 to 28 s, so the default 20 was no margin.
    }, 120_000);

    it("charges a device's handshake for what it brings new, not for the deletions the page already has", () => {
      const live = longRun(20_000);
      const gate = new UpdateGate(live);
      accepts(gate, alternate(copyDoc(live), 0, 10_000));
      const device = copyDoc(live);
      edit(device, (body) => firstText(block(body, 0)).insert(0, "offline"));
      const handshake = Y.encodeStateAsUpdate(device);
      // Its 5,000 old deletions aren't charged, so it costs about as much as the typing alone.
      expect(growthOf(handshake, live)).toBeLessThan(handshake.length - 5_000 * 2 + 4 * SPLIT_BYTES);
      expect(growthOf(handshake, live)).toBeGreaterThan(0);
    });

    it("stays at or above the page's size with the largest client ids and clocks an update can carry", () => {
      const live = new Y.Doc();
      live.getXmlFragment(BODY).insert(0, [paragraph("p1", "a")]);
      const gate = new UpdateGate(live, { maxPageBytes: 1e9 });
      const varuint = (n: number): number[] => {
        const out: number[] = [];
        while (n > 127) {
          out.push(0x80 | n % 128);
          n = Math.floor(n / 128);
        }
        return [...out, n];
      };
      const big = Number.MAX_SAFE_INTEGER;
      // A struct that moves the largest client's clock far on, then text from that client, then every other letter gone.
      gate.check(Uint8Array.from([1, 1, ...varuint(big), 0, 0, ...varuint(2 ** 52), 0]));
      const writer = copyDoc(live);
      writer.clientID = big;
      accepts(gate, edit(writer, (body) => firstText(block(body, 0)).insert(1, "y")));
      const more = copyDoc(live);
      more.clientID = big;
      accepts(gate, edit(more, (body) => firstText(block(body, 0)).insert(1, "z".repeat(5_000))));
      expect(gate.size).toBeGreaterThanOrEqual(Y.encodeStateAsUpdate(live).length);
      accepts(gate, alternate(copyDoc(live), 2, 5_000));
      expect(gate.size).toBeGreaterThanOrEqual(Y.encodeStateAsUpdate(live).length);
    });

    it("refuses an attribute holding more than one value, which would be stored unseen", () => {
      const live = page(3);
      const gate = new UpdateGate(live);
      const id = (live.getXmlFragment(BODY).get(0) as Y.XmlElement)._map.get("id")!;
      const values = Array.from({ length: 1_000 }, () => [125, ...bytes.int(2 ** 31 + 1)]).flat();
      // One struct from client 777: a value list for "id", placed after the attribute's current value.
      const update = Uint8Array.from([
        1, 1, ...bytes.uint(777), 0,
        8 | 0x80 | 0x20, ...bytes.uint(id.id.client), ...bytes.uint(id.id.clock + id.length - 1),
        ...bytes.uint(1_001), ...values, 119, ...bytes.string("b2"),
        0,
      ]);
      rejects(gate, update, /attribute "id" must hold one value$/, REJECTED, true);
    });

    it("refuses an empty deleted range at the end of a client's history as an invalid update, not with an error", () => {
      const live = page(3);
      const gate = new UpdateGate(live);
      const client = live.clientID;
      const update = Uint8Array.from([0, 1, ...bytes.uint(client), 1, ...bytes.uint(Y.getState(live.store, client)), 0]);
      // Yjs can't apply it; refused as such, it counts against whoever sent it.
      expect(growthOf(update, live)).toBe(0);
      rejects(gate, update, /^invalid update/, REJECTED, true);
    });

    it("charges an element's deletion for its children's deletions, though the update names only the element", async () => {
      const live = new Y.Doc();
      for (const id of ["keep", "gone"]) {
        const p = new Y.XmlElement("paragraph");
        p.setAttribute("id", id);
        p.insert(0, [new Y.XmlText()]);
        live.getXmlFragment(BODY).push([p]);
      }
      const gate = new UpdateGate(live, { maxPageBytes: 1e9 });
      // Many writers, each its own client with a large id, each adding a letter to the second paragraph.
      const author = copyDoc(live);
      for (let i = 0; i < 2_000; i++) {
        if (i % 100 === 0) await breathe();
        const writer = copyDoc(author);
        writer.clientID = 2 ** 52 + i * 7;
        Y.applyUpdate(author, edit(writer, (body) => {
          const text = block(body, 1).get(0) as Y.XmlText;
          text.insert(i % 2 === 1 ? 0 : text.length, "x");
        }));
      }
      accepts(gate, Y.encodeStateAsUpdate(author, Y.encodeStateVector(live)));
      gate.rebuild();
      const before = Y.encodeStateAsUpdate(live).length;
      const element = (live.getXmlFragment(BODY).get(1) as Y.XmlElement)._item!;
      // A delete set naming only the paragraph: Yjs deletes everything in it, and each writer's deletion is recorded.
      accepts(gate, Uint8Array.from([0, 1, ...bytes.uint(element.id.client), 1, ...bytes.uint(element.id.clock), 1]));
      expect(Y.encodeStateAsUpdate(live).length - before).toBeGreaterThan(1_000);
      expect(gate.size).toBeGreaterThanOrEqual(Y.encodeStateAsUpdate(live).length);
    }, 120_000);

    it("refuses deletions that would split a full page far past its limit, though they add nothing", () => {
      const live = longRun(40_000);
      const exact = Y.encodeStateAsUpdate(live).length;
      const gate = new UpdateGate(live, { maxPageBytes: exact });
      const update = alternate(copyDoc(live), 0, 40_000);
      expect(addsContent(update, live)).toBe(false);
      // Taken, the page would grow by megabytes: more than a page loaded at its limit may grow by deleting.
      expect(growthOf(update, live)).toBeGreaterThan(1024 * 1024);
      rejects(gate, update, /^page larger than/, PAGE_FULL);
      expect(Y.encodeStateAsUpdate(live).length).toBe(exact);
    });

    it("lets a page loaded over its limit grow by deleting only a little past its size then", () => {
      const live = longRun(40_000);
      const slack = 100_000;
      const gate = new UpdateGate(live, { maxPageBytes: 1_000, trimSlackBytes: slack, measureEveryMs: 0, remeasureAfterTrimMs: 0 });
      const start = gate.size;
      for (let from = 0; from < 40_000; from += 1_000) {
        try {
          gate.check(alternate(copyDoc(live), from, from + 1_000));
        } catch (error) {
          expect((error as GateRejection).code).toBe(PAGE_FULL);
          break;
        }
      }
      // Some were taken before the refusal, and no more than the slack allows.
      expect(gate.accepted).toBeGreaterThan(0);
      expect(gate.accepted).toBeLessThan(40);
      expect(Y.encodeStateAsUpdate(live).length).toBeLessThanOrEqual(start + slack);
    }, 20_000);

    it("opens a page already larger than the limit, and lets it shrink", () => {
      const live = page(30);
      const gate = new UpdateGate(live, { maxPageBytes: 10 });
      expect(gate.size).toBeGreaterThan(10);
      accepts(gate, edit(copyDoc(live), (body) => body.delete(0, 1)));
      rejects(gate, typing(copyDoc(live), "z"), /^page larger than 10 bytes$/, PAGE_FULL);
    });

    it("tells an update that adds content from one that only deletes or repeats what the page has", () => {
      const live = page(5);
      expect(addsContent(typing(copyDoc(live), "a"), live)).toBe(true);
      expect(addsContent(edit(copyDoc(live), (body) => body.delete(0, 1)), live)).toBe(false);
      expect(addsContent(Y.encodeStateAsUpdate(live), live)).toBe(false);
      // What the page has, with something new merged in, still adds; what it has, with deletions, doesn't.
      const c = copyDoc(live);
      const added = typing(c, "new");
      expect(addsContent(Y.mergeUpdates([Y.encodeStateAsUpdate(live), added]), live)).toBe(true);
      const d = copyDoc(live);
      const deleted = edit(d, (body) => body.delete(0, 2));
      expect(addsContent(Y.mergeUpdates([Y.encodeStateAsUpdate(live), deleted]), live)).toBe(false);
    });

    it("takes a size measured elsewhere, as compaction gives it", () => {
      const { gate, client } = sized(100);
      gate.resize(0);
      accepts(gate, typing(client(), "w".repeat(500)));
    });

    it(`limits pages to ${MAX_PAGE_BYTES / (1024 * 1024)} MB unless told otherwise`, () => {
      expect(MAX_PAGE_BYTES).toBe(32 * 1024 * 1024);
    });

    it("accepts an empty page and deleting every block", () => {
      const live = new Y.Doc();
      live.getXmlFragment(BODY);
      const gate = new UpdateGate(live);
      accepts(gate, edit(copyDoc(live), (body) => body.insert(0, [paragraph("first")])));
      accepts(gate, edit(copyDoc(live), (body) => body.delete(0, body.length)));
      expect(gate.live.getXmlFragment(BODY).length).toBe(0);
    });

    it("accepts a valid update right after a rejection", () => {
      const { gate, client } = setup();
      rejects(gate, edit(client(), (body) => body.insert(0, [new Y.XmlElement("bogus")])), /unknown node type/);
      accepts(gate, edit(client(), (body) => body.insert(0, [paragraph("after")])));
    });

    it("lets an id be reused once its block is deleted, including ids nested inside a deleted block", () => {
      const { gate, client } = setup();
      const quote = new Y.XmlElement("quote");
      quote.setAttribute("id", "outer");
      quote.insert(0, [paragraph("inner-1"), paragraph("inner-2")]);
      accepts(gate, edit(client(), (body) => body.insert(0, [quote])));
      accepts(gate, edit(client(), (body) => body.delete(0, 1)));
      accepts(gate, edit(client(), (body) => body.insert(0, [paragraph("outer"), paragraph("inner-1"), paragraph("inner-2")])));
    });

    it("accepts two blocks swapping ids in one update, and rejects a swap that leaves a duplicate", () => {
      const { gate, client } = setup();
      accepts(
        gate,
        edit(client(), (body) => {
          const a = block(body, 0).getAttribute("id") as string;
          const b = block(body, 1).getAttribute("id") as string;
          block(body, 0).setAttribute("id", b);
          block(body, 1).setAttribute("id", a);
        }),
      );
      rejects(gate, edit(client(), (body) => block(body, 0).setAttribute("id", block(body, 1).getAttribute("id") as string)), /duplicate/);
    });

    it("can't receive a lone surrogate: Yjs's UTF-8 encoding turns it into U+FFFD on the wire", () => {
      const { gate, client } = setup();
      accepts(gate, edit(client(), (body) => firstText(block(body, 0)).insert(0, "\uD83D")));
      expect(firstText(gate.live.getXmlFragment(BODY).get(0) as Y.XmlElement).toString().startsWith("\uFFFD")).toBe(true);
    });

    it("treats an update the page already has as a no-op", () => {
      const { gate, client } = setup();
      const u = edit(client(), (body) => body.insert(0, [paragraph("once")]));
      accepts(gate, u);
      accepts(gate, u);
      expect(gate.live.getXmlFragment(BODY).length).toBe(31);
    });

    it("refuses a new table whose rows differ in width, and mends one that was there (mend.test.ts)", () => {
      const { gate, client } = setup(40);
      const row = (width: number) => {
        const element = new Y.XmlElement("tableRow");
        element.insert(0, Array.from({ length: width }, () => tableCell("x")));
        return element;
      };
      rejects(
        gate,
        edit(client(), (body) => {
          const table = new Y.XmlElement("table");
          table.insert(0, [row(1), row(2)]);
          body.insert(0, [table]);
        }),
        /rows must be the same width/,
      );
      accepts(gate, edit(client(), (body) => elements(body, "tableRow")[0]!.insert(0, [tableCell("x")])));
    });

    it("catches an empty text node hidden in a table row or the body once it fills", () => {
      const { gate, client } = setup(40);
      rejects(gate, edit(client(), (body) => elements(body, "tableRow")[0]!.insert(0, [new Y.XmlText("")])), /text isn't allowed here/);
      rejects(gate, edit(client(), (body) => body.insert(0, [new Y.XmlText("")])), /only contain blocks/);
    });

    it("refuses an update with missing history, touching neither document, then takes it with its history", () => {
      const { gate, live } = setup();
      const c = copyDoc(live);
      const first = edit(c, (body) => body.insert(0, [paragraph("dep-1")]));
      const second = edit(c, (body) => body.insert(0, [paragraph("dep-2")]));
      const before = Y.encodeStateAsUpdate(live);
      expect(() => gate.check(second)).toThrow(expect.objectContaining({ code: RESYNC }));
      expect(pendingBytes(live)).toBe(0);
      expect(Y.encodeStateAsUpdate(live)).toEqual(before);
      expect(gate.inSync()).toBe(true);
      accepts(gate, Y.mergeUpdates([first, second]));
      expect(live.getXmlFragment(BODY).toString()).toContain("dep-2");
    });

    it("checks a withheld invalid block once its history arrives", () => {
      const { gate, live } = setup();
      const c = copyDoc(live);
      const first = edit(c, (body) => body.insert(0, [paragraph("dep-1")]));
      const bad = edit(c, (body) => body.insert(0, [new Y.XmlElement("bogus")]));
      rejects(gate, bad, /history/, RESYNC);
      rejects(gate, Y.mergeUpdates([first, bad]), /unknown node type "bogus"/);
    });

    it.each([
      ["a gap in the sender's own clock", (c: Y.Doc) => { edit(c, (b) => b.insert(0, [paragraph("gap")])); return edit(c, (b) => b.insert(0, [paragraph("after-gap")])); }],
      ["a delete of content the server lacks", (c: Y.Doc) => { edit(c, (b) => b.insert(0, [paragraph("unseen")])); return edit(c, (b) => b.delete(0, 1)); }],
      ["an edit inside a block the server lacks, from another client", (c: Y.Doc) => {
        edit(c, (b) => b.insert(0, [paragraph("unseen-parent")]));
        const other = copyDoc(c);
        return edit(other, (b) => firstText(b.get(0) as Y.XmlElement).insert(1, "x"));
      }],
    ])("detects %s", (_name, make) => {
      const live = page(5);
      expect(missesHistory(make(copyDoc(live)), live)).toBe(true);
    });

    it("finds nothing missing in a normal edit, an empty update, or an update it already has", () => {
      const live = page(5);
      const u = edit(copyDoc(live), (b) => b.insert(0, [paragraph("fine")]));
      expect(missesHistory(u, live)).toBe(false);
      expect(missesHistory(Y.encodeStateAsUpdate(new Y.Doc()), live)).toBe(false);
      expect(missesHistory(Y.encodeStateAsUpdate(live), live)).toBe(false);
    });

    it("never leaves refused content in a snapshot", () => {
      const live = page(5);
      const gate = new UpdateGate(live);
      const c = copyDoc(live);
      edit(c, (body) => body.insert(0, [paragraph("withheld")]));
      expect(() => gate.check(edit(c, (body) => body.insert(0, [paragraph("waiting")])))).toThrow(GateRejection);
      const reloaded = decodeDoc(Y.encodeStateAsUpdate(live));
      expect(reloaded.getXmlFragment(BODY).toString()).not.toContain("waiting");
    });

    it("rejects two marks of one type on the same text, which full validation refuses", () => {
      const { gate, client } = setup();
      rejects(gate, edit(client(), (body) => firstText(block(body, 0)).format(0, 1, { bold: {}, "bold--AAAAAAAA": {} })), /marks/i);
      rejects(gate, edit(client(), (body) => firstText(block(body, 0)).format(0, 1, { link: { href: "https://a.example" }, "link--BBBBBBBB": { href: "https://b.example" } })), /marks/i);
    });

    it("rejects a very deep update in linear time", () => {
      const { gate, client } = setup(3);
      const c = client();
      const update = edit(c, (body) => {
        let current = new Y.XmlElement("quote");
        body.insert(0, [current]);
        for (let i = 0; i < 16_000; i++) {
          const next = new Y.XmlElement("quote");
          current.insert(0, [next]);
          current = next;
        }
      });
      const t = performance.now();
      expect(() => gate.check(update)).toThrow(/deeper than/);
      expect(performance.now() - t).toBeLessThan(1_500); // quadratic took about 1,400 ms here, and CI is slower
      expect(gate.inSync()).toBe(true);
    });

    it("copies parked inserts and parked deletes, which Yjs keeps in its V2 encoding", () => {
      const live = page(5);
      const c = copyDoc(live);
      const missing = edit(c, (body) => body.insert(0, [paragraph("m")]));
      const parkedInsert = edit(c, (body) => body.insert(0, [paragraph("pi")]));
      const parkedDelete = edit(c, (body) => body.delete(1, 1)); // deletes "m", which live doesn't have yet
      Y.applyUpdate(live, parkedInsert);
      Y.applyUpdate(live, parkedDelete);
      expect(live.store.pendingStructs).not.toBeNull();
      expect(live.store.pendingDs).not.toBeNull();
      const copy = copyDoc(live);
      expect(pendingBytes(copy)).toBeGreaterThan(0);
      // Once the missing update arrives, the copy and the original converge on the same content.
      Y.applyUpdate(live, missing);
      Y.applyUpdate(copy, missing);
      expect(pendingBytes(live)).toBe(0);
      expect(pendingBytes(copy)).toBe(0);
      expect(copy.getXmlFragment(BODY).toString()).toBe(live.getXmlFragment(BODY).toString());
      expect(live.getXmlFragment(BODY).toString()).toContain('id="pi"');
      expect(live.getXmlFragment(BODY).toString()).not.toContain('id="m"');
    });

    it("detects a shadow that drifted from the live page, and rebuild() repairs it", () => {
      const { gate, live } = setup();
      live.getXmlFragment(BODY).delete(0, 1);
      expect(gate.inSync()).toBe(false);
      gate.rebuild();
      expect(gate.inSync()).toBe(true);
    });

    it("passes the transaction origin through to the live page", () => {
      const { gate, client } = setup();
      const origins: unknown[] = [];
      gate.live.on("update", (_u: Uint8Array, origin: unknown) => origins.push(origin));
      const origin = { source: "connection" };
      gate.check(edit(client(), (body) => body.insert(0, [paragraph("o")])), origin);
      expect(origins).toEqual([origin]);
    });
  });
});
