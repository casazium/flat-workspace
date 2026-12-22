import { useCallback, useEffect, useState } from "react";
import { bytes } from "../imports/model.ts";
import type { Exports, ExportList, ExportView } from "./client.ts";

/**
 * The export screen (docs/design/workspace-export.md, "Making the export"; decision 0120): what an export holds for
 * this person's role, a button to make one, how far it has got, and its download for a day. It is made on the server,
 * so closing the tab doesn't stop it.
 */
export type ExportScreenProps = { exports: Exports; workspaceName: string; pollMs?: number };

const POLL_MS = 1500;
const isOpen = (e: ExportView) => e.state === "queued" || e.state === "running";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function progressLine(e: ExportView): string {
  if (e.state === "queued") return "Waiting to start…";
  return e.total === null || e.total === 0 ? "Reading the workspace…" : `Writing ${Math.min(e.done + 1, e.total).toLocaleString()} of ${e.total.toLocaleString()} pages and files`;
}
export function leftLine(left: number): string {
  return left === 0 ? "You have made all of today's exports. Try again tomorrow." : `You can make ${left} more today.`;
}

export function ExportScreen({ exports, workspaceName, pollMs = POLL_MS }: ExportScreenProps) {
  const [list, setList] = useState<ExportList | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const read = useCallback(async () => {
    try {
      setList(await exports.list());
      setProblem(null);
    } catch (error) {
      setProblem(message(error));
    }
  }, [exports]);
  useEffect(() => void read(), [read]);
  const current = list?.exports[0] ?? null;
  const open = current !== null && isOpen(current);
  // Kept until a newer one is ready, so it stays here while one is made, and after one fails or is cancelled.
  const ready = list?.exports.find((e) => e.state === "ready") ?? null;
  // While one is made, and while the server can't be reached.
  const waiting = open || (list === null && problem !== null);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void read(), pollMs);
    return () => clearInterval(timer);
  }, [waiting, read, pollMs]);

  const act = (what: () => Promise<unknown>) => async () => {
    setBusy(true);
    try {
      await what();
      await read();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="import" aria-labelledby="export-heading">
      <h1 id="export-heading">Export</h1>
      {list === null ? (
        problem === null ? <p>Loading…</p> : null
      ) : (
        <>
          <p>
            {list.scope === "workspace"
              ? `A copy of ${workspaceName} as one ZIP of ordinary files: the pages, databases, comments and files you can open, and your own Private pages.`
              : `A copy of your own Private pages in ${workspaceName}, with their databases, comments and files, as one ZIP of ordinary files. Owners and admins can export the shared pages.`}
          </p>
          <p>Pages are Markdown, databases are CSV and YAML, and the ZIP can be imported again here. It leaves out other people's Private pages, the trash, page history and settings.</p>
          {current !== null && open ? (
            <div role="status" data-testid="export-progress">
              <p>{progressLine(current)}</p>
              {current.total !== null && current.total > 0 ? <progress value={current.done} max={current.total} aria-label="Export progress" /> : null}
              <p>You can close this page. The export carries on, and will be here for a day once it's ready.</p>
              <button type="button" disabled={busy} onClick={act(() => exports.remove(current.id))}>
                Cancel
              </button>
            </div>
          ) : null}
          {ready !== null ? (
            <div data-testid="export-ready">
              <p>
                <a className="button" href={exports.href(ready.id)} download>
                  Download ({bytes(ready.bytes ?? 0)})
                </a>
              </p>
              <p>
                Made {when(ready.createdAt)}. It's deleted {when(ready.expiresAt!)}, or once a newer one is ready. Only you can download it.
              </p>
              <button type="button" className="danger" disabled={busy} onClick={act(() => exports.remove(ready.id))}>
                Delete it now
              </button>
            </div>
          ) : null}
          {current !== null && !open && current.problem !== null ? <p data-testid="export-ended">{current.problem}</p> : null}
          {open ? null : (
            <p>
              <button type="button" className={ready === null ? "primary" : "secondary"} disabled={busy || list.left === 0} onClick={act(() => exports.ask())}>
                {ready !== null ? "Make a new export" : list.scope === "workspace" ? "Export workspace" : "Export my Private pages"}
              </button>{" "}
              {leftLine(list.left)}
            </p>
          )}
        </>
      )}
      {problem === null ? null : <p role="alert">{problem}</p>}
    </section>
  );
}
