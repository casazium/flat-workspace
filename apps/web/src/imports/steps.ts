import type { Destination, JobView } from "./client.ts";

/**
 * The import, one step at a time (docs/design/guided-import.md, part 3; decision 0198): which step an import is at, and
 * which one to show when Back or Forward asks for another. The server's job is what counts. The browser's history only
 * remembers which step was looked at, so a step that's over is never shown as if it could still be changed.
 */
export const STEPS = [
  ["where", "Where it goes"],
  ["files", "Bring your files"],
  ["found", "What we found"],
  ["tables", "Your tables"],
  ["moving", "Moving"],
  ["look", "Look it over"],
] as const;
export type Step = (typeof STEPS)[number][0];
export const stepName = (step: Step): string => STEPS.find(([key]) => key === step)![1];
const order = (step: Step): number => STEPS.findIndex(([key]) => key === step);

/** Where the pages go, as chosen on the first step. */
export type To = { destination: Destination; parentId?: string };

/** The step an import is at; null for one that stopped, was taken back, or is someone else's, which shows without steps. */
export function stepOf(job: JobView): Step | null {
  if (!job.mine || job.takenBack != null) return null;
  switch (job.state) {
    case "uploading":
      return "files";
    case "reading":
    case "ready":
      return "found";
    case "writing":
      return "moving";
    case "done":
      return "look";
    case "failed":
    case "cancelled":
      return null;
  }
}

/** What to show: a step as it is, or one that's over (`past`), which says so. */
export type Shown = { step: Step | null; past: boolean };

/** `asked`: the step the browser's history names, or null to show where the import is. */
export function shownStep(job: JobView | null, asked: Step | null): Shown {
  if (job === null) return { step: asked === "files" ? "files" : "where", past: false };
  const now = stepOf(job);
  if (now === null || asked === null || asked === now) return { step: now, past: false };
  if (job.state === "ready" && asked === "tables") return { step: "tables", past: false };
  // A later step isn't there yet; an earlier one is over.
  return order(asked) < order(now) ? { step: asked, past: true } : { step: now, past: false };
}

/** What an entry of the browser's history holds: the step, the import it was of, and what was chosen on the first. */
export type Entry = { importStep: Step; importJob: string | null; importTo?: To; importFrom?: Step };
const DESTINATIONS: readonly string[] = ["top", "private", "page"];

/** An entry of ours, or null: history can hold anything, such as another version's. */
export function entryOf(state: unknown): Entry | null {
  if (state === null || typeof state !== "object") return null;
  const { importStep, importJob, importTo, importFrom } = state as Record<string, unknown>;
  const isStep = (value: unknown): value is Step => STEPS.some(([key]) => key === value);
  if (!isStep(importStep)) return null;
  const to = importTo as { destination?: unknown; parentId?: unknown } | null | undefined;
  const parent = typeof to?.parentId === "string" ? to.parentId : undefined;
  const good = to != null && DESTINATIONS.includes(to.destination as string) && (to.destination === "page") === (parent !== undefined);
  return {
    importStep,
    importJob: typeof importJob === "string" ? importJob : null,
    ...(good ? { importTo: { destination: to.destination as Destination, ...(parent === undefined ? {} : { parentId: parent }) } } : {}),
    ...(isStep(importFrom) ? { importFrom } : {}),
  };
}
