import { PLAN_IDS } from "@workspace/schema/plans";
import { useEffect, useState } from "react";
import type { PlanOver, PlanView } from "./api.ts";

/**
 * The plan screen (M7 PR 1; docs/design/m7-beta.md, "Plans and their limits"; decision 0088), for owners and admins:
 * the workspace's plan, what it allows and what the workspace uses, and what it's over with how to fix it. Owners buy
 * through Stripe's Checkout and manage the plan in Stripe's portal (M7 PR 2; decision 0089); both are Stripe's own
 * pages, so no card is ever typed here. It needs the network: nothing of it is kept on the device.
 */
export type PlanScreenProps = {
  workspaceName: string;
  plan: () => Promise<PlanView>;
  /** The Checkout page for a plan, and the portal: owners only, when the server takes payments. */
  checkout?: (plan: PlanView["plan"]) => Promise<string>;
  portal?: () => Promise<string>;
  /** Goes to a Stripe page; tests watch it. */
  go?: (url: string) => void;
  /** Whether the person just came back from paying (`/plan?checkout=done`). */
  paid?: boolean;
  /** How long to wait between reads after paying, until the webhook has changed the plan. */
  waitMs?: number;
};

/** How many times the screen reads the plan again after paying, waiting for Stripe's event to arrive. */
export const PAID_READS = 5;

/** Dollars a month, as the screen prices a plan. */
export const priceText = (cents: number) => `$${cents % 100 === 0 ? cents / 100 : (cents / 100).toFixed(2)} a month`;

/** What a Stripe plan's status means for the workspace, or null when there's nothing to say. */
export function statusText(view: Pick<PlanView, "name" | "billing">): string | null {
  const { status, periodEnd, cancelAtPeriodEnd, live } = view.billing;
  if (status === null) return null;
  const end = periodEnd === null ? null : dayText(periodEnd);
  if (status === "past_due") return "A payment didn't go through. The plan carries on while Stripe tries the card again; an owner can update it under Manage billing.";
  if (live && cancelAtPeriodEnd) return `Cancelled: ${view.name} stays${end === null ? " until the period ends" : ` through ${end}`}, then the workspace moves to Free, with nothing deleted.`;
  if (live) return end === null ? null : `Renews on ${end}.`;
  if (status === "incomplete") return "The first payment hasn't gone through yet, so the workspace is on Free's limits until it does.";
  return "The subscription has ended, so the workspace is on Free's limits, with nothing deleted. Buying a plan again restores it.";
}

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
      return `The workspace stores ${bytesText(view.usage.storageBytes)}, more than ${view.name}'s ${bytesText(view.limits.storageBytes)}. Nothing is deleted because of this, but uploads and imports are refused until the plan changes, or removed files are deleted, which takes at least 30 days.`;
    case "ai":
      return `${view.name} has no managed AI, so AI has stopped. An admin can set the workspace's own key or AI service in Settings, under AI, or the plan can change.`;
  }
}

/**
 * What removed files still hold of the storage, and when it comes back (decision 0151); null when none do. Never which
 * files: a name could give away someone's Private page.
 */
export function removedText(view: Pick<PlanView, "limits" | "usage" | "historyKeptDays">): string | null {
  if (!(view.usage.removedBytes > 0)) return null;
  const kept = view.historyKeptDays === 365 ? "a year" : `${view.historyKeptDays} days`;
  const why = view.historyKeptDays > view.limits.historyDays ? "for now, since the plan changed" : "on this plan";
  return `Includes ${bytesText(view.usage.removedBytes)} of removed files. Each is deleted once it has been off every page for 30 days and page history no longer shows it (${kept} ${why}). Files are checked once a day, so one just removed or put back may not count yet.`;
}

