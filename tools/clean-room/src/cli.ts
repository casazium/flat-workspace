import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { scanFile } from "./index.ts";

// Scans tracked and untracked (not ignored) files from the repository root.
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter(Boolean);

const findings = files.flatMap((file) => {
  let buf: Buffer;
  try {
    buf = readFileSync(`${root}/${file}`);
  } catch {
    return []; // deleted but still in the index
  }
  if (buf.includes(0)) return scanFile(file, ""); // binary: check the path only
  return scanFile(file, buf.toString("utf8"));
});

if (findings.length === 0) {
  console.log(`clean-room: ${files.length} files, no Notion technology found.`);
} else {
  console.error(`clean-room: ${findings.length} finding(s):`);
  for (const f of findings) console.error(`  ${f.rule.padEnd(10)} ${f.file}:${f.line}  ${f.text.slice(0, 120)}`);
  console.error("The rule is in CLAUDE.md: no Notion technology, and no Notion names in apps/ or packages/.");
  process.exitCode = 1;
}
