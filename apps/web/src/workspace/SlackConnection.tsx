import { useEffect, useState } from "react";
import type { SlackStatus } from "./api.ts";

/**
 * The workspace's connection to Slack, on the members screen (M5 PR 5; decision 0069), for owners and admins. Connecting
 * goes to Slack and back, and the server keeps the token; this only shows the team's name. It needs the network, so
 * nothing of it is kept on the device. A server with no Slack app shows nothing here.
 */
export type SlackOutcome = "connected" | "declined" | "failed";
export type SlackConnectionProps = {
  workspaceName: string;
  status: () => Promise<SlackStatus>;
  /** Slack's address to go to, to let the app in. */
  connectUrl: () => Promise<string>;
  disconnect: () => Promise<void>;
  /** How connecting went, just back from Slack. */
  outcome?: SlackOutcome | null;
  go?: (url: string) => void;
};

export const outcomeOf = (value: string | null): SlackOutcome | null => (value === "connected" || value === "declined" || value === "failed" ? value : null);

const day = (at: string) => new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" });

export function SlackConnection({ workspaceName, status, connectUrl, disconnect, outcome = null, go = (url) => location.assign(url) }: SlackConnectionProps) {
  const [slack, setSlack] = useState<SlackStatus | null>(null);
  const [returned, setReturned] = useState(outcome);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const failed = (what: string) => (e: unknown) =>
    setProblem((e as { status?: number }).status === 0 ? `${what} needs a connection. Try again once you're online.` : `${what} didn't work: ${(e as Error).message}`);
  useEffect(() => {
    let live = true;
    status().then(
      (now) => live && setSlack(now),
      (e: unknown) => live && failed("Seeing the Slack connection")(e),
    );
    return () => {
      live = false;
    };
    // Asked once, when the screen opens: `status` is made again on every render.
  }, []);

  const act = async (what: string, work: () => Promise<void>) => {
    setProblem(null);
    setReturned(null);
    setBusy(true);
    try {
      await work();
    } catch (e) {
      failed(what)(e);
    } finally {
      setBusy(false);
    }
  };
  const connect = () => act("Connecting Slack", async () => go(await connectUrl()));
  const stop = () =>
    act("Disconnecting Slack", async () => {
      await disconnect();
      setAsking(false);
      setSlack({ available: true, connection: null });
    });

  if (slack !== null && !slack.available) return null;
  const connection = slack?.connection ?? null;
  return (
    <section className="members slack" aria-labelledby="slack-heading">
      <h2 id="slack-heading">Slack</h2>
      {returned === "declined" ? <p role="status">Slack wasn't connected: the request was turned down there.</p> : null}
      {returned === "failed" ? (
        <p className="problem" role="alert">
          Slack wasn't connected. Try again, and finish in the same browser within 10 minutes.
        </p>
      ) : null}
      {returned === "connected" && connection !== null && !connection.broken ? <p role="status">Slack is connected.</p> : null}
      {slack === null ? null : connection === null ? (
        <>
          <p className="hint">
            People in {workspaceName} can get a direct message in Slack about mentions and replies they haven't read after 10 minutes. It says who wrote, the page's title and up to 300 characters of the text. Each
            person can turn it off.
          </p>
          <button type="button" disabled={busy} onClick={() => void connect()}>
            Connect Slack
          </button>
        </>
      ) : (
        <>
          {connection.broken ? (
            <p className="problem" role="alert">
              {connection.team} no longer lets this app send messages. Connect it again to go on.
            </p>
          ) : (
            <p>
              Connected to <strong>{connection.team}</strong> since {day(connection.connectedAt)}
              {connection.connectedBy === null ? "" : `, by ${connection.connectedBy}`}. People are found by the email address they sign in with here.
            </p>
          )}
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void connect()}>
              {connection.broken ? "Connect again" : "Connect another Slack team instead"}
            </button>
            <button type="button" className="link" disabled={busy} onClick={() => setAsking(true)}>
              Disconnect
            </button>
          </div>
        </>
      )}
      {asking ? (
        <div className="confirm" role="alertdialog" aria-label="Disconnect Slack">
          <p>Nobody in {workspaceName} gets messages in Slack from then on. Messages already sent stay in Slack.</p>
          <button type="button" className="danger" disabled={busy} onClick={() => void stop()}>
            Disconnect
          </button>
          <button type="button" className="link" onClick={() => setAsking(false)}>
            Cancel
          </button>
        </div>
      ) : null}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
