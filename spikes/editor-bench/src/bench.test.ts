// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import { decodeDoc, yDocToDoc } from "@workspace/editor";
import { MAX_BLOCKS } from "@workspace/editor/fixtures";
import { afterEach, describe, expect, it } from "vitest";
import { focusAt, nextPaint, parseParams, prepareFixture, probeLatency, run, VISIBLE_BLOCKS, type Fixture } from "./bench.ts";
import { mountEditor } from "@workspace/editor/tiptap";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});
const root = () => {
  const el = document.createElement("div");
  document.body.append(el);
  return el;
};
/** A clock that advances 5 ms per read, and a frame that resolves immediately. */
const fakeClock = () => {
  let t = 0;
  return () => (t += 5);
};
const instant = () => Promise.resolve();
const fixture100 = (): Fixture => prepareFixture(100);
const track = <T extends { editor: Editor }>(r: T) => (editors.push(r.editor), r);

describe("parseParams", () => {
  describe("positive", () => {
    it("defaults to TipTap on the 5,000-block page", () => {
      expect(parseParams("")).toEqual({ mode: "tiptap", blocks: 5000, cv: false, budget: 200 });
    });

    it("reads mode and blocks", () => {
      expect(parseParams("?mode=cached&blocks=1000")).toEqual({ mode: "cached", blocks: 1000, cv: false, budget: 200 });
      expect(parseParams(`?blocks=${MAX_BLOCKS}`).blocks).toBe(MAX_BLOCKS);
    });

    it("reads the content-visibility switch", () => {
      expect(parseParams("?cv=1").cv).toBe(true);
      expect(parseParams("?cv=0").cv).toBe(false);
    });
  });

  describe("negative", () => {
    it.each([["?mode=lexical"], ["?mode="], ["?mode=TIPTAP"]])("rejects the mode in %s", (search) => {
      expect(() => parseParams(search)).toThrow(/unknown mode/);
    });

    it.each([["?cv=yes"], ["?cv=true"], ["?cv=2"], ["?cv="]])("rejects %s", (search) => {
      expect(() => parseParams(search)).toThrow(/cv must be 0 or 1/);
    });
  });

  describe("edge cases", () => {
    it("accepts the smallest page and the largest", () => {
      expect(parseParams("?blocks=1").blocks).toBe(1);
      expect(parseParams(`?blocks=${MAX_BLOCKS}`).blocks).toBe(MAX_BLOCKS);
    });

    it("reads leading zeros as a decimal number", () => {
      expect(parseParams("?blocks=0005000").blocks).toBe(5000);
    });

    it("rejects a value padded with spaces, and huge numbers that overflow to Infinity", () => {
      expect(() => parseParams("?blocks=%2010")).toThrow(/blocks must be/);
      expect(() => parseParams(`?blocks=${"9".repeat(400)}`)).toThrow(/blocks must be/);
    });

    it("uses the first value of a repeated parameter and ignores unknown ones", () => {
      expect(parseParams("?mode=cached&mode=tiptap&blocks=10&extra=1")).toEqual({ mode: "cached", blocks: 10, cv: false, budget: 200 });
    });

    it("works with or without the leading ?", () => {
      expect(parseParams("mode=cached")).toEqual(parseParams("?mode=cached"));
    });

    it.each([["?blocks=0"], ["?blocks=-5"], ["?blocks=1.5"], ["?blocks=abc"], ["?blocks="], [`?blocks=${MAX_BLOCKS + 1}`], ["?blocks=1e3"]])(
      "rejects %s",
      (search) => {
        expect(() => parseParams(search)).toThrow(/blocks must be/);
      },
    );
  });
});

