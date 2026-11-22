import { loadExceptions, loadReport, runAudit } from "./run.ts";

// Usage: node tools/license-audit/src/bin.ts [licenses.json]
const result = runAudit(loadReport(process.argv[2]), loadExceptions(new URL("../exceptions.json", import.meta.url)));
for (const line of result.out) console.log(line);
for (const line of result.err) console.error(line);
process.exitCode = result.code;
