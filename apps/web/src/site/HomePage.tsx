import { PLAN_IDS, PLAN_LIMITS, type PlanLimits } from "@workspace/schema/plans";
import { dollars } from "../pricing/calculator.ts";
import { ChatDemo } from "./ChatDemo.tsx";
import { PriceSlider } from "./PriceSlider.tsx";

/**
 * The public site's home page (docs/design/production-and-site.md, part C; decision 0141). It names no other product,
 * and says nothing the app doesn't do today. Prices and limits come from the module the server enforces.
 */

const CONTACT = "support@decklepad.com";
/** Who makes Decklepad: the same business the beta terms name (src/legal/terms.md; decision 0091). */
const MAKER = "https://casazium.com/";
const REQUEST = `mailto:${CONTACT}?subject=Request%20access`;
const GB = 1024 ** 3;

const storage = (bytes: number) => (bytes >= 1024 * GB ? `${bytes / (1024 * GB)} TB` : `${bytes / GB} GB`);
const history = (days: number) => (days === 365 ? "a year" : `${days} days`);

/** A plan in two lines: who it's for, and what it holds. */
export function planLines(plan: PlanLimits): { who: string; what: string } {
  return {
    who: plan.memberCap !== null ? `Up to ${plan.memberCap} members` : plan.fairUseMembers !== null ? `Up to about ${plan.fairUseMembers} members` : "Unlimited members",
    what: `${storage(plan.storageBytes)} of files, ${history(plan.historyDays)} of page history, and ${plan.managedAi ? "our AI at cost plus 10%" : "AI with your own key or model"}.`,
  };
}

export function HomePage({ appUrl }: { appUrl: string }) {
  const team = PLAN_LIMITS.team;
  return (
    <>
      <a className="skip" href="#main">Skip to the page</a>
      <header className="top-band">
        <div className="wrap top">
          <a className="brand" href="/">
            Decklepad <span className="by">by Casazium</span>
          </a>
          <nav aria-label="Main">
            <a href="#try">Try it</a>
            <a href="#yours">Your files</a>
            <a href="#plans">Plans</a>
          </nav>
          <div className="top-end">
            <a href={`${appUrl}/`}>Sign in</a>
            <a className="button dark" href={REQUEST}>Request access</a>
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1}>
        <section className="hero">
          <div className="wrap">
            <div className="split">
              <h1>The whole project, with everyone in it.</h1>
              <p>Write the brief, run the board and share both with the client. One flat price for the team, and guests are always free.</p>
            </div>
            <div className="shots">
              <img className="shot-desktop" src="/shots/chat.webp" width={2400} height={1324} alt="A campaign page in Decklepad, with the page list on the left and chat proposing next steps on the right" />
              <img className="shot-phone" src="/shots/phone.webp" width={780} height={1440} alt="The same page on a phone" />
            </div>
          </div>
        </section>

        <section id="try" className="wrap band">
          <div className="split">
            <h2>Nothing changes until you press Apply</h2>
            <p>Ask chat for help and it proposes a change to the page. Go on, try it here.</p>
          </div>
          <ChatDemo />
        </section>

        <section className="blue">
          <div className="wrap band">
            <div className="split">
              <h2>The board and the brief are one click apart</h2>
              <p>See the same work as a board or a table. Link tasks to projects, total the hours, and open any card as a page.</p>
            </div>
            <picture>
              <source media="(max-width: 640px)" srcSet="/shots/cards.webp" width={1444} height={820} />
              <img className="shot-board" src="/shots/board.webp" width={2200} height={987} loading="lazy" alt="A board of client work with To do, In progress and Done columns" />
            </picture>
          </div>
        </section>

        <section id="yours" className="wrap band">
          <h2>It stays yours</h2>
          <div className="three">
            <div>
              <h3>Take it with you</h3>
              <p>Export your workspace as Markdown and CSV that open anywhere. Import it again and your pages, databases, formulas and comments come back.</p>
            </div>
            <div>
              <h3>Work without a signal</h3>
              <p>Pages and databases you’ve opened stay on your device. Edit on the train, and it syncs when you’re back.</p>
            </div>
            <div>
              <h3>Check before you move</h3>
              <p>See how your Markdown, CSV or HTML would arrive. <a href={`${appUrl}/check/`}>The import check</a> runs in your browser and uploads nothing.</p>
            </div>
          </div>
        </section>

        <section id="plans" className="yellow">
          <div className="wrap band">
            <div className="split">
              <h2>{dollars(team.monthlyCents)} a month. Not per person.</h2>
              <p>That’s the {team.name} plan, for teams of up to about {team.fairUseMembers}. Guests are free on every plan, so clients never cost you a seat.</p>
            </div>
            <PriceSlider />
            <div className="plans">
              {PLAN_IDS.map((id) => {
                const plan = PLAN_LIMITS[id];
                const { who, what } = planLines(plan);
                return (
                  <article key={id}>
                    <div className="plan-head">
                      <h3>{plan.name}</h3>
                      <span>{dollars(plan.monthlyCents)}</span>
                    </div>
                    <p className="plan-who">{who}</p>
                    <p>{what}</p>
                  </article>
                );
              })}
            </div>
            <p>
              <strong>The beta is free.</strong> These are the prices we plan for after it, per workspace, per month. Past about {team.fairUseMembers} members, a team moves to {PLAN_LIMITS.business.name}.
            </p>
          </div>
        </section>
      </main>

      <footer className="ink">
        <div className="wrap band">
          <div className="split">
            <div>
              <h2>Bring one project and see how it feels</h2>
              <p>We’re in beta, inviting teams a few at a time and helping each one move in.</p>
            </div>
            <div className="ask">
              <a className="button yellow-button" href={REQUEST}>Request access</a>
              <p>or write to {CONTACT}</p>
            </div>
          </div>
          <div className="foot">
            <p className="maker">
              Decklepad is made by <a href={MAKER}>Casazium</a>, a one-person software company in New Hampshire, USA.
            </p>
            <a href={`${appUrl}/pricing`}>Pricing</a>
            <a href={`${appUrl}/check/`}>Import check</a>
            <a href={`${appUrl}/terms`}>Terms</a>
            <a href={`${appUrl}/privacy`}>Privacy</a>
          </div>
        </div>
      </footer>
    </>
  );
}
