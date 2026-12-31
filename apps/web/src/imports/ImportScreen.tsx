import type { Dropped } from "@workspace/import/screen";
import { useCallback, useEffect, useRef, useState } from "react";
import { After } from "./After.tsx";
import { Files, Resume, Where, type Picked, type Place } from "./Bring.tsx";
import { useChoices } from "./choices.tsx";
import { ImportError, OPEN_STATES, uploadFiles, type Imports, type JobView } from "./client.ts";
import { Found } from "./Found.tsx";
import { bytes, destinationLine, messageOf, pastLine, progressLine, saidLine, startBody, takenLine, toDecide } from "./model.ts";
import { entryOf, shownStep, stepName, STEPS, stepOf, type Entry, type Step, type To } from "./steps.ts";
import { Tables } from "./Tables.tsx";
import { TakeBack } from "./TakeBack.tsx";

export type { Place } from "./Bring.tsx";

/**
 * The import screen (docs/design/guided-import.md, part 3; decisions 0062 and 0198), one thing to do at a time: where
 * the pages go, the files, what was found in them, the tables with something to decide, the move, and what to look at
 * afterwards. The server holds the import, so once the files are uploaded nothing is lost with the tab: coming back
 * shows it at the step it's at. Back and Forward go between steps; one that's over says so.
 */
