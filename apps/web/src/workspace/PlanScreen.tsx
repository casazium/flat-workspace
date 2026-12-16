import { useEffect, useState } from "react";
import type { PlanOver, PlanView } from "./api.ts";

/**
 * The plan screen (M7 PR 1; docs/design/m7-beta.md, "Plans and their limits"; decision 0088), for owners and admins:
 * the workspace's plan, what it allows and what the workspace uses, and what it's over with how to fix it. Buying
 * comes with Stripe (M7 PR 2); until then a plan is changed by us. It needs the network: nothing of it is kept on the
 * device.
 */
export type PlanScreenProps = {
  workspaceName: string;
  plan: () => Promise<PlanView>;
};

/** Bytes as the person reads them, in the largest unit that leaves at least one. */
export function bytesText(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${units[unit]}`;
}

/** A date as the person reads it, with no time. Days are UTC's, as the server counts them. */
export const dayText = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/**
 * The last day a comp covers. It ends at an instant, often midnight UTC (`admin plan --comped-until 2028-02-03`), from
 * which the workspace is on Free: so the day before is the last free one.
 */
export const lastCompDay = (compedUntil: string) => dayText(new Date(new Date(compedUntil).getTime() - 1).toISOString());

/** What a limit passed means, and how it's fixed. */
export function overText(over: PlanOver, view: Pick<PlanView, "name" | "limits" | "usage">): string {
  switch (over) {
    case "members":
      return `${view.usage.members} members is more than ${view.name}'s ${view.limits.memberCap ?? "cap"}. Nobody is removed, but nobody else can join as a member until there are fewer, or the plan changes. Guests can still join.`;
    case "fair_use":
      return `${view.usage.members} members is more than ${view.name}'s fair use${view.limits.fairUseMembers === null ? "" : ` of ${view.limits.fairUseMembers}`}: a workspace this size moves to Business. Nothing stops meanwhile.`;
    case "storage":
      return `The workspace stores ${bytesText(view.usage.storageBytes)}, more than ${view.name}'s ${bytesText(view.limits.storageBytes)}. Nothing is deleted, but uploads and imports are refused until files are removed or the plan changes.`;
    case "ai":
      return `${view.name} has no managed AI, so AI has stopped. An admin can set the workspace's own key or endpoint on the AI screen, or the plan can change.`;
  }
}

export function PlanScreen({ workspaceName, plan }: PlanScreenProps) {
  const [view, setView] = useState<PlanView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    plan().then(
      (v) => live && setView(v),
      (e: unknown) => live && setProblem((e as { status?: number }).status === 0 ? "Seeing the plan needs a connection. Try again once you're online." : `Seeing the plan didn't work: ${(e as Error).message}`),
    );
    return () => {
      live = false;
    };
    // Asked once, when the screen opens: `plan` is made again on every render.
  }, []);

  if (view === null) {
    return (
      <section className="members plan" aria-labelledby="plan-heading">
        <h1 id="plan-heading">Billing for {workspaceName}</h1>
        {problem === null ? <p className="hint">Loading…</p> : <p className="problem" role="alert">{problem}</p>}
      </section>
    );
  }
  const { limits, usage } = view;
  const members = limits.memberCap === null ? (limits.fairUseMembers === null ? `${usage.members}, with no limit` : `${usage.members}, with fair use to ${limits.fairUseMembers}`) : `${usage.members} of ${limits.memberCap}`;
  return (
    <section className="members plan" aria-labelledby="plan-heading">
      <h1 id="plan-heading">Billing for {workspaceName}</h1>
      <p>
        {workspaceName} is on <strong>{view.name}</strong>
        {view.compedUntil === null ? "." : `, free through ${lastCompDay(view.compedUntil)}. After that it moves to Free, with nothing deleted.`}
      </p>
      {view.over.length === 0 ? null : (
        <ul className="problem" aria-label="Over the plan's limits">
          {view.over.map((o) => (
            <li key={o}>{overText(o, view)}</li>
          ))}
        </ul>
      )}
      <dl>
        <dt>Members</dt>
        <dd>
          {members}
          {view.seatsLeft === null ? null : <span className="hint"> ({view.seatsLeft === 0 ? "no seats left" : `${view.seatsLeft} ${view.seatsLeft === 1 ? "seat" : "seats"} left`})</span>}
        </dd>
        <dt>Guests</dt>
        <dd>{usage.guests}, with no limit on any plan</dd>
        <dt>Storage</dt>
        <dd>
          {bytesText(usage.storageBytes)} of {bytesText(limits.storageBytes)}
        </dd>
        <dt>Page history</dt>
        <dd>
          {limits.historyDays === 365 ? "A year" : `${limits.historyDays} days`}
          {view.historyKeptDays > limits.historyDays ? <span className="hint"> ({view.historyKeptDays} days kept for now, since the plan changed)</span> : null}
        </dd>
        <dt>Managed AI</dt>
        <dd>{limits.managedAi ? "Included, at the provider's cost plus 10%" : "Not on this plan: the workspace's own key or endpoint only"}</dd>
      </dl>
      <p className="hint">Changing plans in the app comes soon. Until then, write to us and we'll change it.</p>
    </section>
  );
}
