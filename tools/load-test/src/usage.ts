/** What the server's containers used, from `docker stats`, while a step was measured. */
export type Usage = { cores: number; gb: number; each: Record<string, { cores: number; gb: number }> };

const UNITS: Record<string, number> = { B: 1, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, KB: 1e3, MB: 1e6, GB: 1e9 };

/** "512.5MiB / 7.7GiB" in GB (of 1024³ bytes). */
export function gbOf(text: string): number {
  const match = /^([\d.]+)\s*([A-Za-z]+)/.exec(text);
  const unit = UNITS[match?.[2]?.toUpperCase() ?? ""];
  if (match === null || unit === undefined) throw new RangeError(`not an amount of memory: ${JSON.stringify(text)}`);
  return (Number(match[1]) * unit) / 1024 ** 3;
}

/** One answer of `docker stats --no-stream --format json`, for the containers whose names start with `prefix`. */
export function readStats(output: string, prefix: string): Record<string, { cores: number; gb: number }> {
  const each: Record<string, { cores: number; gb: number }> = {};
  for (const text of output.split("\n")) {
    if (text.trim() === "") continue;
    const s = JSON.parse(text) as { Name: string; CPUPerc: string; MemUsage: string };
    if (!s.Name.startsWith(prefix)) continue;
    each[s.Name.slice(prefix.length)] = { cores: Number.parseFloat(s.CPUPerc) / 100, gb: gbOf(s.MemUsage) };
  }
  return each;
}

/** The average processor use, and the most memory, over several answers. */
export function usageOf(answers: ReadonlyArray<Record<string, { cores: number; gb: number }>>): Usage | null {
  const full = answers.filter((a) => Object.keys(a).length > 0);
  if (full.length === 0) return null;
  const each: Usage["each"] = {};
  for (const name of new Set(full.flatMap((a) => Object.keys(a)))) {
    const seen = full.map((a) => a[name] ?? { cores: 0, gb: 0 });
    each[name] = { cores: seen.reduce((sum, s) => sum + s.cores, 0) / seen.length, gb: Math.max(...seen.map((s) => s.gb)) };
  }
  const sums = full.map((a) => Object.values(a).reduce((sum, s) => sum + s.gb, 0));
  return { cores: Object.values(each).reduce((sum, e) => sum + e.cores, 0), gb: Math.max(...sums), each };
}

/** Asks again and again until stopped. */
export function watcher(ask: () => Promise<string>, prefix: string): () => () => Promise<Usage | null> {
  return () => {
    const answers: Array<Record<string, { cores: number; gb: number }>> = [];
    let going = true;
    const asking = (async () => {
      while (going) answers.push(readStats(await ask(), prefix));
    })().catch(() => undefined); // Without docker the step still counts, and shows what was seen until then.
    return async () => {
      going = false;
      await asking;
      return usageOf(answers);
    };
  };
}
