import type { Fix, JobView, Made } from "./client.ts";
import { LeftList } from "./LeftList.tsx";
import { madeLine, moreLine, updatedLine, worthLine } from "./model.ts";

type Open = (id: string) => void;

function PageLink({ page, openPage }: { page: Made; openPage: Open }) {
  return (
    <a
      href={`/p/${encodeURIComponent(page.id)}`}
      onClick={(e) => {
        e.preventDefault();
        openPage(page.id);
      }}
    >
      {page.title === "" ? "Untitled" : page.title}
    </a>
  );
}

/** What an import made: a few pages worth opening, what to put right by hand, and everything else it did. */
export function After({ job, openPage }: { job: JobView; openPage: Open }) {
  const result = job.result!;
  const updated = updatedLine(result);
  const look = result.look ?? [];
  const fix = result.fix ?? [];
  const top = result.top ?? [];
  // An export of ours brings its links, formulas and totals with it (decision 0119).
  const computed = result.counts.databases > 0 && job.preview?.export === undefined;
  const list = (
    <ul className="import-made">
      {top.map((m) => (
        <li key={m.id}>
          <PageLink page={m} openPage={openPage} />
          {m.kind === "database" ? <span className="tag">Database</span> : null}
        </li>
      ))}
    </ul>
  );
  return (
    <section aria-label="Imported">
      {/* The member's own has its step's name; another member's needs one, and isn't this one's to put right. */}
      {job.mine ? null : <h2>What it made</h2>}
      <p data-testid="import-made">Added {madeLine(result.counts)}.</p>
      {updated === null ? null : <p data-testid="import-updated">{updated}</p>}
      {look.length === 0 ? null : (
        <>
          <h3>Worth opening</h3>
          <ul className="import-made" aria-label="Worth opening">
            {look.map((w) => (
              <li key={w.id}>
                <PageLink page={w} openPage={openPage} />
                {worthLine(w) === "" ? null : <span className="note"> {worthLine(w)}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {!job.mine || (fix.length === 0 && !computed) ? null : (
        <>
          <h3>To put right by hand</h3>
          <ul className="import-left" aria-label="To put right by hand">
            {fix.map((f, i) => (
              <FixLine key={`${i}:${f.label}`} fix={f} openPage={openPage} />
            ))}
            {!computed ? null : <li>Links between tables, formulas and totals: the files hold only their results, so set up again the ones you need.</li>}
          </ul>
        </>
      )}
      {/* Once there are pages picked out, the rest of what it made is one press away. */}
      {top.length === 0 ? null : look.length === 0 ? (
        list
      ) : (
        <details className="import-rest">
          <summary>Everything at the top of the import</summary>
          {list}
        </details>
      )}
      <LeftList left={result.left} label="Not imported" />
    </section>
  );
}

function FixLine({ fix, openPage }: { fix: Fix; openPage: Open }) {
  const more = moreLine(fix);
  const named = [...fix.pages.map((p) => <PageLink key={p.id} page={p} openPage={openPage} />), ...fix.files.map((f) => <span key={f}>{f}</span>), ...(more === null ? [] : [<span key="more">{more}</span>])];
  return (
    <li>
      <strong>{fix.label}</strong> ({fix.count.toLocaleString("en-US")}){fix.plain === null ? "" : `: ${fix.plain}`}
      {named.length === 0 ? null : (
        <span className="import-where">
          {" "}
          In {named.flatMap((n, i) => (i === 0 ? [n] : [", ", n]))}
        </span>
      )}
    </li>
  );
}
