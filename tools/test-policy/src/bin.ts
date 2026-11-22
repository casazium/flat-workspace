import { checkRepo, countTestFiles, listRepoFiles, readerFor, report } from "./index.ts";

const { root, files } = listRepoFiles();
const result = report(countTestFiles(files), checkRepo(files, readerFor(root)));
for (const line of result.out) console.log(line);
for (const line of result.err) console.error(line);
process.exitCode = result.code;
