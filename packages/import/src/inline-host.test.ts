import { describe, expect, it } from "vitest";
import { inlineHost } from "./inline-host.ts";
import { importWith } from "./importer.ts";
import { importFiles } from "./node.ts";

const enc = (text: string) => new TextEncoder().encode(text);
const input = [
  { path: "a.md", bytes: enc("# A\n\n[B](b.md)\n") },
  { path: "b.md", bytes: enc("Text <iframe></iframe>\n") },
  { path: "t.csv", bytes: enc("Name,When\nx,2026-01-02\n") },
];

describe("positive", () => {
  it("gives the bundle the worker pool gives", async () => {
    expect(await importWith(inlineHost, input)).toEqual(await importFiles(input, { workers: 1 }));
  });
});

describe("negative", () => {
  it("refuses work once closed, and reports a file it can't parse as the workers do", async () => {
    const pool = inlineHost.pool({});
    await pool.close();
    await expect(pool.run({ path: "a.md", format: "markdown", bytes: enc("x") })).rejects.toThrow("pool is closed");
    const bad = [{ path: "bad.csv", bytes: new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0xd8]) }];
    expect((await importWith(inlineHost, bad)).report).toEqual((await importFiles(bad, { workers: 1 })).report);
  });
});

describe("edge cases", () => {
  it("handles nothing, and makes a fresh pool each time", async () => {
    expect((await importWith(inlineHost, [])).pages).toEqual([]);
    const a = inlineHost.pool({});
    await a.close();
    const b = inlineHost.pool({});
    expect((await b.run({ path: "a.md", format: "markdown", bytes: enc("x") })).ok).toBe(true);
  });
});
