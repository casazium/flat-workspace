import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { check, type Advisory } from "./index.ts";

// Reads the advisories with the GitHub CLI (GH_TOKEN in CI), every page, and checks them against the lockfile.
const pages = JSON.parse(
  execFileSync("gh", ["api", "--paginate", "--slurp", "repos/better-auth/better-auth/security-advisories?state=published&per_page=100"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }),
) as Advisory[][];
const result = check(pages.flat(), readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8"));
for (const line of result.lines) console.log(line);
process.exitCode = result.code;
