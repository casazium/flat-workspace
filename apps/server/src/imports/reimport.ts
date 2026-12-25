import type { ImportBundle } from "@workspace/import";
import type pg from "pg";
import { bodyHashNow } from "./earlier.ts";
import { destinationOf, type Job, type Preview, type Reimport } from "./jobs.ts";
import { planImport, TITLE_KEPT, type Choices, type Earlier } from "./plan.ts";

/**
 * What a re-import will do, for the preview (decision 0063): the job planned with the choices the preview starts
 * with, against what's in the workspace now, and each changed page checked for an edit made since it was imported.
 * The writer checks each again when it writes; this only tells the member what to expect, and which edited pages
 * they may import again beside the originals.
 */
export async function reimportOf(pool: pg.Pool, job: Job, bundle: ImportBundle, preview: Preview, earlier: Earlier): Promise<Reimport> {
  const choices: Choices = {
    databases: Object.fromEntries(preview.databases.filter((d) => d.refused === null).map((d) => [d.id, d.choice])),
    destination: await destinationOf(pool, job, job.createdBy ?? ""),
  };
  const plan = planImport(job.id, bundle, choices, earlier);
  const edited: Reimport["edited"] = [];
  const renamed: Reimport["left"] = [];
  for (const r of plan.batches.flatMap((b) => b.replaces)) {
    const now = await bodyHashNow(pool, r.pageId);
    if (now !== r.hash && (r.expected === null || now !== r.expected)) edited.push({ path: r.path, title: r.title });
    else if (r.titleKept) renamed.push({ path: r.path, what: "page", why: TITLE_KEPT });
  }
  return {
    added: { pages: plan.counts.pages, databases: plan.counts.databases, rows: plan.counts.rows },
    changed: { pages: plan.changes.pages - edited.length, rows: plan.changes.rows },
    unchanged: plan.changes.unchanged,
    edited,
    left: [...plan.left.filter((l) => l.why !== "it wasn't chosen"), ...renamed],
  };
}
