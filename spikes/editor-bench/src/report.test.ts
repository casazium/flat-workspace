import { describe, expect, it } from "vitest";
import { formatReport, latencyRows, loadRows, modeLabel, TARGETS, type Sample } from "./report.ts";

const phases = { decodeMs: 1, validateMs: 2, buildMs: 3, paintMs: 4 };
const s = (browser: string, mode: string, firstPaintMs: number, interactiveMs: number, heapBytes: number | null = null, cv = false): Sample => ({
  browser,
  mode,
  cv,
  firstPaintMs,
  interactiveMs,
  phases,
  heapBytes,
});

describe("modeLabel", () => {
  describe("positive", () => {
    it("marks content-visibility runs", () => {
      expect(modeLabel({ mode: "tiptap", cv: true })).toBe("tiptap+cv");
    });
  });

  describe("negative", () => {
    it("leaves plain runs unmarked", () => {
      expect(modeLabel({ mode: "tiptap", cv: false })).toBe("tiptap");
    });
  });
});

describe("loadRows", () => {
  describe("positive", () => {
    it("groups by browser and mode and summarizes each", () => {
      const rows = loadRows([s("chromium", "tiptap", 100, 100), s("chromium", "tiptap", 120, 120), s("webkit", "cached", 30, 200)]);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ browser: "chromium", mode: "tiptap", pass: true });
      expect(rows[0]?.firstPaint.median).toBe(110);
      expect(rows[1]).toMatchObject({ browser: "webkit", mode: "cached", heapMB: null });
    });

    it("keeps content-visibility runs in their own row", () => {
      const rows = loadRows([s("c", "tiptap", 1, 1), s("c", "tiptap", 1, 1, null, true)]);
      expect(rows.map((r) => r.mode)).toEqual(["tiptap", "tiptap+cv"]);
    });

    it("reports the median of each phase", () => {
      const slow = { ...s("c", "m", 1, 1), phases: { decodeMs: 9, validateMs: 9, buildMs: 9, paintMs: 9 } };
      expect(loadRows([s("c", "m", 1, 1), s("c", "m", 1, 1), slow])[0]?.phases).toEqual(phases);
    });

    it("passes exactly at the targets", () => {
      expect(loadRows([s("c", "m", TARGETS.firstPaintMs, TARGETS.interactiveMs)])[0]?.pass).toBe(true);
    });

    it("reports median heap in MB when available", () => {
      expect(loadRows([s("c", "m", 1, 1, 2 * 1024 * 1024), s("c", "m", 1, 1, 4 * 1024 * 1024)])[0]?.heapMB).toBe(3);
    });
  });

  describe("negative", () => {
    it("fails a row whose median first paint or interactive time misses the target", () => {
      expect(loadRows([s("c", "m", TARGETS.firstPaintMs + 1, 100)])[0]?.pass).toBe(false);
      expect(loadRows([s("c", "m", 100, TARGETS.interactiveMs + 1)])[0]?.pass).toBe(false);
    });

    it("judges by the median, so one slow outlier doesn't pass or fail a row on its own", () => {
      expect(loadRows([s("c", "m", 100, 100), s("c", "m", 100, 100), s("c", "m", 900, 900)])[0]?.pass).toBe(true);
    });

    it("rejects an empty sample set", () => {
      expect(() => loadRows([])).toThrow(/no samples/);
    });

    it("rejects invalid timings, including in a phase", () => {
      expect(() => loadRows([s("c", "m", Number.NaN, 1)])).toThrow(RangeError);
      expect(() => loadRows([{ ...s("c", "m", 1, 1), phases: { ...phases, buildMs: -1 } }])).toThrow(RangeError);
    });
  });
});

describe("latencyRows", () => {
  describe("positive", () => {
    it("groups by browser and position", () => {
      const rows = latencyRows([
        { browser: "chromium", position: "top", ms: 8 },
        { browser: "chromium", position: "top", ms: 12 },
        { browser: "chromium", position: "end", ms: 20 },
      ]);
      expect(rows.map((r) => [r.position, r.latency.median])).toEqual([
        ["top", 10],
        ["end", 20],
      ]);
    });
  });

  describe("negative", () => {
    it("rejects an empty sample set", () => {
      expect(() => latencyRows([])).toThrow(/no samples/);
    });
  });
});

describe("formatReport", () => {
  describe("positive", () => {
    it("renders the load, phase and latency tables", () => {
      const text = formatReport(loadRows([s("chromium", "tiptap", 100, 200, 1048576)]), latencyRows([{ browser: "chromium", position: "top", ms: 9 }]));
      expect(text).toContain("| chromium | tiptap | 100 / 100 | 200 / 200 | 1 | yes |");
      expect(text).toContain("| chromium | tiptap | 1 | 2 | 3 | 4 |");
      expect(text).toContain("| chromium | top | 9 / 9 |");
      expect(text).toContain(`Meets ${TARGETS.firstPaintMs} / ${TARGETS.interactiveMs} ms`);
    });
  });

  describe("negative", () => {
    it("shows n/a for missing heap, no for a failing row, and omits the latency table when there is none", () => {
      const text = formatReport(loadRows([s("webkit", "tiptap", 500, 500)]), []);
      expect(text).toContain("| webkit | tiptap | 500 / 500 | 500 / 500 | n/a | no |");
      expect(text).not.toContain("Keystroke");
    });
  });
});
