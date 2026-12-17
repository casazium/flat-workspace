import { writeZip } from "@workspace/import/testing/zip";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { clamd, parseAddress, ScanError } from "./clamd.ts";
import { eicar } from "./fake-clamd.ts";

/**
 * Our client against the real clamd (M7 PR 6c): the `scanner` CI job sets CLAMD_ADDRESS and starts ClamAV's image.
 * Without it these tests are skipped, as tests needing other services are when those aren't there.
 */
const address = process.env["CLAMD_ADDRESS"];
const scanner = address === undefined ? null : clamd(parseAddress(address));
const real = it.skipIf(scanner === null);
const one = (b: Buffer) => Readable.from([b]);

describe("positive", () => {
  real("answers a ping, gives its version, and calls a plain file clean", async () => {
    expect(await scanner!.ping()).toBe(true);
    expect(await scanner!.version()).toMatch(/^ClamAV \d+\.\d+\.\d+\/\d+\//);
    expect(await scanner!.scan(one(Buffer.from("a plain note, nothing more")))).toEqual({ kind: "clean" });
  });

  real("finds the EICAR test file", async () => {
    expect(await scanner!.scan(one(eicar()))).toEqual({ kind: "infected", signature: expect.stringMatching(/EICAR/i) });
  });

  real("finds EICAR inside a gzip and a zip, as clamd unpacks archives", async () => {
    expect(await scanner!.scan(one(gzipSync(eicar())))).toEqual({ kind: "infected", signature: expect.stringMatching(/EICAR/i) });
    expect(await scanner!.scan(one(Buffer.from(writeZip([{ name: "docs/readme.com", data: new Uint8Array(eicar()) }]))))).toEqual({ kind: "infected", signature: expect.stringMatching(/EICAR/i) });
  });
});

describe("negative", () => {
  real("is refused by clamd past its StreamMaxLength, and says so as a ScanError", async () => {
    // The deployments set 30M; 31 MiB is past it.
    await expect(scanner!.scan(one(Buffer.alloc(31 * 1024 * 1024, 1)))).rejects.toBeInstanceOf(ScanError);
  }, 60_000);
});

describe("edge cases", () => {
  real("takes an empty file, and one of exactly 25 MB, as clean", async () => {
    expect(await scanner!.scan(one(Buffer.alloc(0)))).toEqual({ kind: "clean" });
    expect(await scanner!.scan(one(Buffer.alloc(25 * 1024 * 1024, 2)))).toEqual({ kind: "clean" });
  }, 60_000);

  real("finds EICAR sent in chunks of 7 bytes, and calls EICAR inside other bytes clean, as its signature is the whole file's", async () => {
    const small = clamd({ ...parseAddress(address!), chunkBytes: 7 });
    expect((await small.scan(one(eicar()))).kind).toBe("infected");
    expect(await scanner!.scan(one(Buffer.concat([Buffer.from("note: "), eicar()])))).toEqual({ kind: "clean" });
  });
});
