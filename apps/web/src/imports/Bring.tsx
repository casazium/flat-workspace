import { pickedFiles, walkDropped, type Dropped, type EntryLike } from "@workspace/import/screen";
import { useState, type DragEvent } from "react";
import { ignoredLine } from "../check/model.ts";
import type { To } from "./steps.ts";
import { bytes, messageOf, sourceKeyOf } from "./model.ts";

/** The first two steps, before there is an import: where the pages go, and the files. */

/** A page the member may put the import under. */
export type Place = { id: string; title: string; private: boolean };

/** Where the pages go. Asked first, since the server uses it to find what an earlier import brought. */
export function Where({ to, places, onChange, onNext }: { to: To; places: readonly Place[]; onChange: (to: To) => void; onNext: () => void }) {
  const mine = to.destination === "private" || (to.destination === "page" && places.find((p) => p.id === to.parentId)?.private === true);
  const under = places.filter((p) => p.private === mine);
  const audience = (label: string, note: string, forMe: boolean) => (
    <label className="import-audience">
      <input type="radio" name="audience" checked={mine === forMe} onChange={() => onChange({ destination: forMe ? "private" : "top" })} />
      <span>
        <strong>{label}</strong>
        <span className="note">{note}</span>
      </span>
    </label>
  );
  return (
    <>
      <p className="lead">Bring in pages and tables saved as Markdown, CSV or HTML. You'll see how they come across before anything is added, and you can take an import back.</p>
      <fieldset className="import-destination">
        <legend>Who are these pages for?</legend>
        {audience("Just me, to try it", "They go to your Private pages. Only you can see them.", true)}
        {audience("The team", "Every member of the workspace can see them, as soon as they arrive.", false)}
      </fieldset>
      {under.length === 0 ? null : (
        <p className="import-under">
          <label>
            Put them{" "}
            <select value={to.parentId ?? ""} onChange={(e) => onChange(e.target.value === "" ? { destination: mine ? "private" : "top" } : { destination: "page", parentId: e.target.value })}>
              <option value="">{mine ? "at the top of my Private pages" : "at the top level of the workspace"}</option>
              {under.map((p) => (
                <option key={p.id} value={p.id}>
                  under {p.title === "" ? "Untitled" : p.title}
                </option>
              ))}
            </select>
          </label>
        </p>
      )}
      <p>
        <button type="button" className="primary" onClick={onNext}>
          Next: your files
        </button>
      </p>
    </>
  );
}

const UPLOAD_NOTE = "The files are uploaded to read them, and deleted when the import ends.";

export type Picked = { dropped: Dropped; sourceKey: string };

/** The files, and the name a later import of them is matched by. */
export function Files({ picked, onPick, onStart, onBack }: { picked: Picked | null; onPick: (picked: Picked | null) => void; onStart: (picked: Picked) => void; onBack: () => void }) {
  const back = (
    <button type="button" className="link" onClick={onBack}>
      Back
    </button>
  );
  if (picked === null) {
    return (
      <>
        <DropZone note={UPLOAD_NOTE} onDropped={(dropped) => onPick({ dropped, sourceKey: sourceKeyOf(dropped.files.map((f) => f.path)) })} />
        <section aria-label="Getting your files" className="import-help">
          <h3>Getting your files out</h3>
          <p>In the tool you use now, look for Export, often in its settings. Choose Markdown and CSV, with files included. If your notes are already a folder on this device, choose that folder.</p>
          <p>
            Not sure?{" "}
            <a href="/check/" target="_blank" rel="noopener">
              Check it first, without uploading
            </a>{" "}
            (opens in a new tab).
          </p>
        </section>
        <p>{back}</p>
      </>
    );
  }
  const { dropped, sourceKey } = picked;
  const ignored = ignoredLine(dropped.ignored);
  return (
    <div className="import-picked" data-testid="import-picked">
      <p>
        {dropped.files.length === 1 ? dropped.files[0]!.path : `${dropped.files.length.toLocaleString("en-US")} files`}, {bytes(dropped.files.reduce((n, f) => n + f.file.size, 0))}
        {dropped.truncated ? ". There were more files than one import takes; the rest are left out." : ""}
      </p>
      {ignored === null ? null : <p className="note">Left out: {ignored}.</p>}
      <label>
        Name of this export{" "}
        <input value={sourceKey} maxLength={300} onChange={(e) => onPick({ dropped, sourceKey: e.target.value })} aria-describedby="source-key-note" />
      </label>
      <p className="note" id="source-key-note">
        Import a later version under the same name, and it updates what this one adds.
      </p>
      <p className="import-actions">
        <button
          type="button"
          className="primary"
          disabled={sourceKey.trim() === ""}
          onClick={() => onStart({ dropped, sourceKey: sourceKey.trim() })}
        >
          Upload and read
        </button>
        <button type="button" className="link" onClick={() => onPick(null)}>
          Choose other files
        </button>
        {back}
      </p>
    </div>
  );
}

/** For an upload that stopped part way: the same files again send only the rest. */
export function Resume({ arrived, onResume }: { arrived: string; onResume: (dropped: Dropped) => void }) {
  return (
    <>
      <p>{arrived} Drop or choose the same export to send the rest: what arrived already isn't sent again.</p>
      <DropZone note={UPLOAD_NOTE} onDropped={onResume} />
    </>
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
    void (folder ? walkDropped(entries as unknown as EntryLike[]) : Promise.resolve(pickedFiles(files))).then(take, (error: unknown) => setProblem(messageOf(error)));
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
