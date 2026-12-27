import { existsSync, statSync, writeFileSync } from "node:fs";
import { importFiles } from "../node.ts";
import { readFolder, type Ignored } from "./folder.ts";
import { escapeInline, toMarkdown } from "./markdown.ts";
import { checkReport } from "./report.ts";

export const USAGE = "usage: pnpm --filter @workspace/import check <export-folder> [--out report.md] [--details]";

export type Io = { out: (text: string) => void; err: (text: string) => void; today: () => string };

const defaultIo: Io = { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text), today: () => new Date().toISOString().slice(0, 10) };

type Args = { folder: string; out: string | undefined; details: boolean };

/** The arguments, or a message. Unknown flags are refused, so a typo can't silently change what is saved. */
export function parseArgs(args: readonly string[]): Args | string {
  let out: string | undefined;
  let details = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--details") details = true;
    else if (arg === "--out" || arg.startsWith("--out=")) {
      const value = arg === "--out" ? args[++i] : arg.slice("--out=".length);
      if (value === undefined || value === "" || value.startsWith("--")) return "--out needs a file name";
      out = value;
    } else if (arg.startsWith("--")) return `unknown option ${arg}`;
    else positional.push(arg);
  }
  if (positional.length !== 1) return positional.length === 0 ? "give the export folder to check" : "give one export folder";
  return { folder: positional[0]!, out, details };
}

function ignoredSection(ignored: readonly Ignored[], details: boolean): string {
  const kinds = new Map<string, number>();
  for (const item of ignored) kinds.set(item.why, (kinds.get(item.why) ?? 0) + 1);
  const words: Record<Ignored["why"], [string, string]> = {
    "system file": ["system file", "system files"],
    "hidden folder": ["hidden folder", "hidden folders"],
    link: ["link", "links"],
    "too large": ["file too large to check", "files too large to check"],
    "not a file": ["entry that isn't a file", "entries that aren't files"],
  };
  const counts = [...kinds].map(([why, count]) => `${count} ${words[why as Ignored["why"]][count === 1 ? 0 : 1]}`);
  const list = details ? `\n${ignored.map((item) => `- ${escapeInline(item.path)} (${item.why})`).join("\n")}\n` : "";
  return `\n## Ignored\n\nLeft out of the check: ${counts.join(", ")}.\n${list}`;
}

/** Runs the import check on a folder and prints or saves the report. Returns the exit code. */
export async function run(args: readonly string[], io: Io = defaultIo): Promise<number> {
  const parsed = parseArgs(args);
  if (typeof parsed === "string") {
    io.err(`${parsed}\n${USAGE}\n`);
    return 2;
  }
  const { folder, out, details } = parsed;
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    io.err(`Not a folder: ${folder}. Unzip the export first, then pass its folder.\n`);
    return 2;
  }
  try {
    const { input, ignored, truncated } = readFolder(folder);
    if (input.length === 0) {
      io.err(`No files to check in ${folder}${ignored.length > 0 ? ` (${ignored.length} ignored)` : ""}.\n`);
      return 1;
    }
    const bundle = await importFiles(input, { workers: 2 });
    let markdown = toMarkdown(checkReport(bundle), { details, date: io.today() });
    if (ignored.length > 0) markdown += ignoredSection(ignored, details);
    if (truncated) markdown += "\nThe folder has more files than one import can take; the check stopped reading there.\n";
    if (out === undefined) io.out(markdown);
    else {
      writeFileSync(out, markdown);
      io.out(`Wrote ${out}\n`);
    }
    return 0;
  } catch (error) {
    io.err(`The check stopped: ${(error as Error).message}\n`);
    return 1;
  }
}
