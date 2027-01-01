import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { newPool } from "@workspace/db";
import { run } from "./command.ts";
import { workers } from "./threads.ts";
import { watcher } from "./usage.ts";

const docker = promisify(execFile);
process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  pool: () => newPool(process.env["DATABASE_URL"], 2),
  say: (line) => console.log(line),
  tell: (line) => console.error(line),
  threads: workers,
  watch: (prefix) => (prefix === null ? () => async () => null : watcher(async () => (await docker("docker", ["stats", "--no-stream", "--format", "json"])).stdout, prefix)),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});
