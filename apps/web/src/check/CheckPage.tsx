import { useRef, useState, type DragEvent } from "react";
import {
  checkReport,
  pickedFiles,
  PUBLISHED,
  scoresByFormat,
  toMarkdown,
  walkDropped,
  type CheckReport,
  type CheckResult,
  type Dropped,
  type EntryLike,
  type FileLike,
  type Journal,
  type Progress,
} from "@workspace/import/browser";
import { comparison, contactLink, groupsOf, headline, ignoredLine, isoDate, percent, progressLine, reportNames, type Group } from "./model.ts";

/**
 * The import check (docs/design/import-check.md, section 5): a team drops its export and sees what would carry over,
 * all in the browser. Nothing is sent anywhere: the page's security policy blocks every request (section 6).
 */

export type CheckServices = {
  check: (
    dropped: readonly { path: string; file: FileLike }[],
    options: { journal: Journal; skip?: string | null; progress?: (progress: Progress) => void; signal?: AbortSignal },
  ) => Promise<CheckResult>;
  journal: Journal;
  /** The address for "send us the report"; with none, the page shows no contact link. */
  contactEmail?: string | undefined;
  now: () => Date;
  /** Offers text to the user as a file to save. */
  save: (name: string, text: string) => void;
};

type State =
  | { kind: "idle"; note: string | null }
  | { kind: "running"; progress: Progress | null }
  | { kind: "done"; report: CheckReport; result: CheckResult; dropped: Dropped; date: string }
  | { kind: "failed"; message: string };

const NAMES_HINT = "Download the report with names to include them.";

