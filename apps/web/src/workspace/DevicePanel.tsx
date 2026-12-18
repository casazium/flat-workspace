import { useEffect, useState, type ReactNode } from "react";
import type { Device, DeviceState, Storage } from "../install/device.ts";

/**
 * The app on this device (M1b PR 1): the notice of a new version, the note that says how to install on an iPhone, and
 * the "This device" screen.
 */
/** What hasn't reached the server: how many changes to rows, what the first of them are, and the pages with unsent text. */
export type Waiting = { changes: number; list: string[]; pages: string[] };
export const waitingCount = (w: Waiting): number => w.changes + w.pages.length;

/**
 * Never reloads by itself: it waits in a corner, over the page rather than pushing it down, until the reader chooses.
 * The status is there from the start and says one thing once: a count in it would be read out at every change.
 */
export function UpdateNotice({ ready, waiting, onReload }: { ready: boolean; waiting: Waiting | null; onReload: () => void }) {
  const [reloading, setReloading] = useState(false);
  const count = waiting === null ? 0 : waitingCount(waiting);
  return (
    <div className={ready ? "update-notice" : "visually-hidden"}>
      <span role="status">{ready ? "A new version is ready." : ""}</span>
      {!ready ? null : (
        <>
          {count === 0 ? null : <span>{`${count === 1 ? "1 change is" : `${count} changes are`} waiting to be sent; ${count === 1 ? "it stays" : "they stay"} on this device and will be sent after.`}</span>}
          <button
            type="button"
            disabled={reloading}
            onClick={() => {
              setReloading(true);
              onReload();
            }}
          >
            {reloading ? "Reloading…" : "Reload"}
          </button>
        </>
      )}
    </div>
  );
}

const APART = "The app keeps its own copy, apart from Safari's: you may have to sign in there again, changes Safari hasn't sent yet stay in Safari, and links in emails open in Safari.";

export function InstallSteps({ onDismiss }: { onDismiss?: () => void }) {
  return (
    <div className="install-steps" role="note" aria-label="Add to your Home Screen">
      <p>
        To keep the workspace on your Home Screen, tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>.
      </p>
      <p>{APART}</p>
      {onDismiss === undefined ? null : (
        <button type="button" className="link" onClick={onDismiss}>
          Don't show this again
        </button>
      )}
    </div>
  );
}

const MB = 1_000_000;
export const sizeWords = (bytes: number): string => (bytes < MB ? "Less than 1 MB" : `About ${bytes < 1_000 * MB ? `${Math.round(bytes / MB)} MB` : `${(bytes / MB / 1_000).toFixed(1)} GB`}`);

export function DevicePanel({ device, state, waiting, offline }: { device: Device; state: DeviceState; waiting: Waiting | null; offline: boolean }) {
  const [storage, setStorage] = useState<Storage | null>(null);
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    let live = true;
    void device.storage().then((found) => {
      if (live) setStorage(found);
    });
    return () => {
      live = false;
    };
  }, [device]);
  const keep = async () => {
    const granted = await device.keep();
    setRefused(!granted);
    setStorage(await device.storage());
  };
  return (
    <section className="device" aria-label="This device">
      <h1>This device</h1>
      <p>A copy of what you can see is kept here, so the workspace opens without a connection.</p>

      <h2>Waiting to be sent</h2>
      <WaitingList waiting={waiting} offline={offline} />

      <h2>Storage</h2>
      {storage === null ? null : (
        <>
          <p>{storage.usage === null ? "This browser doesn't say how much is kept." : `${sizeWords(storage.usage)} is kept here.`}</p>
          {storage.persisted === true ? (
            <p>The browser will keep it until you remove it.</p>
          ) : (
            <>
              <p>The browser may clear it by itself, when space runs low or after a while without a visit. Anything already sent is safe on the server and comes back.</p>
              {storage.persisted === null ? null : (
                <button type="button" onClick={() => void keep()}>
                  Ask the browser to keep it
                </button>
              )}
              {refused ? <p role="status">The browser didn't agree. Browsers usually do once the app is installed or used often.</p> : null}
            </>
          )}
        </>
      )}

      <h2>The app</h2>
      {device.installed ? <p>You're using the installed app.</p> : state.install === null ? <p>You're using the workspace in a browser.</p> : null}
      {state.install === "button" ? (
        <button type="button" onClick={() => void device.install()}>
          Install the app
        </button>
      ) : state.install === "steps" ? (
        <InstallSteps />
      ) : null}
      {device.version === null ? null : <p className="hint">Version {device.version}</p>}
    </section>
  );
}

function WaitingList({ waiting, offline }: { waiting: Waiting | null; offline: boolean }): ReactNode {
  if (waiting === null) return <p>Looking…</p>;
  if (waitingCount(waiting) === 0) return <p>Nothing: every change you made here has reached the server.</p>;
  const more = waiting.changes - waiting.list.length;
  return (
    <>
      <p>{offline ? "These are sent once there is a connection. Don't sign out or clear the browser's data before then." : "These are being sent. Don't sign out or clear the browser's data before they are."}</p>
      <ul>
        {waiting.pages.map((title, i) => (
          <li key={`p${i}`}>Text written on {title === "a page" ? title : `“${title}”`}. It's sent while the page is open.</li>
        ))}
        {waiting.list.map((what, i) => (
          <li key={i}>{what}</li>
        ))}
        {more > 0 ? <li>and {more} more</li> : null}
      </ul>
    </>
  );
}
