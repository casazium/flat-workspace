import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFolder } from "../check/folder.ts";
import { run } from "../check/cli.ts";
import { inlineHost } from "../inline-host.ts";
import { LIMITS, PROFILES } from "../limits.ts";
import { runCheck } from "./check.ts";
import { journal } from "./journal.ts";
import { pickedFiles, walkDropped, type EntryLike, type FileLike } from "./dropped.ts";
import { openDrop } from "./gather.ts";
import { hiddenFolder, HiddenFolders, type Ignored } from "./noise.ts";
import { writeZip } from "./zip-writer.ts";

// Folders a computer hides, left out of an import (decision 0167), by each way a folder can come in.

const FILES: Record<string, string> = {
  "Notes/Plan.md": "![[shot.png]]\n\nSee [[Old]].",
  ".trash/Old.md": "Thrown away.",
  ".trash/People.csv": "Name\nAnn\n",
  ".settings/app.json": "{}",
  ".settings/extras/x/README.md": "# Extra",
  "Notes/.files/shot.png": "png",
};
const LEFT = [".settings", ".trash"];

const file = (path: string, data: string): FileLike => Object.assign(new Blob([data]), { name: path.split("/").at(-1)!, webkitRelativePath: path });
/** `files` as the folder a browser hands over when it's dropped. */
function dropped(name: string, files: Record<string, string>): EntryLike {
  const folders = new Map<string, EntryLike[]>([["", []]]);
  const folder = (path: string): EntryLike[] => {
    const have = folders.get(path);
    if (have) return have;
    const entries: EntryLike[] = [];
    folders.set(path, entries);
    folder(path.includes("/") ? dirname(path) : "").push(entryOf(path.split("/").at(-1)!, entries));
    return entries;
  };
  const entryOf = (entry: string, children: EntryLike[]): EntryLike => {
    let given = false;
    return { name: entry, isFile: false, isDirectory: true, createReader: () => ({ readEntries: (ok) => (ok(given ? [] : children), (given = true)) }) };
  };
  for (const [path, data] of Object.entries(files)) folder(path.includes("/") ? dirname(path) : "").push({ name: path.split("/").at(-1)!, isFile: true, isDirectory: false, file: (ok) => ok(file(path, data)) });
  return entryOf(name, folders.get("")!);
}
const zipped = (files: Record<string, string>, name = "notes.zip") => [{ path: name, file: new Blob([writeZip(Object.entries(files).map(([path, data]) => ({ name: path, data })))]) }];
const under = (top: string, files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([path, data]) => [`${top}/${path}`, data]));
const paths = (files: { path: string }[]) => files.map((f) => f.path).sort();
const hidden = (ignored: Ignored[]) => ignored.filter((i) => i.why === "hidden folder").map((i) => i.path).sort();
const check = (drop: Parameters<typeof runCheck>[1]) => runCheck(inlineHost, drop, { profile: PROFILES.browser, journal: journal(null) });

const made: string[] = [];
function folder(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "hidden-"));
  made.push(root);
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  }
  return root;
}
afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("positive", () => {
  it("leaves hidden folders out of a ZIP, with or without a folder round it, and lists each once", async () => {
    for (const [drop, top] of [[zipped(FILES), ""], [zipped(under("My notes", FILES)), "My notes/"]] as const) {
      const { files, ignored, refused } = await openDrop(drop);
      expect(paths(files)).toEqual([`${top}Notes/.files/shot.png`, `${top}Notes/Plan.md`]);
      expect(hidden(ignored)).toEqual(LEFT.map((f) => top + f));
      expect(refused).toEqual([]);
    }
  });

  it("leaves them out of a dropped folder and a picked one, so they're never sent", async () => {
    for (const got of [await walkDropped([dropped("My notes", FILES)]), pickedFiles(Object.entries(under("My notes", FILES)).map(([path, data]) => file(path, data)))]) {
      expect(paths(got.files)).toEqual(["My notes/Notes/.files/shot.png", "My notes/Notes/Plan.md"]);
      expect(hidden(got.ignored)).toEqual(LEFT.map((f) => `My notes/${f}`));
    }
  });

  it("leaves them out of loose files that reach the server, and of the command line's folder", async () => {
    const loose = await openDrop(Object.entries(under("My notes", FILES)).map(([path, data]) => ({ path, file: new Blob([data]) })));
    expect(paths(loose.files)).toEqual(["My notes/Notes/.files/shot.png", "My notes/Notes/Plan.md"]);
    expect(hidden(loose.ignored)).toEqual(LEFT.map((f) => `My notes/${f}`));
    const root = folder(FILES);
    const read = readFolder(root);
    expect(paths(read.input)).toEqual(["Notes/.files/shot.png", "Notes/Plan.md"]);
    expect(hidden(read.ignored)).toEqual(LEFT);
    let out = "";
    expect(await run([root], { out: (text) => void (out += text), err: () => {}, today: () => "2026-12-26" })).toBe(0);
    expect(out).toContain("Left out of the check: 2 hidden folders.");
  });

  it("makes no page of a deleted note, and still brings a picture a page shows from a hidden folder", async () => {
    const { bundle, ignored } = await check(zipped({ ...FILES, "Home.md": "Hello." }));
    expect(paths(bundle.pages)).toEqual(["Home.md", "Notes", "Notes/Plan.md"]);
    expect(bundle.databases).toEqual([]);
    const plan = JSON.stringify(bundle.pages.find((p) => p.path === "Notes/Plan.md")!.doc);
    expect(plan).toContain(bundle.attachments.find((a) => a.path === "Notes/.files/shot.png")!.id);
    // The link to the deleted note says it has nowhere to go.
    expect(plan).toContain("[[Old]]");
    expect(bundle.report.links).toMatchObject({ broken: 1 });
    expect(hidden(ignored)).toEqual(LEFT);
  });
});

