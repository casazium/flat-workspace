import { pickedFiles, walkDropped, type CheckReport, type Dropped, type EntryLike } from "@workspace/import/screen";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { GroupView } from "../check/GroupView.tsx";
import { groupsOf, headline, ignoredLine } from "../check/model.ts";
import { ImportError, OPEN_STATES, uploadFiles, type Destination, type Imports, type JobView, type Left, type Look, type PreviewDatabase, type StartBody, type StartChoices } from "./client.ts";
import { bytes, canGo, columnOptions, destinationLine, exportLines, initialChoices, leftLabel, lookLines, madeLine, needsLook, progressLine, reimportLine, sampleAs, sourceKeyOf, startBody, takenLine, TYPE_LABELS, updatedLine, whyLabel } from "./model.ts";

/**
 * The import screen (M4 PR 3; docs/design/m4-import.md, "Scope"; decision 0062). A member drops an export, chooses
 * where it goes, and uploads it; the server reads it, the screen shows the report and each table's columns to
 * confirm, and the server writes it. Once uploaded, the import doesn't need this tab: coming back shows it as it is.
 */

/** A page the member may put the import under. */
export type Place = { id: string; title: string; private: boolean };

export type ImportScreenProps = {
  imports: Imports;
  places: readonly Place[];
  /** Owners and admins may cancel another member's import. */
  manager: boolean;
  openPage: (id: string) => void;
  pollMs?: number;
  /** Passed to uploads; tests pass one that doesn't wait. */
  wait?: (ms: number) => Promise<void>;
  /** The finished import the member last put away, so it isn't shown again; kept on the device. */
  putAway?: Remembered;
};

/** Somewhere to keep one value between visits. */
export type Remembered = { get: () => string | null; set: (value: string) => void };

const PUT_AWAY_KEY = "import:put-away";
/** The device's storage, or nothing kept where it can't be used. */
export const deviceMemory = (storage: Pick<Storage, "getItem" | "setItem"> | null = globalThis.localStorage ?? null): Remembered => ({
  get: () => {
    try {
      return storage?.getItem(PUT_AWAY_KEY) ?? null;
    } catch {
      return null;
    }
  },
  set: (value) => {
    try {
      storage?.setItem(PUT_AWAY_KEY, value);
    } catch {
      // Private browsing may refuse; the result shows again next time, which is harmless.
    }
  },
});

/**
 * The import to show on opening the screen: one open in the workspace, else the member's latest, finished while they
 * were away, until they put it away. Jobs come newest first.
 */
export function shownJob(jobs: readonly JobView[], putAway: string | null): JobView | null {
  const open = jobs.find(isOpen);
  if (open !== undefined) return open;
  const latest = jobs.find((j) => j.mine);
  return latest !== undefined && latest.id !== putAway ? latest : null;
}

const POLL_MS = 1000;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** A check worth making again: the server couldn't be reached, was busy or had a problem. Any other refusal is final. */
const mayPass = (error: unknown) => error instanceof ImportError && (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500);
const isOpen = (job: JobView) => OPEN_STATES.includes(job.state);

