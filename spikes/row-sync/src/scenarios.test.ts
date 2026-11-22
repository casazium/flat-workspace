import { describe, expect, it } from "vitest";
import { FakeClient, FakeServer, type Faults } from "./fake.ts";
import { initialSync, liveUpdate, offlineConflict, offlineEdit, permissionScope, queryLatency, revocation, settle } from "./scenarios.ts";
import { generateRows, WORLD } from "./seed.ts";

/** The scenarios run against the in-memory reference engine; `faults` prove each scenario catches its bug. */
const world = () =>
  new FakeServer(
    [
      ...generateRows({ workspaceId: "ws-a", databaseId: "db-a", count: 500, assignees: WORLD.assigneesA }),
      ...generateRows({ workspaceId: "ws-b", databaseId: "db-b", count: 50, assignees: WORLD.assigneesB, seed: 2 }),
    ],
    WORLD.members,
  );
const client = (server: FakeServer, user: string, faults: Faults = {}) => new FakeClient(server, user, faults);
const T = 300; // short timeouts: the fake is synchronous

describe("settle", () => {
  describe("positive", () => {
    it("returns once the engine matches Postgres, and closes its probe", async () => {
      const server = world();
      let probe: FakeClient | undefined;
      const ms = await settle(async (u) => (probe = client(server, u)), server, "alice", T);
      expect(ms).toBeGreaterThanOrEqual(0);
      await expect(probe!.allRows()).rejects.toThrow(/closed/);
    });
  });

  describe("negative", () => {
    it("times out, naming the engine and user, when the engine never catches up", async () => {
      const server = world();
      await expect(settle(async (u) => client(server, u, { leak: true }), server, "alice", 60)).rejects.toThrow(/fake to catch up with Postgres for alice/);
    });
  });

  describe("edge cases", () => {
    it("settles at once for a user with nothing to read", async () => {
      const server = world();
      expect(await settle(async (u) => client(server, u), server, "mallory", T)).toBeGreaterThanOrEqual(0);
    });
  });
});

describe("initialSync", () => {
  describe("positive", () => {
    it("passes when the client holds exactly what Postgres says the user may read", async () => {
      const server = world();
      expect(await initialSync(async (u) => client(server, u), server, "alice", T)).toMatchObject({ rows: 500 });
      expect(await initialSync(async (u) => client(server, u), server, "carol", T)).toMatchObject({ rows: 50 });
    });
  });

  describe("negative", () => {
    it("fails when the client receives rows it shouldn't", async () => {
      const server = world();
      await expect(initialSync(async (u) => client(server, u, { leak: true }), server, "alice", T)).rejects.toThrow(/550 rows after initial sync, Postgres says 500/);
    });

    it("closes the client even when the check fails", async () => {
      const server = world();
      const c = client(server, "alice", { leak: true });
      await expect(initialSync(async () => c, server, "alice", T)).rejects.toThrow();
      await expect(c.allRows()).rejects.toThrow(/closed/);
    });
  });

  describe("edge cases", () => {
    it("passes with zero rows for a user who belongs nowhere", async () => {
      const server = world();
      expect(await initialSync(async (u) => client(server, u), server, "mallory", T)).toMatchObject({ rows: 0 });
    });
  });
});

describe("queryLatency", () => {
  describe("positive", () => {
    it("summarizes timings and checks every result against the reference", async () => {
      const server = world();
      const result = await queryLatency(client(server, "alice"), server, 5);
      expect(result.runs).toBe(5);
      expect(result.resultRows).toBeGreaterThan(50);
    });
  });

  describe("negative", () => {
    it("fails on a wrongly sorted result", async () => {
      const server = world();
      await expect(queryLatency(client(server, "alice", { wrongSort: true }), server, 3)).rejects.toThrow(/differs from the reference/);
    });

    it("fails on a result that includes another workspace", async () => {
      const server = world();
      await expect(queryLatency(client(server, "alice", { leak: true }), server, 1)).rejects.toThrow(/differs from the reference/);
    });

    it.each([[0], [-1], [1.5]])("rejects runs = %s", async (runs) => {
      const server = world();
      await expect(queryLatency(client(server, "alice"), server, runs)).rejects.toThrow(RangeError);
    });
  });

  describe("edge cases", () => {
    it("works with a single run and with an empty result", async () => {
      const server = world();
      expect((await queryLatency(client(server, "alice"), server, 1)).runs).toBe(1);
      expect((await queryLatency(client(server, "mallory"), server, 2)).resultRows).toBe(0);
    });
  });
});

