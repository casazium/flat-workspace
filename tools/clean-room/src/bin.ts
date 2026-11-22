import { listRepoFiles, report, scanRepo } from "./run.ts";

const { root, files } = listRepoFiles();
const result = report(files.length, scanRepo(root, files));
for (const line of result.out) console.log(line);
for (const line of result.err) console.error(line);
process.exitCode = result.code;
