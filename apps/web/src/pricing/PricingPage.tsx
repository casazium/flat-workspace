import { useMemo, useState, type ReactNode } from "react";
import { chartUpTo, cheaperFrom, compare, dollars, LIMITS, parseInputs, ranges, type Range } from "./calculator.ts";
import { Chart } from "./Chart.tsx";
import { PLANS, PRICES_AS_OF } from "./plans.ts";

/**
 * The flat-price calculator (docs/design/partner-demo.md, 1a). It compares a team's per-seat bill with one flat price
 * per workspace. It names no other product: the team types in what it pays per seat today.
 */

type Fields = { members: string; guests: string; seat: string };

/** Starting values from the link (`?members=25&guests=0&seat=20`), or a typical team. */
export function initialFields(search: string): Fields {
  const params = new URLSearchParams(search);
  return { members: params.get("members") ?? "25", guests: params.get("guests") ?? "0", seat: params.get("seat") ?? "12" };
}

const VERDICT = { cheaper: "cheaper", same: "the same", dearer: "dearer" } as const;
const span = (r: Range) => (r.from === r.to ? `${r.from} member${r.from === 1 ? "" : "s"}` : `${r.from} to ${r.to} members`);

export function PricingPage({ search = "" }: { search?: string }) {
  return (
    <main className="page">
      <Calculator search={search} note={`Prices are proposals as of ${PRICES_AS_OF}, per month. Yearly figures are twelve months.`} />
    </main>
  );
}

/** The calculator alone, for a page that has its own `main`: the public site's (decision 0150). `note` says what the prices are. */
export function Calculator({ search, note }: { search: string; note: ReactNode }) {
  const [fields, setFields] = useState<Fields>(() => initialFields(search));
  const parsed = useMemo(() => parseInputs(fields), [fields]);
  const set = (key: keyof Fields) => (event: { target: { value: string } }) => setFields({ ...fields, [key]: event.target.value });
  const error = (key: "members" | "guests" | "seatCents") => (parsed.ok ? undefined : parsed.errors[key]);

  return (
    <>
      <h1>One price for your whole team</h1>
      <p className="lead">Enter what you pay per seat today. We charge one flat price per workspace, with unlimited guests. It changes only at 4, 11 and 101 members, not with every hire.</p>

      <form className="inputs" onSubmit={(event) => event.preventDefault()}>
        <label>
          Members
          <input name="members" inputMode="numeric" value={fields.members} onChange={set("members")} aria-invalid={error("members") !== undefined} aria-describedby="members-error" />
        </label>
        <label>
          Guests or contractors you pay a seat for
          <input name="guests" inputMode="numeric" value={fields.guests} onChange={set("guests")} aria-invalid={error("guests") !== undefined} aria-describedby="guests-error" />
        </label>
        <label>
          Price per seat per month ($)
          <input name="seat" inputMode="decimal" value={fields.seat} onChange={set("seat")} aria-invalid={error("seatCents") !== undefined} aria-describedby="seat-error" />
        </label>
        <p id="members-error" className="error" role="alert">{error("members")}</p>
        <p id="guests-error" className="error" role="alert">{error("guests")}</p>
        <p id="seat-error" className="error" role="alert">{error("seatCents")}</p>
      </form>

      {parsed.ok && <Result {...parsed.inputs} />}

      <p className="note">{note}</p>
    </>
  );
}

function Result({ members, guests, seatCents }: { members: number; guests: number; seatCents: number }) {
  const { plan, currentCents, oursCents, savingCents } = compare({ members, guests, seatCents });
  const upTo = chartUpTo(members);
  // The list covers every size the calculator allows; the chart only as far as it draws.
  const runs = ranges(guests, seatCents, LIMITS.maxMembers);
  const always = runs.length === 1 && runs[0]!.verdict === "cheaper";
  return (
    <section aria-label="Result">
      <div className="totals">
        <div>
          <h2>Today</h2>
          <p className="amount" data-testid="current">{dollars(currentCents)}</p>
          <p>a month, {dollars(currentCents * 12)} a year</p>
        </div>
        <div>
          <h2>{plan.name} plan</h2>
          <p className="amount" data-testid="ours">{dollars(oursCents)}</p>
          <p>a month, {dollars(oursCents * 12)} a year</p>
        </div>
        <div>
          <h2>{savingCents > 0 ? "You save" : savingCents === 0 ? "The same price" : "You'd pay more"}</h2>
          <p className="amount" data-testid="saving">{dollars(Math.abs(savingCents))}</p>
          <p>a month, {dollars(Math.abs(savingCents) * 12)} a year</p>
        </div>
      </div>

      <h2>As your team grows</h2>
      <p className="chart-key">
        <span className="now">Per seat, as today</span> <span className="ours">One flat price</span>
      </p>
      <Chart members={members} guests={guests} seatCents={seatCents} upTo={upTo} />
      <ul className="ranges" data-testid="ranges">
        {always ? (
          <li>Flat pricing is cheaper at every size up to {LIMITS.maxMembers} members.</li>
        ) : (
          runs.map((r) => (
            <li key={r.from}>
              {span(r)}: flat pricing is {VERDICT[r.verdict]}
            </li>
          ))
        )}
      </ul>

      <h2>Each plan</h2>
      <table className="plans">
        <thead>
          <tr>
            <th>Plan</th>
            <th>Members</th>
            <th>Per month</th>
            <th>On this plan, cheaper than per-seat from</th>
          </tr>
        </thead>
        <tbody>
          {PLANS.filter((p) => p.monthlyCents > 0).map((p) => {
            const from = cheaperFrom(p.monthlyCents, seatCents);
            return (
              <tr key={p.id} data-plan={p.id}>
                <td>{p.name}</td>
                <td>{Number.isFinite(p.maxMembers) ? `up to ${p.maxMembers}` : "unlimited"}</td>
                <td>{dollars(p.monthlyCents)}</td>
                <td>{from === null ? "never, at no cost per seat" : `${from} paid seats`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