describe("permissionScope", () => {
  describe("positive", () => {
    it("passes for members of each workspace", async () => {
      const server = world();
      expect(await permissionScope(client(server, "bob"), server)).toEqual({ rows: 500 });
      expect(await permissionScope(client(server, "carol"), server)).toEqual({ rows: 50 });
    });
  });

  describe("negative", () => {
    it("names the leak", async () => {
      const server = world();
      await expect(permissionScope(client(server, "alice", { leak: true }), server)).rejects.toThrow(/received 50 rows from workspaces they can't read \(e.g. db-b-r/);
    });
  });

  describe("edge cases", () => {
    it("treats a non-member who receives anything as a leak", async () => {
      const server = world();
      await expect(permissionScope(client(server, "mallory", { leak: true }), server)).rejects.toThrow(/550 rows/);
      expect(await permissionScope(client(server, "mallory"), server)).toEqual({ rows: 0 });
    });
  });
});

describe("revocation", () => {
  describe("positive", () => {
    it("passes when the workspace's rows leave the client, and restores the membership", async () => {
      const server = world();
      const bob = client(server, "bob");
      await bob.waitForInitialSync();
      expect(await revocation(bob, server, "ws-a", T)).toMatchObject({ removedRows: 500 });
      expect(server.workspacesOf("bob").has("ws-a")).toBe(true);
    });
  });

  describe("negative", () => {
    it("fails, and still restores the membership, when the client keeps revoked rows", async () => {
      const server = world();
      const bob = client(server, "bob", { ignoreRevocation: true });
      await bob.waitForInitialSync();
      await expect(revocation(bob, server, "ws-a", T)).rejects.toThrow(/timed out/);
      expect(server.workspacesOf("bob").has("ws-a")).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("refuses to measure when there's nothing to revoke", async () => {
      const server = world();
      await expect(revocation(client(server, "carol"), server, "ws-a", T)).rejects.toThrow(/no ws-a rows to revoke/);
    });
  });
});

describe("liveUpdate", () => {
  describe("positive", () => {
    it("passes when a server-side edit reaches the client", async () => {
      const server = world();
      const alice = client(server, "alice");
      await alice.waitForInitialSync();
      expect((await liveUpdate(alice, server, "db-a-r7", T)).ms).toBeGreaterThanOrEqual(0);
    });
  });

  describe("negative", () => {
    it("fails when the client never sees server edits", async () => {
      const server = world();
      const alice = client(server, "alice", { noLiveUpdates: true });
      await alice.waitForInitialSync();
      await expect(liveUpdate(alice, server, "db-a-r7", T)).rejects.toThrow(/timed out/);
    });
  });

  describe("edge cases", () => {
    it("times out for a row the user can't see, rather than passing", async () => {
      const server = world();
      const alice = client(server, "alice");
      await alice.waitForInitialSync();
      await expect(liveUpdate(alice, server, "db-b-r1", T)).rejects.toThrow(/timed out/);
    });
  });
});

describe("offlineEdit", () => {
  describe("positive", () => {
    it("passes when the edit is queued offline and reaches Postgres after reconnecting", async () => {
      const server = world();
      const alice = client(server, "alice");
      await alice.waitForInitialSync();
      await offlineEdit(alice, server, "db-a-r3", T);
      expect(await alice.pendingWrites()).toBe(0);
    });
  });

  describe("negative", () => {
    it("fails when writes go to the server while offline", async () => {
      const server = world();
      const alice = client(server, "alice", { writeWhileOffline: true });
      await alice.waitForInitialSync();
      await expect(offlineEdit(alice, server, "db-a-r3", T)).rejects.toThrow(/isn't queued/);
    });

    it("fails when queued writes are never sent", async () => {
      const server = world();
      const alice = client(server, "alice", { dropQueue: true });
      await alice.waitForInitialSync();
      await expect(offlineEdit(alice, server, "db-a-r3", T)).rejects.toThrow(/timed out/);
    });
  });

  describe("edge cases", () => {
    it("fails clearly for a row that isn't on the client", async () => {
      const server = world();
      const alice = client(server, "alice");
      await alice.waitForInitialSync();
      await expect(offlineEdit(alice, server, "db-b-r1", T)).rejects.toThrow(/isn't on this client/);
    });
  });
});

describe("offlineConflict", () => {
  describe("positive", () => {
    it("converges on one value and reports the winner", async () => {
      const server = world();
      const [a, b] = [client(server, "alice"), client(server, "bob")];
      await Promise.all([a.waitForInitialSync(), b.waitForInitialSync()]);
      const result = await offlineConflict(a, b, server, "db-a-r5", T);
      expect(result.winner).toBe("last writer");
      expect((await server.row("db-a-r5"))?.title).toMatch(/^B /);
    });
  });

  describe("negative", () => {
    it("fails when one client's write never arrives", async () => {
      const server = world();
      const [a, b] = [client(server, "alice"), client(server, "bob", { dropQueue: true })];
      await Promise.all([a.waitForInitialSync(), b.waitForInitialSync()]);
      await expect(offlineConflict(a, b, server, "db-a-r5", T)).rejects.toThrow(/timed out/);
    });
  });

  describe("edge cases", () => {
    it("handles both clients being the same user on two devices", async () => {
      const server = world();
      const [a, b] = [client(server, "alice"), client(server, "alice")];
      await Promise.all([a.waitForInitialSync(), b.waitForInitialSync()]);
      expect((await offlineConflict(a, b, server, "db-a-r6", T)).winner).toBe("last writer");
    });
  });
});
