import { generateDocument } from "../fixtures.ts";
import { round, summarize } from "../stats.ts";
import { measureYjs, type YjsMetrics } from "../yjs.ts";

// Spike A, Node half: the cost of the Yjs storage path, without any editor. Usage: pnpm bench:yjs [runs]
const runs = Number(process.argv[2] ?? 10);
const keys = ["loadMs", "encodeMs", "decodeMs", "readBackMs"] as const;

console.log(`Yjs body, median / p95 of ${runs} runs (ms), Node ${process.version}`);
console.log(["blocks", "KB", ...keys].join("\t"));
for (const blocks of [1000, 5000, 20000]) {
  const json = generateDocument({ blocks, seed: 1 });
  measureYjs(json); // warm-up
  const samples: YjsMetrics[] = Array.from({ length: runs }, () => measureYjs(json));
  const cells = keys.map((k) => {
    const s = summarize(samples.map((m) => m[k]));
    return `${round(s.median)} / ${round(s.p95)}`;
  });
  console.log([blocks, round((samples[0]?.encodedBytes ?? 0) / 1024), ...cells].join("\t"));
}
