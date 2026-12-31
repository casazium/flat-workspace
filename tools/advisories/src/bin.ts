import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { checkAll, suppliers, type Advisory, type Image } from "./index.ts";

// Reads each supplier's advisories with the GitHub CLI (GH_TOKEN in CI), every page, and checks them against what we use.
const file = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const all = suppliers(file("pnpm-lock.yaml"), file("deploy/staging/Dockerfile"), JSON.parse(file("tools/advisories/src/powersync-image.json")) as Image);
const result = await checkAll(all, async (repo) => {
  const { stdout } = await promisify(execFile)("gh", ["api", "--paginate", "--slurp", `repos/${repo}/security-advisories?state=published&per_page=100`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return (JSON.parse(stdout) as Advisory[][]).flat();
});
for (const line of result.lines) console.log(line);
process.exitCode = result.code;
