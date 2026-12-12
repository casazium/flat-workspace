import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { affectedPages, applyChange, authorize, type Change } from "./changes.ts";
import { member, page, priv } from "./fixture.ts";
import { applyGuestUpdate, guestRowsFor, guestUpdate } from "./guest.ts";
import { oracleGuestRows } from "./oracle.ts";
import { ancestry, pageAccess } from "./pages.ts";
import { may, visibleMembers } from "./roles.ts";
import { guestRowId, type GuestRow } from "./types.ts";
import { makeWorld, roleOf, viewOf, type AccessView, type World } from "./view.ts";

/**
 * The plan's sequential property test (docs/design/m2-sync.md, "Concurrency"): random sequences of
 * creates, renames, moves, Private moves, trashes, deletes, shares, role changes and links, from random
 * people. Each change is authorized; accepted ones are applied and the guest table is updated
 * incrementally, from the affected pages alone. After every step the table must equal the oracle's
 * from-scratch computation, and the world must still hold the rules' invariants.
 */
const USERS = ["o", "a", "m", "n", "g", "h"] as const;
const PAGE_IDS = ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"] as const;
// A small tree to start from, so moves, shares and trashes have something to act on: p0 ─ p1 ─ p2 and p3
// in w1, m's Private p4, and p5 in w2. p6 to p9 are free for creates. Creators are mixed (m made p0, p1
// and p3, n made p2), so moves into Private are both refused and accepted.
const START: World = makeWorld({
  pages: [
    page("p0", null, { createdBy: "m" }),
    page("p1", "p0", { createdBy: "m" }),
    page("p2", "p1", { createdBy: "n" }),
    page("p3", null, { createdBy: "m" }),
    priv("p4", null, "m"),
    page("p5", null, { workspaceId: "w2", createdBy: "o" }),
  ],
  members: [member("o", "owner"), member("a", "admin"), member("m", "member"), member("n", "member"), member("g", "guest"), member("h", "guest"), member("o", "owner", "w2"), member("g", "member", "w2"), member("h", "guest", "w2")],
});

const user = fc.constantFrom(...USERS);
// Mostly people who can do things, so most changes are accepted and trees grow.
const actor = fc.oneof({ arbitrary: fc.constantFrom("o", "a", "m"), weight: 3 }, { arbitrary: user, weight: 2 });
const pageId = fc.constantFrom(...PAGE_IDS);
const workspace = fc.oneof({ arbitrary: fc.constant("w1"), weight: 4 }, { arbitrary: fc.constant("w2"), weight: 1 });
const parent = fc.oneof({ arbitrary: fc.constant(null), weight: 2 }, { arbitrary: pageId, weight: 3 });
const scope = fc.oneof({ arbitrary: fc.constant("workspace" as const), weight: 3 }, { arbitrary: fc.constant("private" as const), weight: 1 });
const level = fc.constantFrom("view" as const, "comment" as const, "edit" as const);
const linkId = fc.constantFrom("L0", "L1", "L2");