export function PlanScreen({ workspaceName, plan, checkout, portal, go = (url) => window.location.assign(url), paid = false, waitMs = 2000 }: PlanScreenProps) {
  const [view, setView] = useState<PlanView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [buyProblem, setBuyProblem] = useState<string | null>(null);
  /** Back from paying and still waiting for Stripe's event, until it comes or the screen stops asking. */
  const [waiting, setWaiting] = useState<"reading" | "gave up" | null>(paid ? "reading" : null);

  // Coming back from Stripe with the browser's Back button can show this page from its cache, buttons still disabled.
  useEffect(() => {
    const shown = () => setBusy(false);
    window.addEventListener("pageshow", shown);
    return () => window.removeEventListener("pageshow", shown);
  }, []);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Back from paying, the plan changes once Stripe's event arrives, usually within seconds: read again until it has.
    const read = (left: number) =>
      plan().then(
        (v) => {
          if (!live) return;
          setView(v);
          setProblem(null);
          if (!paid) return;
          if (v.billing.live) setWaiting(null);
          else if (left > 0) timer = setTimeout(() => void read(left - 1), waitMs);
          else setWaiting("gave up");
        },
        (e: unknown) => {
          if (!live) return;
          if (paid) setWaiting(null);
          setProblem((e as { status?: number }).status === 0 ? "Seeing the plan needs a connection. Try again once you're online." : `Seeing the plan didn't work: ${(e as Error).message}`);
        },
      );
    // The return address's `?checkout=done` has done its work: a reload shouldn't say a payment was just received.
    if (paid && window.location.search !== "") window.history.replaceState(window.history.state, "", window.location.pathname);
    void read(PAID_READS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // Asked once, when the screen opens: `plan` is made again on every render.
  }, []);

  const toStripe = (page: () => Promise<string>) => {
    setBusy(true);
    setBuyProblem(null);
    page().then(go, (e: unknown) => {
      setBusy(false);
      setBuyProblem((e as { status?: number }).status === 0 ? "Paying needs a connection. Try again once you're online." : `That didn't work: ${(e as Error).message}`);
    });
  };

  if (view === null) {
    return (
      <section className="members plan" aria-labelledby="plan-heading">
        <h1 id="plan-heading">Billing for {workspaceName}</h1>
        {problem === null ? <p className="hint">Loading…</p> : <p className="problem" role="alert">{problem}</p>}
      </section>
    );
  }
  const { limits, usage } = view;
  const removed = removedText(view);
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
          {removed === null ? null : <p className="hint">{removed}</p>}
        </dd>
        <dt>Page history</dt>
        <dd>
          {limits.historyDays === 365 ? "A year" : `${limits.historyDays} days`}
          {view.historyKeptDays > limits.historyDays ? <span className="hint"> ({view.historyKeptDays} days kept for now, since the plan changed)</span> : null}
        </dd>
        <dt>Managed AI</dt>
        <dd>{limits.managedAi ? "Included, at the provider's cost plus 10%" : "Not on this plan: the workspace's own key or AI service only"}</dd>
      </dl>
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      <Billing view={view} busy={busy} problem={buyProblem} waiting={waiting} onBuy={checkout === undefined ? undefined : (p) => toStripe(() => checkout(p))} onManage={portal === undefined ? undefined : () => toStripe(portal)} />
    </section>
  );
}

const rank = (plan: PlanView["plan"]) => PLAN_IDS.indexOf(plan);

/** Micro-dollars as dollars and cents, rounded half up as the invoice rounds them. */
export const usdText = (micros: number) => `$${(Math.floor((micros + 5_000) / 10_000) / 100).toFixed(2)}`;

/** What managed AI has cost, and who pays for it (M7 PR 3). */
export function aiText(ai: NonNullable<PlanView["billing"]["ai"]>): string[] {
  if (ai.billed) {
    const lines = [`Managed AI this month: ${usdText(ai.monthMicros)} so far. It's billed at cost plus 10%, a line for each month on the first renewal invoice after the month ends.`];
    if (ai.unbilledMicros > ai.monthMicros) lines.push(`Not billed yet, this month included: ${usdText(ai.unbilledMicros)}.`);
    return lines;
  }
  const lines = [`Managed AI this month: ${usdText(ai.monthMicros)}, which we pay for.`];
  if (ai.unbilledMicros > 0) lines.push(`Managed AI used before the subscription ended, not billed yet: ${usdText(ai.unbilledMicros)}. It goes on a final invoice within a day, or is waived under $0.50.`);
  return lines;
}

/** Buying and managing: what the status means, and for owners the buttons that go to Stripe. */
function Billing({ view, busy, problem, waiting, onBuy, onManage }: { view: PlanView; busy: boolean; problem: string | null; waiting: "reading" | "gave up" | null; onBuy: ((plan: PlanView["plan"]) => void) | undefined; onManage: (() => void) | undefined }) {
  const b = view.billing;
  const ai =
    b.ai === null
      ? null
      : aiText(b.ai).map((line) => (
          <p key={line} className="hint">
            {line}
          </p>
        ));
  if (!b.enabled)
    return (
      <>
        {ai}
        <p className="hint">This server doesn't take payments. Write to us and we'll change the plan.</p>
      </>
    );
  const status = statusText(view);
  const offers = b.live ? [] : b.offers.filter((o) => o.plan !== view.plan || view.source !== "stripe");
  return (
    <div className="billing">
      {waiting === "reading" ? <p role="status">Payment received. The plan changes here in a moment.</p> : null}
      {waiting === "gave up" ? <p role="status">Stripe hasn't told us of the payment yet. It usually takes seconds: reload this page in a minute. If the plan still hasn't changed, write to us.</p> : null}
      {status === null ? null : <p className={b.status === "past_due" ? "problem" : undefined}>{status}</p>}
      {ai}
      {!b.canManage ? (
        <p className="hint">Only owners change the plan.</p>
      ) : (
        <>
          {offers.length === 0 ? null : (
            <ul className="offers" aria-label="Plans to buy">
              {offers.map((o) => (
                <li key={o.plan}>
                  <button type="button" disabled={busy || onBuy === undefined} onClick={() => onBuy?.(o.plan)}>
                    {view.source === "comped" && o.plan === view.plan ? `Pay for ${o.name}` : rank(o.plan) < rank(view.plan) ? `Change to ${o.name}` : `Upgrade to ${o.name}`}, {priceText(o.monthlyCents)}
                  </button>
                  {view.source === "comped" && rank(o.plan) < rank(view.plan) ? <span className="hint"> Buying it ends the free {view.name} plan at once.</span> : null}
                </li>
              ))}
            </ul>
          )}
          {b.hasCustomer ? (
            <button type="button" disabled={busy || onManage === undefined} onClick={() => onManage?.()}>
              Manage billing
            </button>
          ) : null}
          <p className="hint">Payments, cards and invoices are handled by Stripe.</p>
        </>
      )}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
