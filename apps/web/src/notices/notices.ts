import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { PACKED, packedText, WITHOUT_FILE, type Packed } from "./packed.ts";

/** The licenses of other people's work in a build (decision 0156), from the files that went into it. */

export type Notice = { name: string; version?: string; license: string; text: string; within?: string };

/** The folder of the package a file belongs to, or null for our own. A package inside another's folder is its own. */
export function packageFolder(id: string): string | null {
  const path = id.replace(/^\0/, "").replace(/[?#].*$/, "").replace(/\\/g, "/");
  return /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1] ?? null;
}

/** Code the bundler writes into a build itself, by how it names it. */
const TOOLS = [
  ["\0vite/", "vite"],
  ["\0rolldown/", "rolldown"],
] as const;
export const toolOf = (id: string): string | null => TOOLS.find(([start]) => id.startsWith(start))?.[1] ?? null;

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([.-].*)?$/i;
const CODE = /\.([cm]?[jt]sx?|json|map)$/i;

/** Vite's own license file goes on to those of the tools it's made with, none of which are in what it builds. */
const OWN_PART = /^# Licenses of bundled dependencies$[^]*/m;

/** A package's notice, with every license and NOTICE file it has. A package without one stops the build. */
export function noticeOf(folder: string): Notice {
  const about = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { name: string; version: string; license?: unknown };
  const texts = readdirSync(folder)
    .filter((file) => LICENSE_FILE.test(file) && !CODE.test(file))
    .sort()
    .map((file) => tidy(readFileSync(join(folder, file), "utf8").replace(OWN_PART, "")))
    .filter((text) => text !== "");
  if (texts.length === 0) {
    const known = WITHOUT_FILE[`${about.name} ${about.version}`];
    if (known === undefined) throw new Error(`${about.name} ${about.version} has no license file`);
    return { name: about.name, version: about.version, license: known.license, text: tidy(packedText(known.file)) };
  }
  return { name: about.name, version: about.version, license: typeof about.license === "string" ? about.license : "license below", text: texts.join("\n\n") };
}

/** What's packed inside these packages, too. */
export function packedIn(notices: readonly Notice[], table: readonly Packed[] = PACKED, textOf = packedText): Notice[] {
  return table.flatMap(({ host, version, parts }) => {
    const found = notices.filter((n) => n.name === host);
    if (found.length === 0) return [];
    const other = found.find((n) => n.version !== version);
    if (other !== undefined) throw new Error(`notices: ${host} is ${other.version}, and what's packed inside it was checked for ${version}. Check it again in src/notices/packed.ts.`);
    return parts.map(({ file, ...part }) => ({ ...part, text: tidy(textOf(file)), within: host }));
  });
}

const tidy = (text: string) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
const RULE = "-".repeat(80);
const heading = (n: Notice) => `${n.name}${n.version === undefined ? "" : ` ${n.version}`} (${n.license})${n.within === undefined ? "" : `, in ${n.within}`}`;

/** The file people read: each license once, under everything it covers. */
export function render(notices: readonly Notice[]): string {
  const byText = new Map<string, Set<string>>();
  const sorted = [...notices].sort((a, b) => (heading(a).toLowerCase() < heading(b).toLowerCase() ? -1 : 1));
  for (const n of sorted) byText.set(n.text, (byText.get(n.text) ?? new Set()).add(heading(n)));
  return [
    "Decklepad includes work by other people, listed here with its licenses. They cover that work only, not Decklepad itself.",
    ...[...byText].map(([text, names]) => `${RULE}\n${[...names].join("\n")}\n\n${text}`),
    "",
  ].join("\n\n");
}

/** Our own files made from someone else's work, and what they owe. */
const DERIVED = [{ file: /\/packages\/formula\/src\/eval\/unicode-v1\.json$/, name: "Unicode Character Database", license: "Unicode-3.0", text: "../../../../packages/formula/src/eval/unicode-v1.LICENSE.txt" }] as const;

/** Every notice a build owes, from the files in it. `root`: where the bundler itself is installed. */
export function noticesFor(ids: Iterable<string>, root: string): Notice[] {
  const folders = new Set<string>();
  const notices: Notice[] = [];
  for (const id of ids) {
    const folder = packageFolder(id);
    const tool = toolOf(id);
    if (folder !== null) folders.add(folder);
    else if (tool !== null) folders.add(installed(tool, root));
    else if (id.startsWith("\0")) throw new Error(`notices: ${JSON.stringify(id)} is in the build, and whose it is isn't known. Add it to src/notices/notices.ts.`);
    const derived = DERIVED.find((d) => d.file.test(id));
    if (derived !== undefined) notices.push({ name: derived.name, license: derived.license, text: tidy(readFileSync(new URL(derived.text, import.meta.url), "utf8")) });
  }
  const missing: string[] = [];
  for (const folder of folders) {
    try {
      notices.push(noticeOf(folder));
    } catch (error) {
      missing.push((error as Error).message);
    }
  }
  if (missing.length > 0) throw new Error(`notices: ${missing.join("; ")}. Find each license and add it to WITHOUT_FILE in src/notices/packed.ts before shipping it.`);
  return [...notices, ...packedIn(notices)];
}

/** A tool's folder: installed for this package, or beside Vite, which brings its own. */
function installed(tool: string, root: string): string {
  const vite = realpathSync(join(root, "node_modules/vite"));
  const folder = [join(root, "node_modules", tool), join(vite, "..", tool)].find((f) => existsSync(join(f, "package.json")));
  if (folder === undefined) throw new Error(`notices: ${tool} is in the build but isn't installed`);
  return folder;
}
