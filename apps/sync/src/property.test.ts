import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { copyDoc, fullCheck, GateRejection, missesHistory, pendingBytes, REJECTED, RESYNC, UpdateGate } from "./gate.ts";
import { rand, randomEdit, OP_NAMES } from "./fuzz.ts";
import { oracle, page } from "./testkit.ts";

/**
 * The gate's core claim (design 1.2): its incremental verdict always equals the whole-document reference
 * check, and the live document is always valid and identical to the shadow.
 */

type Outcome = { cases: number; accepted: number; rejected: number; byOp: Map<string, { ok: number; no: number }>; disagreements: string[] };

/** These loops are long and synchronous; yield so Vitest's worker can answer its heartbeat on slow CI machines. */
const breathe = (i: number) => (i % 20 === 0 ? new Promise((resolve) => setImmediate(resolve)) : undefined);

async function run(seed: number, cases: number, { staleRate = 0, holdRate = 0 } = {}): Promise<Outcome> {
  const r = rand(seed);
  const live = page(40, seed);
  const gate = new UpdateGate(live);
  const history: Y.Doc[] = [copyDoc(live)];
  const held: Uint8Array[] = [];
  const out: Outcome = { cases: 0, accepted: 0, rejected: 0, byOp: new Map(), disagreements: [] };
  for (let i = 0; i < cases; i++) {
    await breathe(i);
    // Usually edit the current page; sometimes a stale copy (a client that hasn't seen recent edits).
    const base = staleRate > 0 && r.chance(staleRate) ? r.pick(history) : live;
    const { name, update } = randomEdit(base, r, 1000 + i);
    // Out-of-order delivery: hold some updates back, then send them later.
    let toSend = update;
    if (holdRate > 0 && r.chance(holdRate)) {
      held.push(update);
      continue;
    }
    if (held.length > 0 && r.chance(0.5)) toSend = held.shift()!;
    const expected = oracle(live, toSend);
    let actual = true;
    let reason = "";
    try {
      gate.check(toSend);
    } catch (error) {
      if (!(error instanceof GateRejection) || error.code !== REJECTED) throw error;
      actual = false;
      reason = error.reason;
    }
    out.cases++;
    if (actual) out.accepted++;
    else out.rejected++;
    const stats = out.byOp.get(name) ?? { ok: 0, no: 0 };
    if (actual) stats.ok++;
    else stats.no++;
    out.byOp.set(name, stats);
    if (actual !== expected) out.disagreements.push(`case ${i} (${name}): gate ${actual ? "accepted" : `rejected: ${reason}`}, reference ${expected ? "accepts" : "rejects"}`);
    // Invariants after every step.
    fullCheck(live);
    if (!gate.inSync()) out.disagreements.push(`case ${i} (${name}): shadow out of sync with the live document`);
    if (i % 50 === 0) history.push(copyDoc(live));
  }
  gate.destroy();
  return out;
}

describe("gate property test", () => {
  describe("positive", () => {
    it("agrees with the whole-document check on 2,000 random edits", async () => {
      const out = await run(1, 2_000);
      expect(out.disagreements).toEqual([]);
      expect(out.cases).toBe(2_000);
      // The generator must exercise both outcomes heavily, or agreement means little.
      expect(out.accepted).toBeGreaterThan(500);
      expect(out.rejected).toBeGreaterThan(300);
      // 300 s: on a busy shared CI runner the 2,000 edits have taken more than 120 s (approved 2026-12-14).
    }, 300_000);
  });

  describe("negative", () => {
    it("rejects every raw Yjs attack the generator produces, and exercises each one", async () => {
      const out = await run(2, 2_000);
      expect(out.disagreements).toEqual([]);
      const attacks = ["foreign root", "map entry on body", "format item in element", "plain value in element", "subdocument", "Y type as attribute", "object attribute", "embed in text", "attribute on text"];
      for (const name of attacks) {
        const alone = out.byOp.get(name);
        expect(alone, `generator never produced "${name}" on its own`).toBeDefined();
        expect(alone!.ok, `"${name}" was accepted`).toBe(0);
      }
      expect(OP_NAMES).toEqual(expect.arrayContaining(attacks));
      // As for the 2,000 edits above, which take as long: CI has needed 57 to 122 s.
    }, 300_000);
  });

  describe("edge cases", () => {
    it("agrees when edits come from stale clients that missed recent changes", async () => {
      const out = await run(3, 1_000, { staleRate: 0.3 });
      expect(out.disagreements).toEqual([]);
      expect(out.accepted).toBeGreaterThan(200);
    }, 120_000);

    it("agrees when updates arrive out of order, refusing them until their history arrives", async () => {
      const r = rand(4);
      const live = page(30, 4);
      const gate = new UpdateGate(live);
      let parked = 0;
      for (let i = 0; i < 300; i++) {
        await breathe(i);
        // A client in sync with the server makes two consecutive updates; they're delivered second-first.
        const client = copyDoc(live);
        client.clientID = 5000 + i;
        const first = randomEdit(client, r, client.clientID);
        Y.applyUpdate(client, first.update);
        const second = randomEdit(client, r, client.clientID);
        client.destroy();
        const label = `round ${i}: ${first.name} / ${second.name}`;
        const attempt = (u: Uint8Array) => {
          try {
            gate.check(u);
            return "accepted";
          } catch (error) {
            if (!(error instanceof GateRejection)) throw error;
            return error.code === RESYNC ? "resync" : "rejected";
          }
        };

        const waits = missesHistory(second.update, live);
        const before = Y.encodeStateAsUpdate(live);
        if (waits) {
          parked++;
          expect(attempt(second.update), label).toBe("resync");
          expect(Y.encodeStateAsUpdate(live), label).toEqual(before);
        }
        // The handshake delivers both together: one verdict, equal to the reference check.
        const both = Y.mergeUpdates([first.update, second.update]);
        expect(attempt(both), label).toBe(oracle(live, both) ? "accepted" : "rejected");
        fullCheck(live);
        expect(pendingBytes(live)).toBe(0);
        expect(gate.inSync()).toBe(true);
      }
      expect(parked).toBeGreaterThan(0);
      gate.destroy();
    }, 120_000);
  });
});
