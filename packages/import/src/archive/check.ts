import { formatOf, importWith, type ImportHost } from "../importer.ts";
import type { SizeProfile } from "../limits.ts";
import type { ImportBundle } from "../types.ts";
import { gather, openDrop } from "./gather.ts";
import type { Journal } from "./journal.ts";
import type { Ignored } from "./noise.ts";
import type { BlobLike } from "./source.ts";

/**
 * A whole check, on any host: open what was dropped, gather it under the profile, import it, and keep the journal
 * current throughout, so a crash in reading or in parsing names its file. `skip` is the file to leave out (from
 * `journal.interrupted()`, once the team agrees). However the check ends, short of the tab going down, the journal is
 * cleared: a cancelled or failed check is not a crash.
 */
export type CheckResult = { bundle: ImportBundle; ignored: Ignored[] };
export type Progress = { phase: "reading" | "checking"; file: string; done: number; total: number };
export type CheckOptions = {
  profile: SizeProfile;
  journal: Journal;
  skip?: string | null;
  /** Called as each file starts: `done` files of `total` in this phase are finished. */
  progress?: (progress: Progress) => void;
  /** Stops the check between files; it then rejects with the signal's reason. */
  signal?: AbortSignal;
};

export async function runCheck(host: ImportHost, dropped: readonly { path: string; file: BlobLike }[], options: CheckOptions): Promise<CheckResult> {
  const { profile, journal, progress, signal } = options;
  const step = (phase: Progress["phase"], total: number) => {
    let done = 0;
    return (file: string) => {
      signal?.throwIfAborted();
      journal.begin(file);
      progress?.({ phase, file, done: done++, total });
    };
  };
  try {
    signal?.throwIfAborted();
    const opened = await openDrop(dropped);
    const gathered = await gather(opened.files, profile, { skip: options.skip ?? null, onRead: step("reading", opened.files.length) });
    signal?.throwIfAborted();
    const parsing = gathered.input.filter((f) => f.bytes !== undefined && formatOf(f.path) !== null).length;
    const bundle = await importWith(host, gathered.input, {
      workers: profile.workers,
      totalBytes: profile.totalBytes,
      outputBytes: profile.outputBytes,
      refused: [...opened.refused, ...gathered.refused],
      onParse: step("checking", parsing),
    });
    return { bundle, ignored: [...opened.ignored, ...gathered.ignored] };
  } finally {
    journal.end();
  }
}