const change: fc.Arbitrary<Change> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant("createPage" as const), page: fc.record({ id: pageId, workspaceId: workspace, parentId: parent, scope, title: fc.constant("t"), sortKey: fc.constant("k") }) }), weight: 6 },
  { arbitrary: fc.record({ kind: fc.constant("updatePage" as const), id: pageId, title: fc.constantFrom("x", "y"), icon: fc.constantFrom(null, "★") }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("trashPage" as const), id: pageId }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constantFrom("restorePage" as const, "deletePage" as const), id: pageId }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("movePage" as const), id: pageId, parentId: parent }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("movePage" as const), id: pageId, parentId: parent, scope }), weight: 1 },
  // A move to the top of the mover's Private section, the one move into Private that needs no Private parent.
  { arbitrary: fc.record({ kind: fc.constant("movePage" as const), id: pageId, parentId: fc.constant(null), scope: fc.constant("private" as const) }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("setShare" as const), pageId, userId: user, level: fc.oneof(level, fc.constant(null)) }), weight: 4 },
  {
    arbitrary: fc.record({
      kind: fc.constant("setRole" as const),
      workspaceId: workspace,
      userId: user,
      role: fc.constantFrom("owner" as const, "admin" as const, "member" as const, "guest" as const, null),
      // ["theirs"] stands for all of the target's live links, filled in by run(): random ids rarely name them.
      keepLinks: fc.oneof({ arbitrary: fc.constant([]), weight: 2 }, { arbitrary: fc.constant(["theirs"]), weight: 2 }, { arbitrary: fc.subarray(["L0", "L1", "L2"]), weight: 1 }),
    }),
    weight: 3,
  },
  { arbitrary: fc.record({ kind: fc.constant("createLink" as const), id: linkId, pageId }), weight: 2 },
  // A member removed or made a guest, their links kept or not: cases the random role changes rarely reach.
  {
    arbitrary: fc.record({ kind: fc.constant("setRole" as const), workspaceId: fc.constant("w1"), userId: fc.constantFrom("m", "n"), role: fc.constantFrom(null, "guest" as const), keepLinks: fc.constantFrom(["theirs"], []) }),
    weight: 1,
  },
  { arbitrary: fc.record({ kind: fc.constant("revokeLink" as const), id: linkId }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("setLinks" as const), workspaceId: workspace, enabled: fc.boolean() }), weight: 1 },
);
// size "max": without it fast-check keeps arrays to about ten items, too few for trees to grow.
const steps = fc.array(fc.record({ actor, change }), { minLength: 10, maxLength: 80, size: "max" });

// The main property takes under a second here but 11 s on a shared CI runner under coverage, past
// Vitest's 5 s default. The runs, not the clock, decide what is checked, so the limit only stops a hang.
const PROPERTY_TIMEOUT_MS = 120_000;

/** Tally the outcomes the new rules hinge on, so a generator that never reaches them can't pass silently. */
function count(stats: Stats, before: World, after: World, c: Change): void {
  const bump = (key: string) => stats.set(key, (stats.get(key) ?? 0) + 1);
  if (c.kind === "movePage" && c.scope === "private" && before.pages.get(c.id)!.scope === "workspace") bump("moved into Private");
  if (c.kind !== "setRole") return;
  if ([...after.links.values()].some((l) => !l.revoked && before.links.get(l.id)!.createdBy !== l.createdBy)) bump("link kept by an admin");
  if ([...after.links.values()].some((l) => l.revoked && !before.links.get(l.id)!.revoked)) bump("links revoked by a role change");
}

type Affected = (view: AccessView, change: Change) => string[];
type Stats = Map<string, number>;