describe("prepareFixture", () => {
  describe("positive", () => {
    it("encodes the full body and caches HTML for the visible blocks only", () => {
      const f = prepareFixture(200);
      expect(yDocToDoc(decodeDoc(f.bytes)).childCount).toBe(200);
      const html = document.createElement("div");
      html.innerHTML = f.cachedHtml;
      expect(html.children).toHaveLength(VISIBLE_BLOCKS);
      expect(html.querySelector("[data-id]")).not.toBeNull();
    });

    it("caches every block when the page is shorter than a screen", () => {
      const html = document.createElement("div");
      html.innerHTML = prepareFixture(10).cachedHtml;
      expect(html.children).toHaveLength(10);
    });
  });

  describe("negative", () => {
    it("rejects impossible sizes", () => {
      expect(() => prepareFixture(0)).toThrow(RangeError);
    });

    it("never puts script-capable URLs in the cached HTML", () => {
      expect(prepareFixture(500).cachedHtml).not.toMatch(/javascript:|data:text/i);
    });
  });

  describe("edge cases", () => {
    const blocksIn = (html: string) => {
      const el = document.createElement("div");
      el.innerHTML = html;
      return el.children.length;
    };

    it("caches exactly VISIBLE_BLOCKS at the boundary, and one fewer just below it", () => {
      expect(blocksIn(prepareFixture(VISIBLE_BLOCKS).cachedHtml)).toBe(VISIBLE_BLOCKS);
      expect(blocksIn(prepareFixture(VISIBLE_BLOCKS + 1).cachedHtml)).toBe(VISIBLE_BLOCKS);
      expect(blocksIn(prepareFixture(VISIBLE_BLOCKS - 1).cachedHtml)).toBe(VISIBLE_BLOCKS - 1);
    });

    it("handles a one-block page", () => {
      const f = prepareFixture(1);
      expect(blocksIn(f.cachedHtml)).toBe(1);
      expect(yDocToDoc(decodeDoc(f.bytes)).childCount).toBe(1);
    });

    it("is deterministic for a seed, and differs across seeds", () => {
      expect(prepareFixture(80, 3).cachedHtml).toBe(prepareFixture(80, 3).cachedHtml);
      expect(prepareFixture(80, 3).cachedHtml).not.toBe(prepareFixture(80, 4).cachedHtml);
    });
  });
});