export function ImportScreen({ imports, places, manager, openPage, pollMs = POLL_MS, wait, putAway = deviceMemory() }: ImportScreenProps) {
  // undefined while the workspace's imports are being read; null when there's none to show.
  const [job, setJob] = useState<JobView | null | undefined>(undefined);
  /** The workspace's imports as last listed, for the ones that can be taken back. */
  const [all, setAll] = useState<readonly JobView[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  // Why the last check on the import failed, while checking goes on.
  const [lost, setLost] = useState<string | null>(null);
  const [uploading, setUploading] = useState<{ sent: number; total: number } | null>(null);
  const controller = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let live = true;
    imports.list().then(
      (found) => live && (setAll(found), setJob(shownJob(found, putAway.get()))),
      (error: unknown) => live && (setJob(null), setProblem(message(error))),
    );
    return () => {
      live = false;
      controller.current?.abort();
    };
  }, [imports]);

  // While the server reads or writes, look again every second, also after a check that failed on the way: the import
  // goes on at the server whether or not this screen hears from it.
  useEffect(() => {
    setLost(null);
    if (job == null || (job.state !== "reading" && job.state !== "writing")) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = () => {
      timer = setTimeout(() => {
        imports.get(job.id).then(
          (next) => live && (setLost(null), setJob(next)),
          (error: unknown) => {
            if (!live) return;
            if (mayPass(error)) (setLost(`${message(error).replace(/\.$/, "")}. Still checking.`), look());
            else (setLost(null), setProblem(message(error)));
          },
        );
      }, pollMs);
    };
    look();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [imports, job, pollMs]);

  const act = (work: () => Promise<JobView>) => async () => {
    setProblem(null);
    try {
      setJob(await work());
    } catch (error) {
      setProblem(message(error));
    }
  };

  /** Uploads the files to the job (resuming what the server holds), then asks it to read them. */
  const send = async (target: JobView, dropped: Dropped) => {
    const abort = new AbortController();
    controller.current = abort;
    setProblem(null);
    setJob(target);
    setUploading({ sent: 0, total: dropped.files.reduce((n, f) => n + f.file.size, 0) });
    try {
      await uploadFiles(
        imports,
        target.id,
        // Dropped and picked files are the browser's own File objects, so each is sent as it is.
        dropped.files.map((f) => ({ path: f.path, file: f.file as unknown as Blob })),
        { signal: abort.signal, onProgress: (sent, total) => setUploading({ sent, total }), ...(wait === undefined ? {} : { wait }) },
      );
      setJob(await imports.read(target.id));
    } catch (error) {
      if (!abort.signal.aborted) {
        setProblem(error instanceof ImportError && error.status === 409 && /files haven't arrived/.test(error.message) ? `Some files are still missing: ${error.message}. Drop the same export again to send them.` : message(error));
        imports.get(target.id).then(setJob, () => {});
      }
    } finally {
      controller.current = null;
      setUploading(null);
    }
  };

  /** The job as it is now, wherever it's held: the member may have gone on to something else while it was asked for. */
  const settle = (next: JobView) => {
    setAll((held) => held.map((j) => (j.id === next.id ? next : j)));
    setJob((shown) => (shown?.id === next.id ? next : shown));
  };
  const titleOf = (id: string) => places.find((p) => p.id === id)?.title;
  const cancel = (target: JobView) => async () => {
    controller.current?.abort();
    await act(() => imports.cancel(target.id))();
  };

  if (job === undefined) return <p className="empty">Loading imports…</p>;
  return (
    <section className="import-screen" aria-label="Import">
      <h1 ref={heading} tabIndex={-1}>
        Import
      </h1>
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      {lost === null ? null : (
        <p className="problem" role="alert">
          {lost}
        </p>
      )}
      {job === null ? (
        <>
          <NewImport
            places={places}
            onStart={async (to, dropped) => {
              setProblem(null);
              try {
                await send(await imports.create(to), dropped);
              } catch (error) {
                setProblem(message(error));
              }
            }}
          />
          <Earlier jobs={all.filter((j) => j.canTakeBack === true)} titleOf={titleOf} onOpen={(j) => (setProblem(null), setJob(j), heading.current?.focus())} />
        </>
      ) : (
        <JobPanel
          job={job}
          uploading={uploading}
          manager={manager}
          titleOf={titleOf}
          openPage={openPage}
          onResume={(dropped) => send(job, dropped)}
          onStart={(choices, beside) => act(() => imports.start(job.id, choices, beside))()}
          onCancel={cancel(job)}
          onLookBack={() => imports.lookBack(job.id)}
          onTakeBack={async () => {
            try {
              settle(await imports.takeBack(job.id));
            } catch (error) {
              // It may be done though its answer was lost, or someone else has done it: shown as it is now.
              await imports.get(job.id).then(settle, () => {});
              throw error;
            }
          }}
          onAgain={() => {
            // Only the member's latest is shown on its own, so only that one is put away.
            if (job.mine && (all.find((j) => j.mine)?.id === job.id || !all.some((j) => j.id === job.id))) putAway.set(job.id);
            setJob(null);
            setProblem(null);
            heading.current?.focus();
            imports.list().then(setAll, () => {});
          }}
        />
      )}
    </section>
  );
}

/** Drop a ZIP, a folder or files, or pick them. */
function DropZone({ onDropped, note }: { onDropped: (dropped: Dropped) => void; note: string }) {
  const [over, setOver] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const take = (dropped: Dropped) => {
    if (dropped.files.length === 0) setProblem("Nothing to import there: drop a ZIP, a folder or files.");
    else (setProblem(null), onDropped(dropped));
  };
  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setOver(false);
    // Entries must be taken while the event lasts; they're needed only to walk a folder.
    const entries = [...event.dataTransfer.items].map((item) => item.webkitGetAsEntry?.() ?? null).filter((entry) => entry !== null);
    const files = [...event.dataTransfer.files];
    const folder = entries.some((entry) => entry.isDirectory);
    void (folder ? walkDropped(entries as unknown as EntryLike[]) : Promise.resolve(pickedFiles(files))).then(take, (error: unknown) => setProblem(message(error)));
  };
  const onPick = (list: FileList | null) => {
    if (list !== null && list.length > 0) take(pickedFiles([...list]));
  };
  return (
    <div
      className={over ? "drop-zone over" : "drop-zone"}
      data-testid="import-drop"
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <p className="drop-title">Drop your export here: a ZIP, a folder or files.</p>
      <p>{note}</p>
      <label className="button">
        Choose a ZIP or files
        <input type="file" multiple onChange={(event) => onPick(event.target.files)} data-testid="import-files" />
      </label>{" "}
      <label className="button">
        Choose a folder
        <input type="file" {...{ webkitdirectory: "" }} onChange={(event) => onPick(event.target.files)} data-testid="import-folder" />
      </label>
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

const UPLOAD_NOTE = "The files are uploaded to read them, and deleted when the import ends.";

function NewImport({ places, onStart }: { places: readonly Place[]; onStart: (to: { destination: Destination; parentId?: string; sourceKey: string }, dropped: Dropped) => Promise<void> }) {
  const [destination, setDestination] = useState<Destination>("top");
  const [parentId, setParentId] = useState(places[0]?.id ?? "");
  const [dropped, setDropped] = useState<Dropped | null>(null);
  const [sourceKey, setSourceKey] = useState("");
  const [busy, setBusy] = useState(false);
  const ready = dropped !== null && sourceKey.trim() !== "" && (destination !== "page" || parentId !== "");
  const ignored = dropped === null ? null : ignoredLine(dropped.ignored);
  return (
    <>
      <p className="lead">Bring in pages and tables exported as Markdown, CSV or HTML. You'll see how they come across and confirm each table's columns before anything is added.</p>
      <fieldset className="import-destination">
        <legend>Where should the pages go?</legend>
        <label>
          <input type="radio" name="destination" checked={destination === "top"} onChange={() => setDestination("top")} /> At the top level of the workspace
        </label>
        <label>
          <input type="radio" name="destination" checked={destination === "private"} onChange={() => setDestination("private")} /> In my Private pages
        </label>
        <label>
          <input type="radio" name="destination" checked={destination === "page"} disabled={places.length === 0} onChange={() => setDestination("page")} /> Under a page
        </label>
        {destination === "page" ? (
          <select aria-label="Page to import under" value={parentId} onChange={(e) => setParentId(e.target.value)}>
            {places.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title === "" ? "Untitled" : p.title}
                {p.private ? " (Private)" : ""}
              </option>
            ))}
          </select>
        ) : null}
      </fieldset>
      {dropped === null ? (
        <DropZone
          note={UPLOAD_NOTE}
          onDropped={(d) => {
            setDropped(d);
            setSourceKey(sourceKeyOf(d.files.map((f) => f.path)));
          }}
        />
      ) : (
        <div className="import-picked" data-testid="import-picked">
          <p>
            {dropped.files.length === 1 ? dropped.files[0]!.path : `${dropped.files.length.toLocaleString("en-US")} files`}, {bytes(dropped.files.reduce((n, f) => n + f.file.size, 0))}
            {dropped.truncated ? ". There were more files than one import takes; the rest are left out." : ""}
          </p>
          {ignored === null ? null : <p className="note">Left out: {ignored}.</p>}
          <label>
            Name of this export{" "}
            <input value={sourceKey} maxLength={300} onChange={(e) => setSourceKey(e.target.value)} aria-describedby="source-key-note" />
          </label>
          <p className="note" id="source-key-note">
            Importing an export with the same name again is how a later version will update what this one adds.
          </p>
          <p>
            <button
              type="button" className="primary"
              disabled={!ready || busy}
              onClick={() => {
                setBusy(true);
                void onStart({ destination, ...(destination === "page" ? { parentId } : {}), sourceKey: sourceKey.trim() }, dropped).finally(() => setBusy(false));
              }}
            >
              Upload and read
            </button>{" "}
            <button type="button" className="link" onClick={() => setDropped(null)} disabled={busy}>
              Choose other files
            </button>
          </p>
        </div>
      )}
    </>
  );
}