/** Everything that must hold of a world and its guest table; empty when all is well. */
function problems(world: World, table: ReadonlyMap<string, GuestRow>): string[] {
  const out: string[] = [];
  const view = viewOf(world);
  const stored = [...table.values()].sort((x, y) => (guestRowId(x) < guestRowId(y) ? -1 : 1));
  if (JSON.stringify(stored) !== JSON.stringify(oracleGuestRows(world))) out.push("guest table differs from the oracle");
  for (const p of world.pages.values()) {
    const chain = ancestry(view, p.id);
    if (chain.at(-1)!.parentId !== null) out.push(`${p.id} is in a cycle or under a missing page`);
    const up = p.parentId === null ? undefined : world.pages.get(p.parentId);
    if (up && (up.workspaceId !== p.workspaceId || up.scope !== p.scope || up.ownerId !== p.ownerId)) out.push(`${p.id} isn't in its parent's section`);
    if (p.scope === "private" && world.shares.some((s) => s.pageId === p.id)) out.push(`private ${p.id} is shared`);
    if (p.scope === "private" && [...world.links.values()].some((l) => l.pageId === p.id && !l.revoked)) out.push(`private ${p.id} has a live link`);
    if (p.trashedAt === null && up?.trashedAt) out.push(`${p.id} is out of the trash under a trashed parent`);
    for (const u of USERS) {
      const role = roleOf(view, p.workspaceId, u);
      const row = table.get(`${u}:${p.id}`);
      const want = role === undefined ? "none" : p.scope === "private" ? (p.ownerId === u ? "edit" : "none") : role === "guest" ? (row?.level ?? "none") : "edit";
      if (pageAccess(view, u, p.id) !== want) out.push(`${u} on ${p.id}: ${pageAccess(view, u, p.id)}, not ${want}`);
    }
  }
  for (const l of world.links.values()) {
    if (!l.revoked && !may(roleOf(view, l.workspaceId, l.createdBy), "createLink")) out.push(`live link ${l.id} belongs to ${l.createdBy}, who can't make links`);
  }
  for (const p of world.pages.values()) {
    if (p.scope === "private" && p.createdBy !== p.ownerId) out.push(`private ${p.id} is ${p.ownerId}'s but ${p.createdBy} made it`);
  }
  for (const w of ["w1", "w2"]) {
    if (!view.members(w).some((m) => m.role === "owner" && !m.removed)) out.push(`${w} lost its last owner`);
    for (const viewer of USERS) {
      if (roleOf(view, w, viewer) !== "guest") continue;
      if (visibleMembers(view.members(w), viewer).some((m) => m.role === "guest" && m.userId !== viewer)) out.push(`${viewer} sees another guest in ${w}`);
    }
  }
  return out;
}

/** Fill in a role change's ["theirs"] with the target's live links in that workspace. */
function theirs(world: World, c: Change): Change {
  if (c.kind !== "setRole" || c.keepLinks?.[0] !== "theirs") return c;
  const ids = [...world.links.values()].filter((l) => !l.revoked && l.workspaceId === c.workspaceId && l.createdBy === c.userId).map((l) => l.id);
  return { ...c, keepLinks: ids };
}

/** The rules under test; a negative test swaps one for a broken version the property must catch. */
type Rules = { affected?: Affected; authorize?: typeof authorize; apply?: typeof applyChange };

/** Run one sequence; returns the first step's problems, or [] if every step kept the rules. */
function run(sequence: readonly { actor: string; change: Change }[], rules: Rules = {}, stats?: Stats): string[] {
  const { affected = affectedPages, authorize: allow = authorize, apply = applyChange } = rules;
  let world = START;
  const table = new Map<string, GuestRow>();
  for (const [i, { actor: who, change: generated }] of sequence.entries()) {
    const before = viewOf(world);
    const c = theirs(world, generated);
    if (!allow(before, who, c).ok) continue;
    stats?.set(c.kind, (stats.get(c.kind) ?? 0) + 1);
    const ids = affected(before, c);
    const next = apply(world, who, c, `t${i}`);
    if (stats) count(stats, world, next, c);
    const pages = new Set(ids);
    const planned = guestUpdate(
      [...table.values()].filter((r) => pages.has(r.pageId)),
      guestRowsFor(viewOf(next), ids),
    );
    if (!planned.ok) return [`step ${i}: ${planned.reason}`];
    applyGuestUpdate(table, planned);
    world = next;
    if (table.size > 0) stats?.set("guest rows", (stats.get("guest rows") ?? 0) + 1);
    const found = problems(world, table);
    if (found.length > 0) return [`step ${i} (${who} ${JSON.stringify(c)}):`, ...found];
  }
  return [];
}

