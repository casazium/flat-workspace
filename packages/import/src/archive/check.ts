import { importWith, type ImportHost } from "../importer.ts";
import type { SizeProfile } from "../limits.ts";
import type { ImportBundle } from "../types.ts";
import { gather, openDrop } from "./gather.ts";
import type { Journal } from "./journal.ts";
import type { Ignored } from "./noise.ts";
import type { BlobLike } from "./source.ts";

/**
 * A whole check, on any host: open what was dropped, gather it under the profile, import it, and keep the journal
 * current throughout, so a crash in reading or in parsing names its file. `skip` is the file to leave out (from
 * `journal.interrupted()`, once the team agrees).
 */
export type CheckResult = { bundle: ImportBundle; ignored: Ignored[] };

export async function runCheck(host: ImportHost, dropped: readonly { path: string; file: BlobLike }[], options: { profile: SizeProfile; journal: Journal; skip?: string | null }): Promise<CheckResult> {
  const { profile, journal } = options;
  const opened = await openDrop(dropped);
  const gathered = await gather(opened.files, profile, { skip: options.skip ?? null, onRead: (path) => journal.begin(path) });
  const bundle = await importWith(host, gathered.input, {
    workers: profile.workers,
    totalBytes: profile.totalBytes,
    outputBytes: profile.outputBytes,
    refused: [...opened.refused, ...gathered.refused],
    onParse: (path) => journal.begin(path),
  });
  journal.end();
  return { bundle, ignored: [...opened.ignored, ...gathered.ignored] };
}