type PanelProps = {
  job: JobView;
  uploading: { sent: number; total: number } | null;
  manager: boolean;
  titleOf: (id: string) => string | undefined;
  openPage: (id: string) => void;
  onResume: (dropped: Dropped) => Promise<void>;
  onStart: (choices: StartBody, beside: readonly string[]) => Promise<void>;
  onCancel: () => Promise<void>;
  onLookBack: () => Promise<Look>;
  onTakeBack: () => Promise<void>;
  onAgain: () => void;
};

function JobPanel({ job, uploading, manager, titleOf, openPage, onResume, onStart, onCancel, onLookBack, onTakeBack, onAgain }: PanelProps) {
  const canCancel = isOpen(job) && (job.mine || manager);
  const where = destinationLine(job, titleOf);
  const progress = job.state === "writing" && job.progress.batches !== null ? { max: job.progress.batches, value: job.progress.done } : uploading !== null ? { max: uploading.total, value: uploading.sent } : null;
  // Taken back while this was open: the button pressed is gone, so whoever pressed it is taken to what happened.
  const result = useRef<HTMLParagraphElement>(null);
  const before = useRef(job);
  useEffect(() => {
    if (before.current.id === job.id && before.current.takenBack == null && job.takenBack != null) result.current?.focus();
    before.current = job;
  }, [job]);
  return (
    <div className="import-job" data-state={job.state}>
      <p>
        <strong>{job.sourceKey}</strong>, {where}
        {job.mine ? "" : ", started by another member"}.
      </p>
      <p aria-live="polite" data-testid="import-progress">
        {uploading !== null ? `Uploading ${bytes(uploading.sent)} of ${bytes(uploading.total)}. Keep this tab open until the upload is done; after that, the import carries on without it.` : progressLine(job)}
      </p>
      {progress === null ? null : <progress max={Math.max(progress.max, 1)} value={progress.value} />}
      {job.problem === null || job.state === "done" || job.takenBack != null ? null : (
        <p className={job.state === "cancelled" ? "note" : "problem"} role={job.state === "failed" ? "alert" : undefined}>
          {job.problem}
        </p>
      )}

      {job.state === "uploading" && uploading === null && job.mine ? (
        <>
          <p>
            {job.files.count === 0 ? "No files have arrived yet." : `${bytes(job.files.received)} of ${bytes(job.files.bytes)} arrived.`} Drop or choose the same export to send the rest: what arrived already
            isn't sent again.
          </p>
          <DropZone note={UPLOAD_NOTE} onDropped={(d) => void onResume(d)} />
        </>
      ) : null}
      {job.state === "ready" && job.preview !== null ? job.mine ? <Preview job={job} onStart={onStart} /> : <p>Waiting for the member who started it to check it and start it.</p> : null}
      {job.takenBack != null ? (
        <section aria-label="Taken back">
          <p ref={result} tabIndex={-1} data-testid="import-taken-back">
            {takenLine(job.takenBack)}
          </p>
          <p className="note">To undo this, restore a page from the trash: what went with it comes back too. To add the pages again, import the same export. Pages that stayed or were restored aren't added twice.</p>
        </section>
      ) : job.state === "done" && job.result !== null ? (
        <Done job={job} openPage={openPage} />
      ) : null}
      {job.canTakeBack === true ? <TakeBack key={job.id} look={onLookBack} takeBack={onTakeBack} openPage={openPage} /> : null}

      <p>
        {canCancel ? (
          <button type="button" className="link danger" onClick={() => void onCancel()}>
            Cancel the import
          </button>
        ) : null}
        {isOpen(job) ? null : (
          <button type="button" onClick={onAgain}>
            Import another export
          </button>
        )}
      </p>
    </div>
  );
}

