import { useState } from "react";
import { compare, dollars, LIMITS, parseCents } from "../pricing/calculator.ts";

/**
 * What a team would pay here, beside what it pays per person now. The sums are the pricing calculator's, so this and
 * /pricing can't disagree. Past MAX_PEOPLE the slider would say nothing new: the price no longer changes.
 */
export const MAX_PEOPLE = 120;

/** Our price for one person, to the nearest cent. */
export const perPerson = (oursCents: number, people: number): string => dollars(Math.round(oursCents / people));

/** What changing would do to the bill, in a sentence. */
export function verdict(people: number, seat: string): string {
  const seatCents = parseCents(seat);
  if (seatCents === null || seatCents > LIMITS.maxSeatCents) return `Enter a price from $0 to $${LIMITS.maxSeatCents / 100}, like 12 or 9.90.`;
  const { currentCents, savingCents } = compare({ members: people, guests: 0, seatCents });
  if (savingCents === 0) return `You pay ${dollars(currentCents)} a month now, so it would cost the same.`;
  if (savingCents > 0) return `You pay ${dollars(currentCents)} a month now, so you'd keep ${dollars(savingCents)}.`;
  return `You pay ${dollars(currentCents)} a month now, so this would cost ${dollars(-savingCents)} more.`;
}

export function PriceSlider() {
  const [people, setPeople] = useState(25);
  const [seat, setSeat] = useState("12");
  const { plan, oursCents } = compare({ members: people, guests: 0, seatCents: 0 });
  const typed = parseCents(seat);
  const wrong = typed === null || typed > LIMITS.maxSeatCents;
  return (
    <div className="slider" role="group" aria-label="What your team would pay">
      <div className="slider-top">
        <div>
          <p className="slider-price" data-testid="price">{dollars(oursCents)}</p>
          <p className="slider-plan" data-testid="plan">a month on {plan.name}, for {people === 1 ? "just you" : `all ${people} of you`}</p>
        </div>
        <div className="dots" aria-hidden="true">
          {Array.from({ length: MAX_PEOPLE }, (_, i) => (
            <span key={i} className={i < people ? "dot on" : "dot"} />
          ))}
        </div>
      </div>
      <div className="slider-controls">
        <label className="slider-people">
          People on your team<span aria-hidden="true">: {people}</span>
          <input type="range" min={1} max={MAX_PEOPLE} value={people} aria-label="People on your team" aria-valuetext={`${people} ${people === 1 ? "person" : "people"}: ${dollars(oursCents)} a month on ${plan.name}`} onChange={(event) => setPeople(Number(event.target.value))} />
        </label>
        <label className="slider-seat">
          What you pay per person now
          <span className="money">
            <span aria-hidden="true">$</span>
            <input inputMode="decimal" autoComplete="off" value={seat} aria-label="What you pay per person now, in dollars a month" aria-invalid={wrong} aria-describedby="slider-result" onChange={(event) => setSeat(event.target.value)} />
          </span>
        </label>
        <p id="slider-result" className="slider-result" aria-live="polite">
          <strong>{perPerson(oursCents, people)} a person here.</strong> <span data-testid="verdict">{verdict(people, seat)}</span>
        </p>
      </div>
    </div>
  );
}