describe("run", () => {
  describe("positive", () => {
    it("tiptap mode: first paint equals interactive, and the editor holds the whole body", async () => {
      const r = track(await run(root(), { mode: "tiptap", blocks: 100, cv: false, budget: 200 }, fixture100(), fakeClock(), instant));
      // Clock reads: t0 5, decode 10, validate 15, build 20, paint 25, done 30.
      expect(r.firstPaintMs).toBe(r.interactiveMs);
      expect(r.interactiveMs).toBe(25);
      expect(r.phases).toEqual({ decodeMs: 5, validateMs: 5, buildMs: 5, paintMs: 5 });
      expect(r.editor.state.doc.childCount).toBe(100);
      expect(r.heapBytes).toBeNull(); // no performance.memory outside Chromium
    });

    it("cached mode: paints the cached HTML first, then replaces it with the editor", async () => {
      const el = root();
      const seen: number[] = [];
      const frame = () => {
        seen.push(el.querySelectorAll(".cached").length);
        return Promise.resolve();
      };
      const r = track(await run(el, { mode: "cached", blocks: 100, cv: false, budget: 200 }, fixture100(), fakeClock(), frame));
      expect(seen).toEqual([1, 0]); // cached HTML on screen at first paint, gone by interactive
      // Clock reads: t0 5, first paint 10, decode 15, validate 20, build 25, paint 30, done 35.
      expect(r.firstPaintMs).toBe(5);
      expect(r.interactiveMs).toBe(30);
      expect(r.phases).toEqual({ decodeMs: 5, validateMs: 5, buildMs: 5, paintMs: 5 });
      expect(el.querySelector(".cached")).toBeNull();
      expect(el.querySelectorAll(".ProseMirror")).toHaveLength(1);
    });

    it("reports heap size where the browser exposes it", async () => {
      const perf = performance as Performance & { memory?: unknown };
      perf.memory = { usedJSHeapSize: 1234 };
      try {
        const r = track(await run(root(), { mode: "tiptap", blocks: 100, cv: false, budget: 200 }, fixture100(), fakeClock(), instant));
        expect(r.heapBytes).toBe(1234);
      } finally {
        delete perf.memory;
      }
    });

    it("uses the real clock and frame by default", async () => {
      const r = track(await run(root(), { mode: "tiptap", blocks: 100, cv: false, budget: 200 }, fixture100()));
      expect(r.interactiveMs).toBeGreaterThan(0);
    });

    it("turns content-visibility on and off with the cv switch", async () => {
      const el = root();
      track(await run(el, { mode: "tiptap", blocks: 100, cv: true, budget: 200 }, fixture100(), fakeClock(), instant));
      expect(el.classList.contains("cv")).toBe(true);
      const off = root();
      off.classList.add("cv");
      track(await run(off, { mode: "tiptap", blocks: 100, cv: false, budget: 200 }, fixture100(), fakeClock(), instant));
      expect(off.classList.contains("cv")).toBe(false);
    });
  });

  describe("negative", () => {
    it("fails, leaving no editor, when the stored body is invalid", async () => {
      const bad = jsonToYDoc({ type: "doc", content: [{ type: "paragraph" }] });
      const image = new (await import("yjs")).XmlElement("image");
      bad.getXmlFragment("body").insert(0, [image]);
      const el = root();
      await expect(run(el, { mode: "tiptap", blocks: 1, cv: false, budget: 200 }, { bytes: encodeDoc(bad), cachedHtml: "" }, fakeClock(), instant)).rejects.toThrow(
        /attachmentId/,
      );
      expect(el.querySelector(".ProseMirror:not(.cached)")?.childElementCount ?? 0).toBe(0);
    });

    it("fails on bytes that aren't a Yjs update", async () => {
      await expect(
        run(root(), { mode: "cached", blocks: 1, cv: false, budget: 200 }, { bytes: new Uint8Array([9, 9, 9]), cachedHtml: "<p>x</p>" }, fakeClock(), instant),
      ).rejects.toThrow(/invalid Yjs update/);
    });
  });

  describe("edge cases", () => {
    it("cached mode with empty cached HTML still paints and hands over", async () => {
      const f = fixture100();
      const r = track(await run(root(), { mode: "cached", blocks: 100, cv: false, budget: 200 }, { ...f, cachedHtml: "" }, fakeClock(), instant));
      expect(r.firstPaintMs).toBeLessThan(r.interactiveMs);
      expect(r.editor.state.doc.childCount).toBe(100);
    });

    it("leaves the cached HTML on screen when mounting fails, so the user isn't left with a blank page", async () => {
      const el = root();
      await expect(
        run(el, { mode: "cached", blocks: 1, cv: false, budget: 200 }, { bytes: new Uint8Array([9]), cachedHtml: "<p>still here</p>" }, fakeClock(), instant),
      ).rejects.toThrow();
      expect(el.querySelector(".cached")?.textContent).toBe("still here");
    });

    it("measures zero for every phase with a clock that never advances", async () => {
      const r = track(await run(root(), { mode: "tiptap", blocks: 100, cv: false, budget: 200 }, fixture100(), () => 42, instant));
      expect(r.interactiveMs).toBe(0);
      expect(r.phases).toEqual({ decodeMs: 0, validateMs: 0, buildMs: 0, paintMs: 0 });
    });

    it("runs twice into the same root, leaving two editors (callers must clear the root)", async () => {
      const el = root();
      track(await run(el, { mode: "tiptap", blocks: 100, cv: false, budget: 200 }, fixture100(), fakeClock(), instant));
      track(await run(el, { mode: "tiptap", blocks: 100, cv: false, budget: 200 }, fixture100(), fakeClock(), instant));
      expect(el.querySelectorAll(".ProseMirror")).toHaveLength(2);
    });
  });
});

