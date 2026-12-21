import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, refsIn, report } from "./index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const design = join(root, "docs/design");
// From M6 on, lists cite tests by their path from the repository's root; earlier ones by paths relative to a section.
const FIRST_CHECKED = 6;
// Lists of work outside a milestone, named for it.
const OTHERS = ["workspace-export-acceptance.md"];
const lists = readdirSync(design)
  .filter((f) => OTHERS.includes(f) || (/^m(\d+)-acceptance\.md$/.test(f) && Number(/^m(\d+)/.exec(f)![1]) >= FIRST_CHECKED))
  .sort();
const refs = lists.flatMap((f) => refsIn(`docs/design/${f}`, readFileSync(join(design, f), "utf8")));
const read = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
const result = report(lists.length, refs.length, check(refs, read));
for (const line of result.out) console.log(line);
for (const line of result.err) console.error(line);
process.exitCode = result.code;