describe("negative", () => {
  it("knows a hidden folder from a hidden file, a step and an ordinary name", () => {
    expect([".a/b.md", "x/.a/b.md", "x/.a/.b/c.md", ".a/.b"].map((p) => hiddenFolder(p, false))).toEqual([".a", "x/.a", "x/.a", ".a"]);
    expect([".env", "x/.note.md", "a.b/c.md", "../x.md", "./x.md", "x/../.y", "", "/"].map((p) => hiddenFolder(p, false))).toEqual(Array(8).fill(null));
    // As the importer will read them.
    expect(["N\\.trash\\old.md", "./.a/b.md", ".\\.a\\b.md"].map((p) => hiddenFolder(p, false))).toEqual(["N/.trash", ".a", ".a"]);
  });

  it("doesn't bring a picture no page shows from one: it's left out and named, as any is", async () => {
    const { bundle } = await check(zipped({ "a.md": "x", ".trash/face.png": "png" }));
    expect(bundle.report.items.filter((i) => i.code === "attachment-unused").map((i) => i.file)).toEqual([".trash/face.png"]);
  });

  it("shows the picture people can see, not a deleted one of the same name", async () => {
    const { bundle } = await check(zipped({ "a.md": "![[face.png]]", "pics/face.png": "new", ".trash/face.png": "old" }));
    const shown = bundle.attachments.find((a) => a.path === "pics/face.png")!;
    expect(JSON.stringify(bundle.pages[0]!.doc)).toContain(shown.id);
    expect(bundle.report.items.some((i) => i.code === "bracket-link-several")).toBe(false);
  });
});

describe("edge cases", () => {
  it("brings a hidden folder someone chose themselves, but not one inside it", async () => {
    const own = under(".notes", { "a.md": "x", "b.png": "y", ".trash/c.md": "z" });
    const zip = await openDrop(zipped(own));
    const drop = await walkDropped([dropped(".notes", { "a.md": "x", "b.png": "y", ".trash/c.md": "z" })]);
    const pick = pickedFiles(Object.entries(own).map(([path, data]) => file(path, data)));
    const loose = await openDrop(Object.entries(own).map(([path, data]) => ({ path, file: new Blob([data]) })));
    for (const got of [zip, drop, pick, loose]) {
      expect(paths(got.files)).toEqual([".notes/a.md", ".notes/b.png"]);
      expect(hidden(got.ignored)).toEqual([".notes/.trash"]);
    }
  });

  it("isn't taken for chosen when a ZIP has anything beside it", async () => {
    const { files, ignored } = await openDrop(zipped({ ".notes/a.md": "x", "b.md": "y" }));
    expect(paths(files)).toEqual(["b.md"]);
    expect(hidden(ignored)).toEqual([".notes"]);
    // What a Mac adds to a ZIP doesn't count as beside it.
    expect(paths((await openDrop(zipped({ "./.notes/a.md": "x" }))).files)).toEqual(["./.notes/a.md"]);
    expect(paths((await openDrop(zipped({ ".notes/a.md": "x", "__MACOSX/._a.md": "y" }))).files)).toEqual([".notes/a.md"]);
  });

  it("doesn't count a hidden folder's files towards what an import may hold", async () => {
    const many = Object.fromEntries(Array.from({ length: LIMITS.files + 1 }, (_, i) => [`.history/${i}`, ""]));
    const { files, refused, ignored } = await openDrop(zipped({ ...many, "z.md": "x" }));
    expect(paths(files)).toEqual(["z.md"]);
    expect(refused).toEqual([]);
    expect(ignored).toHaveLength(1);
  });

  it("reads what a page can show by its ending, whatever its capitals", () => {
    const ignored: Ignored[] = [];
    const rule = new HiddenFolders(ignored);
    expect([".a/x.PNG", ".a/x.pdf", ".a/x.txt", ".a/x.zip", ".a/x.md", ".a/x", ".a/png", ".a/x.js"].map((p) => rule.leaves(p, false))).toEqual([false, false, false, false, true, true, true, true]);
    expect(ignored).toEqual([{ path: ".a", why: "hidden folder" }]);
  });
});