describe("focusAt", () => {
  const editorWith = (content: unknown[]) => {
    const e = mountEditor({ element: root(), ydoc: jsonToYDoc({ type: "doc", content }) });
    editors.push(e);
    return e;
  };
  const p = (t: string) => ({ type: "paragraph", content: [{ type: "text", text: t }] });

  describe("positive", () => {
    it("puts the cursor at the end of the first, middle and last paragraphs", () => {
      const e = editorWith([p("aa"), p("bb"), p("cc"), p("dd"), p("ee")]);
      for (const [where, text] of [["top", "aa"], ["middle", "cc"], ["end", "ee"]] as const) {
        const pos = focusAt(e, where);
        expect(e.state.selection.from).toBe(pos);
        expect(e.state.doc.resolve(pos).parent.textContent).toBe(text);
        expect(e.state.doc.resolve(pos).parentOffset).toBe(2);
      }
    });

    it("skips non-paragraph blocks, searching forward first and then backward", () => {
      const e = editorWith([p("first"), { type: "divider" }, { type: "divider" }]);
      expect(e.state.doc.resolve(focusAt(e, "middle")).parent.textContent).toBe("first");
      expect(e.state.doc.resolve(focusAt(e, "end")).parent.textContent).toBe("first");
    });
  });

  describe("negative", () => {
    it("rejects an unknown position", () => {
      const e = editorWith([p("a")]);
      expect(() => focusAt(e, "bottom" as never)).toThrow(/unknown position/);
    });

    it("fails when there is no paragraph to type into", () => {
      const e = editorWith([{ type: "divider" }]);
      expect(() => focusAt(e, "top")).toThrow(/no paragraph/);
    });
  });

  describe("edge cases", () => {
    it("puts top, middle and end at the same place on a one-paragraph page", () => {
      const e = editorWith([p("only")]);
      const positions = (["top", "middle", "end"] as const).map((w) => focusAt(e, w));
      expect(new Set(positions).size).toBe(1);
    });

    it("focuses inside an empty paragraph", () => {
      const e = editorWith([{ type: "paragraph" }]);
      const pos = focusAt(e, "top");
      expect(e.state.doc.resolve(pos).parent.type.name).toBe("paragraph");
      expect(e.state.doc.resolve(pos).parentOffset).toBe(0);
    });

    it("lands after emoji and RTL text, not inside a surrogate pair", () => {
      const e = editorWith([p("שלום 👋🏽")]);
      const pos = focusAt(e, "end");
      expect(e.state.doc.resolve(pos).parentOffset).toBe("שלום 👋🏽".length);
    });

    it("ignores paragraphs nested inside other blocks (only top-level ones count)", () => {
      const e = editorWith([{ type: "quote", content: [p("inner")] }, p("outer")]);
      expect(e.state.doc.resolve(focusAt(e, "top")).parent.textContent).toBe("outer");
    });
  });
});

