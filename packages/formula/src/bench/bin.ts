import { writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";
import { runMicro } from "./calibrate.ts";

/** Node calibration run: every measurement pair (recorded, never sets the table). Usage: node src/bench/bin.ts <out.json> */
const out = process.argv[2];
if (out === undefined) {
  console.error("usage: node src/bench/bin.ts <out.json>");
  process.exit(2);
}
const started = Date.now();
const result = runMicro(() => performance.now(), undefined, { progress: (done, total, id) => console.error(`${done}/${total} ${id}`) });
writeFileSync(out, JSON.stringify({ engine: "node", version: process.version, cpu: cpus()[0]?.model, os: `${platform()} ${release()}`, seconds: (Date.now() - started) / 1000, ...result }));
console.error(`wrote ${out}`);