export type ImportScreenProps = {
  imports: Imports;
  places: readonly Place[];
  /** Owners and admins may cancel another member's import, and invite people. */
  manager: boolean;
  openPage: (id: string) => void;
  /** Opens the screen where people are invited. */
  invite: () => void;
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
/** A check worth making again: the server couldn't be reached, was busy or had a problem. Any other refusal is final. */
const mayPass = (error: unknown) => error instanceof ImportError && (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500);
const sizeOf = (dropped: Dropped) => dropped.files.reduce((n, f) => n + f.file.size, 0);
const isOpen = (job: JobView) => OPEN_STATES.includes(job.state);
/** Trying it out comes first: a first import is rarely the last, and nobody else sees it. */
const FIRST: To = { destination: "private" };

export function ImportScreen({ imports, places, manager, openPage, invite, pollMs = POLL_MS, wait, putAway = deviceMemory() }: ImportScreenProps) {
  // undefined while the workspace's imports are being read; null when there's none to show.
  const [job, setJob] = useState<JobView | null | undefined>(undefined);
  /** The workspace's imports as last listed, for the ones that can be taken back. */
  const [all, setAll] = useState<readonly JobView[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  // Why the last check on the import failed, while checking goes on.
  const [lost, setLost] = useState<string | null>(null);
  const [uploading, setUploading] = useState<{ sent: number; total: number } | null>(null);
  const [starting, setStarting] = useState(false);
  /** The step the browser's history asks for; null shows where the import is. */
  const [asked, setAsked] = useState<Step | null>(null);
  const [chosenTo, setTo] = useState<To>(FIRST);
  const [picked, setPicked] = useState<Picked | null>(null);
  const controller = useRef<AbortController | null>(null);
  const root = useRef<HTMLElement>(null);
  /** Whether the import shown was opened from the list of earlier ones, so Back leads there. */
  const opened = useRef(false);
  const listed = useRef(all);
  listed.current = all;
  // A page chosen and since deleted isn't somewhere to go.
  const to = chosenTo.destination === "page" && !places.some((p) => p.id === chosenTo.parentId) ? FIRST : chosenTo;

  useEffect(() => {
    let live = true;
    const show = (found: JobView | null) => {
      // Opened again at a step, by a reload or by Back from a page: that step, where the import still has it.
      const entry = entryOf(history.state);
      if (entry?.importTo !== undefined) setTo(entry.importTo);
      const same = entry !== null && entry.importJob === (found?.id ?? null);
      setAsked(same && !shownStep(found, entry.importStep).past ? entry.importStep : null);
      setJob(found);
    };
    imports.list().then(
      (found) => live && (setAll(found), show(shownJob(found, putAway.get()))),
      (error: unknown) => live && (show(null), setProblem(messageOf(error))),
    );
    const onPop = (event: PopStateEvent) => {
      const entry = entryOf(event.state);
      setProblem(null);
      setAsked(entry?.importStep ?? null);
      if (entry === null) return;
      if (opened.current && entry.importJob === null) {
        // Back to the list it was opened from.
        opened.current = false;
        setJob(null);
      } else if (entry.importFrom === "where" && entry.importStep === "look") {
        // Forward again, to the one that was opened.
        const found = listed.current.find((j) => j.id === entry.importJob);
        if (found !== undefined) open(found);
      }
    };
    addEventListener("popstate", onPop);
    return () => {
      live = false;
      removeEventListener("popstate", onPop);
      controller.current?.abort();
    };
  }, [imports]);

  // Its answer not here yet, an import being made is at its files whatever Back says: nothing else can be chosen for it.
  const making = job === null && uploading !== null;
  const shown = job === undefined ? null : making ? { step: "files" as const, past: false } : shownStep(job, asked);
  const jobId = job?.id ?? null;
  const entry = (importStep: Step, from?: Step): Entry => ({ importStep, importJob: jobId, ...(job == null ? { importTo: to } : {}), ...(from === undefined ? {} : { importFrom: from }) });

  // What this entry of the history shows, kept with it, so coming back to it shows the same.
  const step = shown?.step ?? null;
  const past = shown?.past ?? false;
  useEffect(() => {
    if (step === null || past) return;
    const from = entryOf(history.state)?.importFrom;
    history.replaceState(entry(step, from), "");
  }, [step, past, jobId, to.destination, to.parentId]);
  // Asked for the step the import is at, or for one it isn't at yet: from here on it's followed as it moves.
  const following = job != null && asked !== null && !past && step === stepOf(job);
  useEffect(() => {
    if (following) setAsked(null);
  }, [following]);

  /** Goes on to a step by a button: Back then comes back from it. */
  const go = (next: Step) => {
    if (step === next && !past) return;
    setProblem(null);
    history.pushState(entry(next, step ?? undefined), "");
    setAsked(next);
  };
  /** An earlier import, shown from the list. */
  const open = (earlier: JobView) => {
    opened.current = true;
    setProblem(null);
    setAsked(null);
    setJob(earlier);
  };
  /** Back by a button on the screen: the browser's own Back where that's the same thing, so the two don't pile up. */
  const back = (previous: Step) => (entryOf(history.state)?.importFrom === previous ? history.back() : go(previous));

  // A new step is read from its top, and whoever uses a keyboard or a screen reader is taken to its name: what they
  // pressed is gone. Not on opening the screen, nor while they're somewhere else on the page.
  const focusHeading = useCallback(() => root.current?.querySelector<HTMLElement>("[data-heading]")?.focus(), []);
  const at = shown === null ? null : `${jobId === null ? "" : "import"}:${step ?? "none"}:${past}`;
  // An import taken back takes them to what it says went (Ended).
  const takenBack = job?.takenBack != null;
  const was = useRef(at);
  useEffect(() => {
    if (was.current !== null && at !== was.current && !takenBack) {
      const active = document.activeElement;
      if (active === null || active === document.body || root.current?.contains(active) === true) focusHeading();
    }
    was.current = at;
  }, [at]);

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
            if (mayPass(error)) (setLost(`${messageOf(error).replace(/\.$/, "")}. Still checking.`), look());
            else (setLost(null), setProblem(messageOf(error)));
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

  /** Uploads the files to the job (resuming what the server holds), then asks it to read them. */
  const send = async (target: JobView, dropped: Dropped) => {
    const abort = new AbortController();
    controller.current = abort;
    setProblem(null);
    setJob(target);
    setAsked(null);
    setUploading({ sent: 0, total: sizeOf(dropped) });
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
        setProblem(error instanceof ImportError && error.status === 409 && /files haven't arrived/.test(error.message) ? `Some files are still missing: ${error.message}. Drop the same export again to send them.` : messageOf(error));
        imports.get(target.id).then(setJob, () => {});
      }
    } finally {
      controller.current = null;
      setUploading(null);
    }
  };

  const upload = async (picking: Picked) => {
    setProblem(null);
    setUploading({ sent: 0, total: sizeOf(picking.dropped) });
    try {
      await send(await imports.create({ ...to, sourceKey: picking.sourceKey }), picking.dropped);
      setPicked(null);
    } catch (error) {
      setUploading(null);
      setAsked("files");
      setProblem(messageOf(error));
    }
  };
  const start = async (target: JobView) => {
    setProblem(null);
    setStarting(true);
    try {
      const next = await imports.start(target.id, startBody(target.preview!.databases, choices.choices), choices.beside);
      setAsked(null);
      setJob(next);
    } catch (error) {
      setProblem(messageOf(error));
      // It may have started though the answer was lost, or been started or cancelled elsewhere: where it is says more.
      if (await movedOn(target.id)) setProblem(null);
    } finally {
      setStarting(false);
    }
  };
  const cancel = async (target: JobView) => {
    controller.current?.abort();
    setProblem(null);
    try {
      const next = await imports.cancel(target.id);
      setAsked(null);
      setJob(next);
    } catch (error) {
      setProblem(messageOf(error));
      await movedOn(target.id);
    }
  };
  /** The job as it is now, wherever it's held: the member may have gone on to something else while it was asked for. */
  const settle = (next: JobView) => {
    setAll((held) => held.map((j) => (j.id === next.id ? next : j)));
    setJob((held) => (held?.id === next.id ? next : held));
  };
  /** Asks where an import is after something about it was refused or lost; if it's no longer waiting here, shows that. */
  const movedOn = async (id: string): Promise<boolean> => {
    const next = await imports.get(id).catch(() => null);
    if (next === null) return false;
    settle(next);
    if (next.state === "ready") return false;
    setAsked(null);
    return true;
  };
  const choices = useChoices(imports, job ?? null, (id) => void movedOn(id));
  const takeBack = async (target: JobView) => {
    try {
      settle(await imports.takeBack(target.id));
    } catch (error) {
      // It may be done though its answer was lost, or someone else has done it: shown as it is now.
      await imports.get(target.id).then(settle, () => {});
      throw error;
    }
  };
  /** Puts the import shown away, for another one. */
  const again = (target: JobView, next: To = FIRST) => {
    // Only the member's latest is shown on its own, so only that one is put away.
    if (target.mine && (all.find((j) => j.mine)?.id === target.id || !all.some((j) => j.id === target.id))) putAway.set(target.id);
    opened.current = false;
    setJob(null);
    setAsked(null);
    setPicked(null);
    setTo(next);
    setProblem(null);
    imports.list().then(setAll, () => {});
  };

  const titleOf = (id: string) => places.find((p) => p.id === id)?.title;
  if (job === undefined || shown === null) return <p className="empty">Loading imports…</p>;

  const canCancel = job !== null && isOpen(job) && (job.mine || manager);
  const cancelButton = !canCancel ? null : (
    <button type="button" className="link danger" onClick={() => void cancel(job)}>
      Cancel the import
    </button>
  );
  const startButton = (label: string) => (
    <button type="button" className="primary" disabled={starting} onClick={() => void start(job!)}>
      {label}
    </button>
  );
  const about =
    job === null ? null : (
      <p>
        <strong>{job.sourceKey}</strong>, {destinationLine(job, titleOf)}
        {job.mine ? "" : ", started by another member"}.
      </p>
    );

  let body;
  if (job === null) {
    body = making ? (
      <Uploading {...uploading} />
    ) : step === "files" ? (
        <>
          <p className="note">These pages go {destinationLine({ destination: to.destination, parentId: to.parentId ?? null }, titleOf)}.</p>
          <Files picked={picked} onPick={setPicked} onStart={(p) => void upload(p)} onBack={() => back("where")} />
        </>
      ) : (
        <>
          <Where to={to} places={places} onChange={setTo} onNext={() => go("files")} />
          <Earlier jobs={all.filter((j) => j.canTakeBack === true)} titleOf={titleOf} onOpen={(j) => {
              history.pushState({ importStep: "look", importJob: j.id, importFrom: "where" } satisfies Entry, "");
              open(j);
            }} />
        </>
      );
  } else if (past) {
    body = (
      <>
        <p data-testid="import-past">{pastLine(job, destinationLine(job, titleOf), uploading !== null)}</p>
        <p className="import-actions">
          <button type="button" className="primary" onClick={() => go(stepOf(job)!)}>
            Go to “{stepName(stepOf(job)!)}”
          </button>
          {cancelButton}
        </p>
      </>
    );
  } else if (step === "files") {
    body = (
      <>
        {about}
        {uploading !== null ? (
          <Uploading {...uploading} />
        ) : (
          <Resume arrived={job.files.count === 0 ? "No files have arrived yet." : `${bytes(job.files.received)} of ${bytes(job.files.bytes)} arrived.`} onResume={(d) => void send(job, d)} />
        )}
        <p>{cancelButton}</p>
      </>
    );
  } else if (step === "found") {
    const preview = job.state === "ready" ? job.preview : null;
    const taken = preview?.databases.filter((d) => d.refused === null) ?? [];
    const deciding = taken.some(toDecide);
    body = (
      <>
        {about}
        {preview === null ? (
          <Progress line={`${progressLine(job)} You can close this and come back.`} />
        ) : (
          <>
            <Found preview={preview} where={destinationLine(job, titleOf)} beside={choices.beside} onBeside={choices.setBeside} />
            {choices.note}
          </>
        )}
        <p className="import-actions">
          {preview === null ? null : deciding ? (
            <button type="button" className="primary" onClick={() => go("tables")}>
              Next: your tables
            </button>
          ) : (
            startButton("Start the import")
          )}
          {deciding || taken.length === 0 ? null : (
            <button type="button" className="link" onClick={() => go("tables")}>
              See how your tables will read
            </button>
          )}
          {cancelButton}
        </p>
      </>
    );
  } else if (step === "tables") {
    body = (
      <>
        <Tables databases={job.preview!.databases} choices={choices.choices} onChange={choices.set} />
        {choices.note}
        <p className="import-actions">
          {startButton("Looks right, start the import")}
          <button type="button" className="link" onClick={() => back("found")}>
            Back
          </button>
          {cancelButton}
        </p>
      </>
    );
  } else if (step === "moving") {
    body = (
      <>
        {about}
        <Moving job={job} />
        <p>You can close this and come back: it carries on without this tab.</p>
        <p>{cancelButton}</p>
      </>
    );
  } else {
    body = <Ended job={job} about={about} places={places} manager={manager} openPage={openPage} invite={invite} look={() => imports.lookBack(job.id)} takeBack={() => takeBack(job)} cancel={cancelButton} again={(next) => again(job, next)} />;
  }

  return (
    <section className="import-screen" aria-label="Import" ref={root} data-step={step ?? "none"} data-state={job?.state}>
      <h1 {...(step === null ? { tabIndex: -1, "data-heading": true } : {})}>Import</h1>
      {step === null ? null : (
        <>
          <StepLine step={step} />
          <h2 tabIndex={-1} data-heading>
            {stepName(step)}
          </h2>
        </>
      )}
      <p className="visually-hidden" role="status">
        {job === null || uploading !== null ? "" : saidLine(job)}
      </p>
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
      {body}
    </section>
  );
}

/** Every step, and which one this is. On a phone, only this one's name shows. */
function StepLine({ step }: { step: Step }) {
  const at = STEPS.findIndex(([key]) => key === step);
  return (
    <ol className="import-steps" aria-label="Steps">
      {STEPS.map(([key, name], i) => (
        <li key={key} className={i < at ? "over" : i === at ? "now" : ""} {...(i === at ? { "aria-current": "step" as const } : {})}>
          <span className="step-number" aria-hidden="true">
            {i + 1}
          </span>
          <span className="step-name">{name}</span>
        </li>
      ))}
    </ol>
  );
}

/** How far something is. Not read out as it counts: every second would be a new sentence. */
function Progress({ line, max, value }: { line: string; max?: number; value?: number }) {
  return (
    <>
      <p data-testid="import-progress">{line}</p>
      <progress aria-label="Progress" {...(max === undefined ? {} : { max: Math.max(max, 1), value: value ?? 0 })} />
    </>
  );
}

const Uploading = ({ sent, total }: { sent: number; total: number }) => (
  <Progress line={`Uploading ${bytes(sent)} of ${bytes(total)}. Keep this tab open until the upload is done; after that, the import carries on without it.`} max={total} value={sent} />
);

const Moving = ({ job }: { job: JobView }) => (job.progress.batches === null ? <Progress line={progressLine(job)} /> : <Progress line={progressLine(job)} max={job.progress.batches} value={job.progress.done} />);

type EndedProps = {
  job: JobView;
  about: React.ReactNode;
  places: readonly Place[];
  manager: boolean;
  openPage: (id: string) => void;
  invite: () => void;
  look: Parameters<typeof TakeBack>[0]["look"];
  takeBack: () => Promise<void>;
  cancel: React.ReactNode;
  again: (to?: To) => void;
};

/** An import that's done, stopped, or taken back; or another member's, however far it is. */
function Ended({ job, about, places, manager, openPage, invite, look, takeBack, cancel, again }: EndedProps) {
  // Taken back while this was open: the button pressed is gone, so whoever pressed it is taken to what happened.
  const result = useRef<HTMLParagraphElement>(null);
  const before = useRef(job);
  useEffect(() => {
    if (before.current.id === job.id && before.current.takenBack == null && job.takenBack != null) result.current?.focus();
    before.current = job;
  }, [job]);
  // A page in the trash, or one this member can't see any more, isn't among the places: then neither is said.
  const under = job.destination === "page" ? places.find((p) => p.id === job.parentId) : undefined;
  const inPrivate = job.destination === "private" || under?.private === true;
  const forTeam = job.destination === "top" || under?.private === false;
  const taken = job.takenBack != null;
  const done = job.state === "done" && !taken;
  return (
    <>
      {about}
      {done ? null : job.state === "writing" ? <Moving job={job} /> : <p data-testid="import-progress">{progressLine(job)}</p>}
      {job.problem === null || job.state === "done" || taken ? null : (
        <p className={job.state === "cancelled" ? "note" : "problem"} role={job.state === "failed" ? "alert" : undefined}>
          {job.problem}
        </p>
      )}
      {job.state === "ready" ? <p>Waiting for the member who started it to check it and start it.</p> : null}
      {taken ? (
        <section aria-label="Taken back">
          <p ref={result} tabIndex={-1} data-testid="import-taken-back">
            {takenLine(job.takenBack!)}
          </p>
          <p className="note">To undo this, restore a page from the trash: what went with it comes back too. To add the pages again, import the same export. Pages that stayed or were restored aren't added twice.</p>
          {job.mine && inPrivate ? (
            <p>
              <button type="button" className="primary" onClick={() => again({ destination: "top" })}>
                Import it for the team
              </button>
            </p>
          ) : null}
        </section>
      ) : done && job.result !== null ? (
        <After job={job} openPage={openPage} />
      ) : null}
      {done && job.mine && forTeam && manager ? (
        <p>
          The team can see it now.{" "}
          <button type="button" className="primary" onClick={invite}>
            Invite people
          </button>
        </p>
      ) : null}
      {done && job.mine && inPrivate && job.canTakeBack === true ? (
        <p>Happy with it? Take this one back and import it for the team. You'll need to drop the files again, as they're deleted when an import ends.</p>
      ) : null}
      {job.canTakeBack === true ? <TakeBack key={job.id} look={look} takeBack={takeBack} openPage={openPage} /> : null}
      <p>
        {cancel}
        {isOpen(job) ? null : (
          <button type="button" onClick={() => again()}>
            Import another export
          </button>
        )}
      </p>
    </>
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