describe("probeLatency", () => {
  const typeChar = (e: Editor) => {
    e.view.dom.dispatchEvent(new Event("beforeinput", { bubbles: true }));
    e.commands.insertContent("x");
  };

  describe("positive", () => {
    it("records the time from beforeinput to the painted frame after the change", async () => {
      const e = mountEditor({ element: root(), ydoc: jsonToYDoc({ type: "doc", content: [{ type: "paragraph" }] }) });
      editors.push(e);
      const probe = probeLatency(e, fakeClock(), instant);
      typeChar(e);
      typeChar(e);
      await Promise.resolve();
      await Promise.resolve();
      // Clock reads: start #1 = 5, start #2 = 10, end #1 = 15, end #2 = 20 → each sample spans 10 ms.
      expect(probe.samples).toEqual([10, 10]);
      probe.stop();
    });

    it("uses the real clock and frame by default", async () => {
      const e = mountEditor({ element: root(), ydoc: jsonToYDoc({ type: "doc", content: [{ type: "paragraph" }] }) });
      editors.push(e);
      const probe = probeLatency(e);
      typeChar(e);
      await nextPaint();
      await nextPaint();
      expect(probe.samples).toHaveLength(1);
      expect(probe.samples[0]).toBeGreaterThanOrEqual(0);
    });
  });

  describe("negative", () => {
    it("ignores changes that didn't come from input, selection-only transactions, and anything after stop", async () => {
      const e = mountEditor({ element: root(), ydoc: jsonToYDoc({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "ab" }] }] }) });
      editors.push(e);
      const probe = probeLatency(e, fakeClock(), instant);
      e.commands.insertContent("no input event");
      e.view.dom.dispatchEvent(new Event("beforeinput", { bubbles: true }));
      e.commands.setTextSelection(1);
      probe.stop();
      typeChar(e);
      await Promise.resolve();
      expect(probe.samples).toEqual([]);
    });
  });

  describe("edge cases", () => {
    const fresh = () => {
      const e = mountEditor({ element: root(), ydoc: jsonToYDoc({ type: "doc", content: [{ type: "paragraph" }] }) });
      editors.push(e);
      return e;
    };

    it("times from the latest beforeinput when two arrive before one change", async () => {
      const e = fresh();
      const probe = probeLatency(e, fakeClock(), instant);
      e.view.dom.dispatchEvent(new Event("beforeinput", { bubbles: true })); // clock 5
      e.view.dom.dispatchEvent(new Event("beforeinput", { bubbles: true })); // clock 10
      e.commands.insertContent("x"); // end read: 15
      await Promise.resolve();
      await Promise.resolve();
      expect(probe.samples).toEqual([5]);
    });

    it("records one sample per input, even when one input causes two changes", async () => {
      const e = fresh();
      const probe = probeLatency(e, fakeClock(), instant);
      e.view.dom.dispatchEvent(new Event("beforeinput", { bubbles: true }));
      e.commands.insertContent("a");
      e.commands.insertContent("b");
      await Promise.resolve();
      await Promise.resolve();
      expect(probe.samples).toHaveLength(1);
    });

    it("can be stopped twice, and two probes on one editor are independent", async () => {
      const e = fresh();
      const one = probeLatency(e, fakeClock(), instant);
      const two = probeLatency(e, fakeClock(), instant);
      one.stop();
      one.stop();
      typeChar(e);
      await Promise.resolve();
      await Promise.resolve();
      expect(one.samples).toEqual([]);
      expect(two.samples).toHaveLength(1);
      two.stop();
    });
  });
});

describe("partial mounting in the bench", () => {
  describe("positive", () => {
    it("reads the partial modes and a budget, and mounts long pages partially", async () => {
      expect(parseParams("?mode=cached-partial&budget=50")).toMatchObject({ mode: "cached-partial", budget: 50 });
      const r = track(await run(root(), { mode: "partial", blocks: 100, cv: false, budget: 10 }, fixture100(), fakeClock(), instant));
      expect(r.dormant).toBeGreaterThan(80);
    });
  });
  describe("negative", () => {
    it.each([["?budget=0"], ["?budget=-1"], ["?budget=x"], ["?budget="]])("rejects %s", (search) => {
      expect(() => parseParams(search)).toThrow(/budget must be/);
    });
  });
  describe("edge cases", () => {
    it("renders every block when the budget covers the page, and none dormant without partial mounting", async () => {
      const all = track(await run(root(), { mode: "partial", blocks: 100, cv: false, budget: 1000 }, fixture100(), fakeClock(), instant));
      expect(all.dormant).toBe(0);
      const full = track(await run(root(), { mode: "tiptap", blocks: 100, cv: false, budget: 10 }, fixture100(), fakeClock(), instant));
      expect(full.dormant).toBe(0);
    });
  });
});