function Report({ report }: { report: CheckReport }) {
  const head = headline(report);
  return (
    <section className="check-report" aria-label="What we found">
      <h2>What we found</h2>
      {head.links === null ? null : <p className="links-line">{head.links}</p>}
      <p className="amount">{head.exact}</p>
      <p>Found {head.found}.</p>
      {groupsOf(report).map((group) => (
        <GroupView key={group.key} group={group} />
      ))}
    </section>
  );
}

function Preview({ job, onStart }: { job: JobView; onStart: (choices: StartBody, beside: readonly string[]) => Promise<void> }) {
  const preview = job.preview!;
  const [choices, setChoices] = useState<StartChoices>(() => initialChoices(preview.databases));
  const [beside, setBeside] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const ignored = ignoredLine(preview.ignored as Parameters<typeof ignoredLine>[0]);
  const set = (id: string, change: (c: StartChoices[string]) => StartChoices[string]) => setChoices((all) => ({ ...all, [id]: change(all[id]!) }));
  const reimport = preview.reimport;
  return (
    <>
      {preview.export === undefined ? null : (
        <section aria-label="Export from this product" data-testid="export-summary">
          {exportLines(preview.export).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </section>
      )}
      {reimport === undefined ? null : (
        <section aria-label="Imported before">
          <p data-testid="reimport-line">{reimportLine(reimport)}</p>
          {reimport.edited.length === 0 ? null : (
            <>
              <h2>Changed here and in the export</h2>
              <p>These pages were edited in the workspace since they were imported, so they're left as they are. You can import the export's version as a new page beside each.</p>
              <ul className="import-edited" aria-label="Changed here and in the export">
                {reimport.edited.map((e) => (
                  <li key={e.path}>
                    <label>
                      <input
                        type="checkbox"
                        checked={beside.includes(e.path)}
                        onChange={(event) => setBeside((all) => (event.target.checked ? [...all, e.path] : all.filter((p) => p !== e.path)))}
                      />{" "}
                      Import <strong>{e.title === "" ? e.path : e.title}</strong> again beside it
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
          <LeftList left={reimport.left} label="Kept as they are" />
        </section>
      )}
      {preview.check === undefined ? null : <Report report={preview.check} />}
      {ignored === null ? null : <p className="note">Not imported: {ignored}.</p>}
      {preview.databases.length === 0 ? null : (
        <section aria-label="Tables">
          <h2>Tables</h2>
          <p>Each table becomes a database. Check what kind of values each column holds: a column marked “check” may read better another way.</p>
          {preview.databases.map((d) => (
            <DatabaseChoices key={d.id} database={d} choice={choices[d.id]} onChange={(change) => set(d.id, change)} />
          ))}
        </section>
      )}
      <p>
        <button
          type="button" className="primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onStart(startBody(preview.databases, choices), beside).finally(() => setBusy(false));
          }}
        >
          Start the import
        </button>
      </p>
    </>
  );
}

/** What wasn't imported or updated, and why. Several entries may name one file (cells of one table). */
function LeftList({ left, label }: { left: readonly Left[]; label: string }) {
  if (left.length === 0) return null;
  return (
    <>
      <h2>{label}</h2>
      <ul className="import-left" aria-label={label}>
        {left.map((l, i) => (
          <li key={`${i}:${l.what}:${l.path}`}>
            {leftLabel(l.what)} <strong>{l.path}</strong>: {l.why}
          </li>
        ))}
      </ul>
    </>
  );
}

function DatabaseChoices({ database, choice, onChange }: { database: PreviewDatabase; choice: StartChoices[string] | undefined; onChange: (change: (c: StartChoices[string]) => StartChoices[string]) => void }) {
  const rows = `${database.rows.toLocaleString("en-US")} ${database.rows === 1 ? "row" : "rows"}`;
  if (database.refused !== null || choice === undefined)
    return (
      <section className="import-table refused" aria-label={database.name}>
        <h3>
          {database.name} <span className="note">({rows})</span>
        </h3>
        <p className="problem">This table won't be imported: {database.refused}.</p>
      </section>
    );
  const fixed = database.fixed === true;
  const folder = database.folder === true;
  const asPages = folder && choice.as === "pages";
  return (
    <section className="import-table" aria-label={database.name}>
      <h3>
        {database.name} <span className="note">({folder ? `a folder of ${database.rows.toLocaleString("en-US")} pages` : rows}, {database.path})</span>
      </h3>
      {folder ? (
        <fieldset className="import-as">
          <legend>Its pages share the same fields. Import it as</legend>
          {(["database", "pages"] as const).map((as) => (
            <label key={as}>
              <input type="radio" name={`as-${database.id}`} value={as} checked={(choice.as ?? "database") === as} disabled={fixed} onChange={() => onChange((c) => ({ ...c, as }))} />{" "}
              {as === "database" ? "a database: each page a row, its fields the columns" : "pages, each with its fields in a table at the top"}
            </label>
          ))}
        </fieldset>
      ) : null}
      {fixed ? <p className="note">Imported before: it stays {asPages ? "pages" : "a database"}, and the columns it had read as they did then.</p> : null}
      {asPages ? null : folder || fixed ? (
        <p className="note">Row titles: {folder ? "the pages' titles" : "as before"}.</p>
      ) : (
        <label>
          Row titles from{" "}
          <select value={choice.title === null ? "" : String(choice.title)} onChange={(e) => onChange((c) => ({ ...c, title: e.target.value === "" ? null : Number(e.target.value) }))}>
            <option value="">No column (rows have no title)</option>
            {database.columns.map((c) => (
              <option key={c.index} value={c.index}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {asPages ? null : (
        <table className="import-columns">
          <thead>
            <tr>
              <th>Column</th>
              <th>Reads as</th>
              <th>For example</th>
            </tr>
          </thead>
          <tbody>
            {database.columns.map((column) => {
              const chosen = choice.columns[column.index] ?? column.type;
              const title = !folder && choice.title === column.index;
              const written = column.written;
              return (
                <tr key={column.index} data-column={column.name}>
                  <td>
                    {column.name}
                    {written === undefined && needsLook(column) && !title && chosen === column.type ? <span className="tag">check</span> : null}
                    {column.note === undefined ? null : <span className="note"> {column.note}</span>}
                  </td>
                  <td>
                    {title ? (
                      <span className="note">Row titles</span>
                    ) : written !== undefined ? (
                      <span className="note">{TYPE_LABELS[written] ?? written} (as before)</span>
                    ) : (
                      <select aria-label={`${column.name} reads as`} value={chosen} onChange={(e) => onChange((c) => ({ ...c, columns: { ...c.columns, [column.index]: e.target.value } }))}>
                        {columnOptions(column).map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </td>
                  <td className="samples">
                    {(column.samples ?? []).map((s) => (
                      <span key={s} className="sample">
                        {s} {title || written !== undefined || chosen === column.type ? null : <>→ {sampleAs(column, chosen, s)}</>}
                      </span>
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Tells two imports of one export apart. */
const startedAt = (job: JobView) => new Date(job.createdAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** Imports that can still be taken back, once their result was put away, or another member's. */
function Earlier({ jobs, titleOf, onOpen }: { jobs: readonly JobView[]; titleOf: (id: string) => string | undefined; onOpen: (job: JobView) => void }) {
  if (jobs.length === 0) return null;
  return (
    <section aria-label="Earlier imports">
      <h2>Earlier imports</h2>
      <p className="note">For 30 days, an import can be taken back: what it added goes to the trash.</p>
      <ul className="import-earlier">
        {jobs.map((j) => (
          <li key={j.id}>
            <button type="button" className="link" aria-label={`${j.sourceKey}, ${startedAt(j)}`} onClick={() => onOpen(j)}>
              {j.sourceKey}
            </button>
            , {startedAt(j)}, {destinationLine(j, titleOf)}
            {j.mine ? "" : ", by another member"}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Take this import back (decision 0154): says what goes and what stays, then asks. */
function TakeBack({ look, takeBack, openPage }: { look: () => Promise<Look>; takeBack: () => Promise<void>; openPage: (id: string) => void }) {
  const [seen, setSeen] = useState<Look | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const live = useRef(true);
  const lines = useRef<HTMLDivElement>(null);
  const ask = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  // The button that was pressed is gone: whoever used it with a keyboard or screen reader is taken to what it says, and
  // back to it afterwards.
  useEffect(() => {
    if (seen !== null) {
      asked.current = true;
      lines.current?.focus();
    } else if (asked.current && !busy) {
      asked.current = false;
      ask.current?.focus();
    }
  }, [seen, busy]);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      // What it said may no longer hold, so it's looked at again before asking again.
      if (live.current) (setSeen(null), setProblem(message(error)));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const alert =
    problem === null ? null : (
      <p className="problem" role="alert">
        {problem}
      </p>
    );
  if (seen === null) {
    return (
      <>
        {alert}
        <p>
          <button
            ref={ask}
            type="button"
            className="link danger"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const found = await look();
                if (live.current) setSeen(found);
              })
            }
          >
            {busy ? "Checking…" : "Take this import back"}
          </button>
        </p>
      </>
    );
  }
  return (
    <section className="import-back" aria-labelledby="import-back-title">
      <h2 id="import-back-title">Take this import back?</h2>
      <div ref={lines} role="group" aria-labelledby="import-back-title" tabIndex={-1} data-testid="import-back-lines">
        {lookLines(seen).map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {seen.stays.length === 0 ? null : (
        <ul className="import-left" aria-label="What stays">
          {seen.stays.map((s) => (
            <li key={s.id}>
              <a
                href={`/p/${encodeURIComponent(s.id)}`}
                onClick={(e) => {
                  e.preventDefault();
                  openPage(s.id);
                }}
              >
                {s.title === "" ? "Untitled" : s.title}
              </a>
              : {whyLabel(s.why)}
            </li>
          ))}
          {seen.stayed > seen.stays.length ? <li>and {(seen.stayed - seen.stays.length).toLocaleString("en-US")} more</li> : null}
        </ul>
      )}
      {canGo(seen) ? <p className="note">Nothing is deleted for good: you can restore it from the trash. Any files it brought still count toward your storage while they're there.</p> : null}
      <p>
        {canGo(seen) ? (
          <button type="button" className="danger" disabled={busy} onClick={() => void run(takeBack)}>
            {busy ? "Moving to the trash…" : "Move to the trash"}
          </button>
        ) : null}{" "}
        <button type="button" className="link" disabled={busy} onClick={() => setSeen(null)}>
          {canGo(seen) ? "Keep the import" : "Close"}
        </button>
      </p>
    </section>
  );
}

function Done({ job, openPage }: { job: JobView; openPage: (id: string) => void }) {
  const result = job.result!;
  return (
    <section aria-label="Imported">
      <p data-testid="import-made">Added {madeLine(result.counts)}.</p>
      {updatedLine(result) === null ? null : <p data-testid="import-updated">{updatedLine(result)}</p>}
      {(result.top ?? []).length === 0 ? null : (
        <ul className="import-made">
          {result.top!.map((m) => (
            <li key={m.id}>
              <a
                href={`/p/${encodeURIComponent(m.id)}`}
                onClick={(e) => {
                  e.preventDefault();
                  openPage(m.id);
                }}
              >
                {m.title === "" ? "Untitled" : m.title}
              </a>
              {m.kind === "database" ? <span className="tag">Database</span> : null}
            </li>
          ))}
        </ul>
      )}
      <LeftList left={result.left} label="Not imported" />
    </section>
  );
}
