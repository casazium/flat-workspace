/**
 * One root rule for a ZIP, a dropped folder and loose files (import-check plan, section 4): a leading `/` goes, and so
 * does one top-level folder that every file shares, which is how most tools and "compress this folder" wrap an export.
 * Returns the new path for each path, in order. Nothing else is changed: the importer's path rules judge the result.
 */
export function stripRoot(paths: readonly string[]): string[] {
  const unrooted = paths.map((p) => p.replace(/^\/+/, ""));
  if (unrooted.length === 0) return unrooted;
  const first = unrooted[0]!.split("/")[0]!;
  const shared = unrooted.every((p) => {
    const slash = p.indexOf("/");
    return slash > 0 && p.slice(0, slash) === first;
  });
  return shared ? unrooted.map((p) => p.slice(first.length + 1)) : unrooted;
}
