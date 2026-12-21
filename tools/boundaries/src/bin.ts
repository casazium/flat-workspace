import { checkRepo, listRepoFiles, readerFor, report } from "./index.ts";
import { checkRuntime } from "./runtime.ts";

const { root, files } = listRepoFiles();
const read = readerFor(root);
const result = report(files.length, [...checkRepo(files, read), ...checkRuntime(files, read)]);
for (const line of result.out) console.log(line);
for (const line of result.err) console.error(line);
process.exitCode = result.code;
