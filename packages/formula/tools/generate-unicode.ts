import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Generates the pinned Unicode tables for formula language version 1 (decision 0010).
 * Usage: node packages/formula/tools/generate-unicode.ts <directory holding the Unicode 18.0.0 files>
 * The raw files are never committed. This refuses any file whose hash differs from the pinned one.
 */

const VERSION = "18.0.0";
const HASHES: Record<string, string> = {
  "CaseFolding.txt": "a004797658a457bec4dc11683e39f69249ea3b595b752dbea6721c4c9f587b0d",
  "CompositionExclusions.txt": "c759b100e9ae8960ae6b50fc5765950a7581fd9f30d4ef95f68f25a6d97e818e",
  "NormalizationTest.txt": "25a50d816764b04abfb4a646d3eb2b2a803284c3873d9a06757b94fe4513dde3",
  "UnicodeData.txt": "0736451de439ae7baf1425136617da495e09ee5afbe6e394374db7009ea08950",
  "license.txt": "e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96",
};

const directory = process.argv[2];
if (directory === undefined) throw new Error("usage: generate-unicode.ts <directory>");
// Every file is verified before anything is parsed or written.
const verified = new Map<string, string>();
for (const [file, pinned] of Object.entries(HASHES)) {
  const bytes = readFileSync(join(directory, file));
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash !== pinned) throw new Error(`${file}: hash ${hash} is not the pinned one`);
  verified.set(file, bytes.toString("utf8"));
}
const read = (file: string) => verified.get(file)!;
const hex = (text: string) => Number.parseInt(text, 16);
const dataLines = (text: string) => text.split("\n").map((line) => line.split("#")[0]!.trim()).filter((line) => line.length > 0 && !line.startsWith("@"));

const upper = new Map<number, number>();
const lower = new Map<number, number>();
const title = new Map<number, number>();
const ccc = new Map<number, number>();
const decompositions = new Map<number, number[]>();
const letterOrMark = new Set<number>();
const letters = new Set<number>();

let rangeStart = -1;
for (const line of read("UnicodeData.txt").split("\n")) {
  if (line.length === 0) continue;
  const fields = line.split(";");
  const cp = hex(fields[0]!);
  const name = fields[1]!;
  const category = fields[2]!;
  if (name.endsWith(", First>")) {
    rangeStart = cp;
    continue;
  }
  const from = name.endsWith(", Last>") ? rangeStart : cp;
  if (category.startsWith("L") || category.startsWith("M")) for (let c = from; c <= cp; c++) letterOrMark.add(c);
  if (category.startsWith("L")) for (let c = from; c <= cp; c++) letters.add(c);
  if (fields[3] !== "0") ccc.set(cp, Number(fields[3]));
  if (fields[5] !== "" && !fields[5]!.startsWith("<")) decompositions.set(cp, fields[5]!.split(" ").map(hex));
  if (fields[12] !== "") upper.set(cp, hex(fields[12]!));
  if (fields[13] !== "") lower.set(cp, hex(fields[13]!));
  if (fields[14] !== "") title.set(cp, hex(fields[14]!));
}

const fold = new Map<number, number>();
for (const line of dataLines(read("CaseFolding.txt"))) {
  const [code, status, mapping] = line.split(";").map((part) => part.trim()) as [string, string, string];
  if (status === "C" || status === "S") fold.set(hex(code), hex(mapping));
}

/** Full composition exclusions: the listed scripts and post-composition characters, singletons and non-starter decompositions. */
const excluded = new Set<number>();
for (const line of dataLines(read("CompositionExclusions.txt"))) {
  const [first, last] = line.split("..");
  for (let c = hex(first!); c <= hex(last ?? first!); c++) excluded.add(c);
}
for (const [cp, parts] of decompositions) {
  if (parts.length === 1 || ccc.has(cp) || ccc.has(parts[0]!)) excluded.add(cp);
}

const sorted = <T,>(map: Map<number, T>) => [...map.entries()].sort((a, b) => a[0] - b[0]);
function mappingTable(map: Map<number, number>): number[] {
  const out: number[] = [];
  let previous = 0;
  for (const [cp, target] of sorted(map)) {
    out.push(cp - previous, target - cp);
    previous = cp;
  }
  return out;
}
function rangesOf(set: Set<number>): number[] {
  const out: number[] = [];
  const values = [...set].sort((a, b) => a - b);
  let previousEnd = 0;
  for (let i = 0; i < values.length; ) {
    let j = i;
    while (j + 1 < values.length && values[j + 1] === values[j]! + 1) j++;
    out.push(values[i]! - previousEnd, j - i + 1);
    previousEnd = values[j]! + 1;
    i = j + 1;
  }
  return out;
}
function cccTable(): number[] {
  const out: number[] = [];
  let previous = 0;
  for (const [cp, value] of sorted(ccc)) {
    out.push(cp - previous, value);
    previous = cp;
  }
  return out;
}
function decompositionTable(): number[] {
  const out: number[] = [];
  let previous = 0;
  for (const [cp, parts] of sorted(decompositions)) {
    out.push(cp - previous, parts.length, ...parts);
    previous = cp;
  }
  return out;
}

const here = new URL("../", import.meta.url);
const table = {
  version: VERSION,
  fold: mappingTable(fold),
  upper: mappingTable(upper),
  lower: mappingTable(lower),
  title: mappingTable(title),
  letterOrMark: rangesOf(letterOrMark),
  letters: rangesOf(letters),
  ccc: cccTable(),
  decomposition: decompositionTable(),
  excluded: rangesOf(excluded),
};

/**
 * Conformance cases as [source, NFC], from the source and NFD columns. Part 1 omits only code points with no
 * decomposition, whose NFC is themselves, and Hangul syllables, which the test checks exhaustively by formula.
 */
const cases: [string, string][] = [];
const seen = new Set<string>();
let part = "";
const text = (field: string) => String.fromCodePoint(...field.trim().split(" ").map(hex));
for (const raw of read("NormalizationTest.txt").split("\n")) {
  if (raw.startsWith("@Part")) part = raw.slice(1, 6);
  const line = raw.split("#")[0]!.trim();
  if (line.length === 0 || line.startsWith("@")) continue;
  const fields = line.split(";");
  const source = text(fields[0]!);
  const nfc = text(fields[1]!);
  const nfd = text(fields[2]!);
  const code = source.codePointAt(0)!;
  if (part === "Part1" && ((source === nfc && source === nfd) || (code >= 0xac00 && code <= 0xd7a3))) continue;
  for (const input of [source, nfc, nfd]) {
    if (seen.has(input)) continue;
    seen.add(input);
    cases.push([input, nfc]);
  }
}
// Written to temporary files first, so a failure can't leave a mix of old and new outputs.
const outputs: [URL, string][] = [
  [new URL("src/eval/unicode-v1.json", here), `${JSON.stringify(table)}\n`],
  [new URL("src/eval/unicode-v1.LICENSE.txt", here), read("license.txt")],
  [new URL("fixtures/unicode-nfc-conformance.json", here), `${JSON.stringify({ version: VERSION, cases })}\n`],
];
for (const [target, content] of outputs) writeFileSync(new URL(`${target.href}.tmp`), content);
for (const [target] of outputs) renameSync(new URL(`${target.href}.tmp`), target);
console.log(JSON.stringify({ version: VERSION, fold: fold.size, upper: upper.size, lower: lower.size, title: title.size, ccc: ccc.size, decompositions: decompositions.size, excluded: excluded.size, cases: cases.length }));
