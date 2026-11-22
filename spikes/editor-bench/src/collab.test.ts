// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import { BODY, yDocToDoc } from "@workspace/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { colorFor, DEFAULT_WS, mountCollab, parseCollab, type ProviderLike } from "./collab.ts";
import { startServer, type SpikeServer } from "./server.ts";

let server: SpikeServer | undefined;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) c();
  await server?.stop();
  server = undefined;
  document.body.innerHTML = "";
});
const host = () => {
  const el = document.createElement("div");
  document.body.append(el);
  return el;
};
async function until(condition: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const q = (s: string) => new URLSearchParams(s);
const track = (r: { editor: Editor; provider: ProviderLike }) => {
  cleanups.push(() => {
    r.editor.destroy();
    r.provider.destroy();
  });
  return r;
};

describe("parseCollab", () => {
  describe("positive", () => {
    it("reads room, user and the default server", () => {
      expect(parseCollab(q("room=team-notes&user=Ada"))).toEqual({ room: "team-notes", user: "Ada", ws: DEFAULT_WS });
    });

    it("accepts a wss:// server", () => {
      expect(parseCollab(q("room=r&user=Bo&ws=wss://sync.example.com")).ws).toBe("wss://sync.example.com");
    });
  });

  describe("negative", () => {
    it.each([["user=Ada"], ["room=&user=Ada"], ["room=Team&user=Ada"], ["room=a/b&user=Ada"], [`room=${"x".repeat(65)}&user=Ada`]])(
      "rejects the room in %s",
      (s) => {
        expect(() => parseCollab(q(s))).toThrow(/room must be/);
      },
    );

    it.each([["room=r"], ["room=r&user="], ["room=r&user=<img src=x>"], [`room=r&user=${"a".repeat(33)}`]])("rejects the user in %s", (s) => {
      expect(() => parseCollab(q(s))).toThrow(/user must be/);
    });

    it.each([["ws=http://example.com"], ["ws=javascript:alert(1)"], ["ws=not a url"]])("rejects the server in %s", (s) => {
      expect(() => parseCollab(q(`room=r&user=Ada&${s}`))).toThrow(/ws must be/);
    });
  });

  describe("edge cases", () => {
    it("accepts the longest room (64) and user (32), and single-character ones", () => {
      expect(parseCollab(q(`room=${"a".repeat(64)}&user=${"B".repeat(32)}`)).room).toHaveLength(64);
      expect(parseCollab(q("room=a&user=B"))).toMatchObject({ room: "a", user: "B" });
    });

    it("rejects a user of only spaces, but allows spaces inside a name", () => {
      expect(() => parseCollab(q(`room=r&user=${encodeURIComponent("   ")}`))).toThrow(/not only spaces/);
      expect(parseCollab(q(`room=r&user=${encodeURIComponent("Ada Lovelace")}`)).user).toBe("Ada Lovelace");
    });

    it("rejects non-ASCII names (a deliberate limit for the spike), including lookalike letters", () => {
      expect(() => parseCollab(q(`room=r&user=${encodeURIComponent("Zoë")}`))).toThrow(/user must be/);
      expect(() => parseCollab(q(`room=r&user=${encodeURIComponent("Аda")}`))).toThrow(/user must be/); // Cyrillic А
    });

    it("uses the first value when a parameter is repeated", () => {
      expect(parseCollab(q("room=first&room=second&user=Ada")).room).toBe("first");
    });

    it("accepts a server URL with a port, path and query", () => {
      expect(parseCollab(q(`room=r&user=Ada&ws=${encodeURIComponent("wss://h.example:8443/sync?x=1")}`)).ws).toBe("wss://h.example:8443/sync?x=1");
    });
  });
});

describe("colorFor", () => {
  describe("positive", () => {
    it("is stable per user and a hex color", () => {
      expect(colorFor("Ada")).toBe(colorFor("Ada"));
      expect(colorFor("Ada")).toMatch(/^#[0-9a-f]{6}$/);
    });
  });

  describe("negative", () => {
    it("differs across users", () => {
      expect(new Set(["Ada", "Bo", "Cy", "Di", "Ed"].map(colorFor)).size).toBeGreaterThan(1);
    });
  });

  describe("edge cases", () => {
    it("returns a palette color for an empty name, emoji and a very long name", () => {
      for (const name of ["", "👩‍💻", "x".repeat(100_000)]) expect(colorFor(name)).toMatch(/^#[0-9a-f]{6}$/);
    });

    it("is case-sensitive and stable across many calls", () => {
      const first = colorFor("ada");
      expect(Array.from({ length: 100 }, () => colorFor("ada")).every((c) => c === first)).toBe(true);
      expect(["ada", "Ada"].map(colorFor)).toHaveLength(2);
    });
  });
});

describe("mountCollab", () => {
  describe("positive", () => {
    it("syncs the room, then mounts the shared page", async () => {
      server = await startServer({ seedBlocks: 30 });
      const { editor } = track(await mountCollab(host(), { room: "r1", user: "Ada", ws: server.url }));
      expect(editor.state.doc.childCount).toBe(30);
    });

    it("propagates typing from one editor to another through the server", async () => {
      server = await startServer({ seedBlocks: 5 });
      const a = track(await mountCollab(host(), { room: "r2", user: "Ada", ws: server.url }));
      const b = track(await mountCollab(host(), { room: "r2", user: "Bo", ws: server.url }));
      a.editor.commands.insertContentAt(0, { type: "paragraph", attrs: { id: "new" }, content: [{ type: "text", text: "hi from Ada" }] });
      await until(() => b.editor.getText().includes("hi from Ada"), "text on B");
      expect(yDocToDoc(b.provider.document).eq(yDocToDoc(a.provider.document))).toBe(true);
    });

    it("publishes the user's name and color for other carets", async () => {
      server = await startServer({ seedBlocks: 1 });
      const a = track(await mountCollab(host(), { room: "r3", user: "Ada", ws: server.url }));
      const b = track(await mountCollab(host(), { room: "r3", user: "Bo", ws: server.url }));
      const users = () => [...(b.provider.awareness?.getStates().values() ?? [])].map((s) => s["user"]);
      await until(() => users().some((u) => (u as { name?: string })?.name === "Ada"), "Ada on B");
      expect(users()).toContainEqual({ name: "Ada", color: colorFor("Ada") });
      expect(a.editor.isEditable).toBe(true);
    });

    it("mounts straight away when the provider is already synced", async () => {
      const doc = new Y.Doc();
      const fake = { document: doc, isSynced: true, on: vi.fn(), setAwarenessField: vi.fn(), destroy: vi.fn(), awareness: new Awareness(doc) };
      const r = await mountCollab(host(), { room: "r", user: "Ada", ws: DEFAULT_WS }, () => fake as unknown as ProviderLike);
      cleanups.push(() => r.editor.destroy());
      expect(fake.on).not.toHaveBeenCalled();
      expect(fake.setAwarenessField).toHaveBeenCalledWith("user", { name: "Ada", color: colorFor("Ada") });
    });
  });

  describe("negative", () => {
    it("gives up with a clear error when the server never syncs, and cleans up", async () => {
      const destroy = vi.fn();
      const fake = { document: new Y.Doc(), isSynced: false, on: vi.fn(), setAwarenessField: vi.fn(), destroy, awareness: null };
      await expect(mountCollab(host(), { room: "dead", user: "Ada", ws: DEFAULT_WS }, () => fake as unknown as ProviderLike, 50)).rejects.toThrow(
        /could not sync room "dead" within 50 ms/,
      );
      expect(destroy).toHaveBeenCalledOnce();
      expect(document.querySelector(".ProseMirror")).toBeNull();
    });

    it("refuses to mount a room whose shared body is invalid, and cleans up", async () => {
      server = await startServer({ seedBlocks: 0 });
      const poisoned = new Y.Doc();
      const image = new Y.XmlElement("image"); // no attachmentId
      poisoned.getXmlFragment(BODY).insert(0, [image]);
      const destroy = vi.fn();
      const fake = { document: poisoned, isSynced: true, on: vi.fn(), setAwarenessField: vi.fn(), destroy, awareness: null };
      await expect(mountCollab(host(), { room: "p", user: "Ada", ws: server.url }, () => fake as unknown as ProviderLike)).rejects.toThrow(
        /attachmentId is required/,
      );
      expect(destroy).toHaveBeenCalledOnce();
    });
  });

  describe("edge cases", () => {
    const fakeProvider = (isSynced: boolean) => {
      const handlers: (() => void)[] = [];
      const doc = new Y.Doc();
      return {
        handlers,
        provider: {
          document: doc,
          isSynced,
          on: vi.fn((_e: string, h: () => void) => handlers.push(h)),
          setAwarenessField: vi.fn(),
          destroy: vi.fn(),
          awareness: new Awareness(doc),
        },
      };
    };

    it("mounts once even if the synced event fires twice", async () => {
      const { provider, handlers } = fakeProvider(false);
      const pending = mountCollab(host(), { room: "r", user: "Ada", ws: DEFAULT_WS }, () => provider as unknown as ProviderLike);
      handlers.forEach((h) => h());
      handlers.forEach((h) => h());
      const r = await pending;
      cleanups.push(() => r.editor.destroy());
      expect(document.querySelectorAll(".ProseMirror")).toHaveLength(1);
      expect(provider.setAwarenessField).toHaveBeenCalledOnce();
    });

    it("a zero timeout fails at once unless already synced", async () => {
      const unsynced = fakeProvider(false);
      await expect(mountCollab(host(), { room: "z", user: "Ada", ws: DEFAULT_WS }, () => unsynced.provider as unknown as ProviderLike, 0)).rejects.toThrow(
        /within 0 ms/,
      );
      const synced = fakeProvider(true);
      const r = await mountCollab(host(), { room: "z", user: "Ada", ws: DEFAULT_WS }, () => synced.provider as unknown as ProviderLike, 0);
      cleanups.push(() => r.editor.destroy());
      expect(r.editor.isEditable).toBe(true);
    });

    it("leaves no editor behind after a failed mount, so a retry starts clean", async () => {
      const failing = fakeProvider(false);
      await expect(mountCollab(host(), { room: "f", user: "Ada", ws: DEFAULT_WS }, () => failing.provider as unknown as ProviderLike, 10)).rejects.toThrow();
      expect(document.querySelectorAll(".ProseMirror")).toHaveLength(0);
      const ok = fakeProvider(true);
      const r = await mountCollab(host(), { room: "f", user: "Ada", ws: DEFAULT_WS }, () => ok.provider as unknown as ProviderLike);
      cleanups.push(() => r.editor.destroy());
      expect(document.querySelectorAll(".ProseMirror")).toHaveLength(1);
    });

    it("opens an empty shared room as a new page", async () => {
      server = await startServer({ seedBlocks: 0 });
      const { editor } = track(await mountCollab(host(), { room: "empty", user: "Ada", ws: server.url }));
      expect(editor.state.doc.childCount).toBe(1);
      expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    });
  });
});