export function CheckPage({ services }: { services: CheckServices }) {
  const [state, setState] = useState<State>({ kind: "idle", note: null });
  // A check the tab didn't survive (the journal names the file it was on), until the team answers.
  const [interrupted, setInterrupted] = useState<string | null>(() => services.journal.interrupted());
  const [skip, setSkip] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const controller = useRef<AbortController | null>(null);

  const run = async (dropped: Dropped) => {
    if (dropped.files.length === 0) {
      setState({ kind: "idle", note: "Nothing to check there: drop a ZIP, a folder or files." });
      return;
    }
    const abort = new AbortController();
    controller.current = abort;
    setInterrupted(null);
    setState({ kind: "running", progress: null });
    try {
      const result = await services.check(dropped.files, { journal: services.journal, skip, signal: abort.signal, progress: (progress) => setState({ kind: "running", progress }) });
      setState({ kind: "done", report: checkReport(result.bundle), result, dropped, date: isoDate(services.now()) });
    } catch (error) {
      if (abort.signal.aborted) setState({ kind: "idle", note: "Check cancelled. Nothing was kept." });
      else setState({ kind: "failed", message: error instanceof Error ? error.message : String(error) });
    } finally {
      controller.current = null;
      setSkip(null);
    }
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setOver(false);
    if (state.kind === "running") return;
    // Entries must be taken while the event lasts. They're needed only to walk a folder: plain files come straight from
    // the drop, as from a picker, and so do drops from a browser without entries.
    const entries = [...event.dataTransfer.items].map((item) => item.webkitGetAsEntry?.() ?? null).filter((entry) => entry !== null);
    const files = [...event.dataTransfer.files];
    const folder = entries.some((entry) => entry.isDirectory);
    void (folder ? walkDropped(entries as unknown as EntryLike[]) : Promise.resolve(pickedFiles(files))).then(run, (error: unknown) =>
      setState({ kind: "failed", message: error instanceof Error ? error.message : String(error) }),
    );
  };
  const onPick = (list: FileList | null) => {
    if (list !== null && list.length > 0) void run(pickedFiles([...list]));
  };

  return (
    <main className="page check-page">
      <h1>Check your export before you move</h1>
      <p className="lead">See what your team's pages and tables would look like here, before you decide anything. The check runs in this browser tab: nothing leaves your computer.</p>

      {interrupted !== null && (
        <div className="recovered" role="alert" data-testid="interrupted">
          <p>
            The last check stopped while reading <strong>{interrupted}</strong>. A file can be too much for a browser tab. Your next check can leave it out, and the report will say so.
          </p>
          <button type="button" onClick={() => (setSkip(interrupted), setInterrupted(null))}>
            Leave it out next time
          </button>{" "}
          <button type="button" onClick={() => (setSkip(null), setInterrupted(null))}>
            Try it again
          </button>
        </div>
      )}
      {skip !== null && state.kind !== "running" && (
        <p className="note" data-testid="skipping">
          Your next check leaves out {skip}.
        </p>
      )}

      {state.kind === "running" ? (
        <section className="check-progress" aria-live="polite">
          <p>{progressLine(state.progress)}</p>
          {state.progress !== null && <progress max={state.progress.total} value={state.progress.done} />}
          {state.progress !== null && <p className="note current-file">{state.progress.file}</p>}
          <button type="button" onClick={() => controller.current?.abort(new Error("cancelled"))}>
            Cancel
          </button>
        </section>
      ) : (
        <section
          className={over ? "drop-zone over" : "drop-zone"}
          data-testid="drop-zone"
          onDragOver={(event) => {
            event.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
        >
          <p className="drop-title">Drop your export here: a ZIP, a folder or files.</p>
          <p>Nothing leaves your browser.</p>
          <label className="button">
            Choose a ZIP or files
            <input type="file" multiple onChange={(event) => onPick(event.target.files)} data-testid="pick-files" />
          </label>{" "}
          <label className="button">
            Choose a folder
            <input type="file" {...{ webkitdirectory: "" }} onChange={(event) => onPick(event.target.files)} data-testid="pick-folder" />
          </label>
          {state.kind === "idle" && state.note !== null && <p className="note" role="status">{state.note}</p>}
          {state.kind === "failed" && (
            <p className="problem" role="alert">
              The check couldn't finish: {state.message}
            </p>
          )}
        </section>
      )}

      {state.kind !== "done" && (
        <details className="where">
          <summary>Where to find your export</summary>
          <ul>
            <li>Most tools can export a workspace as <strong>Markdown and CSV</strong> or as <strong>HTML</strong>, usually from the workspace's settings or a page's menu.</li>
            <li>Exports usually arrive as a ZIP. Drop it as it is: there's no need to unpack it.</li>
            <li>Larger exports may come in several ZIPs. Check them one at a time.</li>
          </ul>
        </details>
      )}

      {state.kind === "done" && <Report state={state} services={services} onAgain={() => setState({ kind: "idle", note: null })} />}

      <p className="note privacy">
        This page has no analytics and loads nothing from other sites. Its security policy blocks every request a script could make, so the check can't send your files anywhere, even by mistake.
      </p>
    </main>
  );
}

function Report({ state, services, onAgain }: { state: Extract<State, { kind: "done" }>; services: CheckServices; onAgain: () => void }) {
  const { report, result, dropped, date } = state;
  const head = headline(report);
  const rows = comparison(scoresByFormat(result.bundle.report.items), PUBLISHED);
  const skipped = ignoredLine([...dropped.ignored, ...result.ignored]);
  const names = reportNames(date);
  const contact = contactLink(services.contactEmail, date);
  const unsure = report.databases.flatMap((db) => db.columns).filter((c) => c.confidence !== "certain").length;

  return (
    <section className="check-report" data-testid="report">
      <h2>What we found</h2>
      <p className="amount" data-testid="headline-exact">{head.exact}</p>
      <p data-testid="headline-found">Found {head.found}.</p>
      {unsure > 0 && <p data-testid="unsure">{unsure === 1 ? "1 table column needs a quick look after moving: we weren't sure what kind of values it holds." : `${unsure.toLocaleString("en-US")} table columns need a quick look after moving: we weren't sure what kind of values they hold.`}</p>}
      {dropped.truncated && <p className="problem">There were more files than one check reads. The report covers the first ones; check the rest separately.</p>}
      {skipped !== null && <p className="note" data-testid="ignored">Not checked: {skipped}.</p>}

      {groupsOf(report).map((group) => (
        <GroupView key={group.key} group={group} />
      ))}

      {rows.length > 0 && (
        <>
          <h2>How this compares</h2>
          <p>Each kind of content scores 1 when it carries over exactly and ½ when it changes a little, averaged per format. Our score is from the test exports we check every change against.</p>
          <table className="plans" data-testid="scores">
            <thead>
              <tr>
                <th>Format</th>
                <th>Your export</th>
                <th>Our test exports</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.format} data-format={row.format}>
                  <td>{row.name}</td>
                  <td>{percent(row.theirs)}</td>
                  <td>
                    {percent(row.ours)} <span className="note">({row.fixtures} exports)</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h2>Keep the report</h2>
      <p>The report lists what we found and what changes, as Markdown. The first download includes your file, table and column names and short excerpts; the second leaves them all out.</p>
      <p>
        <button type="button" onClick={() => services.save(names.withNames, toMarkdown(report, { date, details: true }))}>
          Download the report
        </button>{" "}
        <button type="button" onClick={() => services.save(names.withoutNames, toMarkdown(report, { date, namesHint: NAMES_HINT }))}>
          Download it without names
        </button>
      </p>

      {contact !== null && (
        <>
          <h2>Want help moving?</h2>
          <p>
            <a href={contact} data-testid="contact">
              Send us the report
            </a>
            . Your email app opens with the subject filled in: attach the report you downloaded, with or without names.
          </p>
        </>
      )}

      <p>
        <button type="button" onClick={onAgain}>
          Check another export
        </button>
      </p>
    </section>
  );
}

function GroupView({ group }: { group: Group }) {
  return (
    <section className={`check-group ${group.key}`} data-group={group.key}>
      <h3>
        {group.title} <span className="note">({group.total.toLocaleString("en-US")})</span>
      </h3>
      {group.items.length === 0 ? (
        <p className="note">Nothing.</p>
      ) : (
        <ul>
          {group.items.map((item) => (
            <li key={item.label}>
              <strong>{item.label}</strong> ({item.count.toLocaleString("en-US")}){item.plain !== null && `: ${item.plain}`}
              {item.files.length > 0 && (
                <details>
                  <summary>{item.files.length === 1 ? "In 1 file" : `In ${item.files.length.toLocaleString("en-US")} files`}</summary>
                  <ul className="files">
                    {item.files.map((file) => (
                      <li key={file}>{file}</li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