describe("positive", () => {
  it("keeps the incrementally updated guest table equal to the oracle, and every invariant, over random sequences", () => {
    fc.assert(
      fc.property(steps, (sequence) => {
        expect(run(sequence)).toEqual([]);
      }),
      { numRuns: 1000 },
    );
  }, PROPERTY_TIMEOUT_MS);

  it("generates sequences that exercise every kind of change and fill the guest table", () => {
    const stats: Stats = new Map();
    fc.assert(
      fc.property(steps, (sequence) => {
        run(sequence, {}, stats);
      }),
      { numRuns: 500, seed: 20261206 },
    );
    for (const kind of ["createPage", "updatePage", "trashPage", "restorePage", "deletePage", "movePage", "setShare", "setRole", "createLink", "revokeLink", "setLinks", "guest rows", "moved into Private", "link kept by an admin", "links revoked by a role change"]) {
      expect(stats.get(kind) ?? 0, kind).toBeGreaterThan(5);
    }
  }, PROPERTY_TIMEOUT_MS);
});

describe("negative", () => {
  // The property test must be able to fail: each of these breaks the incremental update in one way the
  // server's SQL could, and the property must find a sequence that shows it.
  const broken: Record<string, Rules> = {
    "a share refreshing only the shared page, not its subpages": { affected: (v, c) => (c.kind === "setShare" ? [c.pageId] : affectedPages(v, c)) },
    "a role change refreshing nothing": { affected: (v, c) => (c.kind === "setRole" ? [] : affectedPages(v, c)) },
    "a move refreshing only the moved page": { affected: (v, c) => (c.kind === "movePage" ? [c.id] : affectedPages(v, c)) },
    "a trash refreshing only the trashed page": { affected: (v, c) => (c.kind === "trashPage" ? [c.id] : affectedPages(v, c)) },
    "a removal that leaves the member's links live": { apply: (w, a, c, now) => (c.kind === "setRole" ? { ...applyChange(w, a, c, now), links: w.links } : applyChange(w, a, c, now)) },
    // As if every page were the mover's: the creator check is skipped, nothing else is.
    "a Private move that skips the creator check": {
      authorize: (v, a, c) => authorize({ ...v, page: (id) => { const p = v.page(id); return p && { ...p, createdBy: a }; } }, a, c),
    },
  };
  for (const [what, rules] of Object.entries(broken)) {
    it(`catches ${what}`, () => {
      const result = fc.check(fc.property(steps, (sequence) => run(sequence, rules).length === 0), { numRuns: 2000, seed: 7 });
      expect(result.failed).toBe(true);
    }, PROPERTY_TIMEOUT_MS);
  }
});

describe("edge cases", () => {
  it("holds for single changes from the starting world, many of them refused", () => {
    fc.assert(
      fc.property(fc.record({ actor: user, change }), (step) => {
        expect(run([step])).toEqual([]);
      }),
      { numRuns: 300 },
    );
  }, PROPERTY_TIMEOUT_MS);

  it("holds for long sequences in a small id space, where ids are reused after deletes", () => {
    fc.assert(
      fc.property(fc.array(fc.record({ actor, change }), { minLength: 150, maxLength: 200, size: "max" }), (sequence) => {
        expect(run(sequence)).toEqual([]);
      }),
      { numRuns: 40 },
    );
  }, PROPERTY_TIMEOUT_MS);

  it("reports the step where the table and the oracle part, with the change that did it", () => {
    const sequence = [
      { actor: "o", change: { kind: "createPage", page: { id: "p6", workspaceId: "w1", parentId: null, scope: "workspace", title: "t", sortKey: "k" } } },
      { actor: "o", change: { kind: "createPage", page: { id: "p7", workspaceId: "w1", parentId: "p6", scope: "workspace", title: "t", sortKey: "k" } } },
      { actor: "o", change: { kind: "setShare", pageId: "p6", userId: "g", level: "view" } },
    ] satisfies { actor: string; change: Change }[];
    expect(run(sequence)).toEqual([]);
    const found = run(sequence, { affected: (v, c) => (c.kind === "setShare" ? [c.pageId] : affectedPages(v, c)) });
    expect(found[0]).toMatch(/^step 2 \(o \{"kind":"setShare"/);
    expect(found).toContain("guest table differs from the oracle");
  });
});
