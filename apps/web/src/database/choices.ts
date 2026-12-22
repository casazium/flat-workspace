/** Finding a choice by typing: an option, a person, or a row to link to. */

/** Folds text for matching: case and accents aside, as a person searching expects. */
export const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();

export type Choice = { readonly id: string; readonly name: string };

/** How well `name` answers a search: 0 is that name, 1 starts with it, 2 has a word that does, 3 has it inside one. */
function rank(name: string, wanted: string): number {
  const folded = fold(name.trim());
  if (folded === wanted) return 0;
  if (folded.startsWith(wanted)) return 1;
  const at = folded.indexOf(wanted);
  if (at === -1) return -1;
  return folded.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(wanted)) ? 2 : 3;
}

/**
 * The choices a search finds, the best first and otherwise in their own order. `sure` is whether the first is what
 * Enter should take: one that only has the text inside a word isn't ("one" in "Done").
 */
export function matching<C extends Choice>(choices: readonly C[], search: string): { found: C[]; sure: boolean } {
  const wanted = fold(search.trim());
  if (wanted === "") return { found: [...choices], sure: false };
  const ranked = choices.map((choice) => ({ choice, rank: rank(choice.name, wanted) })).filter((c) => c.rank !== -1);
  ranked.sort((a, b) => a.rank - b.rank);
  return { found: ranked.map((c) => c.choice), sure: ranked.length > 0 && ranked[0]!.rank < 3 };
}
