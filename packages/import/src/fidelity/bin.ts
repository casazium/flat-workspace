import { writeFileSync } from "node:fs";
import { importFiles } from "../node.ts";
import { BASELINE_PATH, constructScores, csvFileCorrect, formatScore, loadFixtures, PUBLISHED_PATH, publishedModule, publishedScores } from "./score.ts";

// Prints the fidelity report over the golden files. `--write-baseline` records the current scores.
const fixtures = loadFixtures();
const baseline: Record<string, Record<string, number>> = {};
const byFormat: Record<string, typeof fixtures> = {};
const items: Record<string, Awaited<ReturnType<typeof importFiles>>["report"]["items"]> = {};
const runs: Parameters<typeof publishedScores>[0][number][] = [];
let csvRight = 0;
let csvTotal = 0;
for (const fixture of fixtures) {
  const bundle = await importFiles(fixture.input, { workers: 1 });
  baseline[fixture.id] = constructScores(bundle.report.items);
  runs.push({ fixture, bundle });
  (byFormat[fixture.format] ??= []).push(fixture);
  (items[fixture.format] ??= []).push(...bundle.report.items);
  if (fixture.format === "csv") {
    csvTotal++;
    if (csvFileCorrect(bundle, fixture.expected)) csvRight++;
  }
}
for (const format of Object.keys(byFormat)) {
  const scores = constructScores(items[format]!);
  console.log(`\n${format}: score ${formatScore(scores)} over ${byFormat[format]!.length} fixtures`);
  for (const [construct, score] of Object.entries(scores)) console.log(`  ${construct.padEnd(26)} ${score.toFixed(2)}`);
}
console.log(`\nCSV files with every column inferred correctly: ${csvRight}/${csvTotal} (${((csvRight / csvTotal) * 100).toFixed(1)}%)`);
if (process.argv.includes("--write-baseline")) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  writeFileSync(PUBLISHED_PATH, publishedModule(publishedScores(runs)));
  console.log(`\nWrote ${BASELINE_PATH} and ${PUBLISHED_PATH}`);
}
