import type { CheckReport } from "@workspace/import/screen";
import { GroupView } from "../check/GroupView.tsx";
import { groupsOf, headline, ignoredLine } from "../check/model.ts";
import type { Preview } from "./client.ts";
import { LeftList } from "./LeftList.tsx";
import { exportLines, reimportLine } from "./model.ts";

/** What the server found in the files: how it will come across, before anything is written. `where`: where it goes, in words. */
export function Found({ preview, where, beside, onBeside }: { preview: Preview; where: string; beside: readonly string[]; onBeside: (beside: readonly string[]) => void }) {
  const ignored = ignoredLine(preview.ignored as Parameters<typeof ignoredLine>[0]);
  const { reimport } = preview;
  const refused = preview.databases.filter((d) => d.refused !== null);
  return (
    <>
      {preview.export === undefined ? null : (
        <section aria-label="Export from this product" data-testid="export-summary">
          {exportLines(preview.export).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </section>
      )}
      {reimport === undefined ? null : (
        <section aria-label="Imported before">
          <p data-testid="reimport-line">{reimportLine(reimport)}</p>
          {reimport.added.pages + reimport.added.databases === 0 ? null : <p>What's new goes {where}. What was imported before is updated where it is now.</p>}
          {reimport.edited.length === 0 ? null : (
            <>
              <h3>Changed here and in the export</h3>
              <p>These pages were edited in the workspace since they were imported, so they're left as they are. You can import the export's version as a new page beside each.</p>
              <ul className="import-edited" aria-label="Changed here and in the export">
                {reimport.edited.map((e) => (
                  <li key={e.path}>
                    <label>
                      <input type="checkbox" checked={beside.includes(e.path)} onChange={(event) => onBeside(event.target.checked ? [...beside, e.path] : beside.filter((p) => p !== e.path))} /> Import{" "}
                      <strong>{e.title === "" ? e.path : e.title}</strong> again beside it
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
          <LeftList left={reimport.left} label="Kept as they are" />
        </section>
      )}
      {preview.check === undefined ? null : <Report report={preview.check} />}
      {refused.length === 0 ? null : (
        <section aria-label="Tables that won't be imported">
          <h3>Tables that won't be imported</h3>
          <ul className="import-left">
            {refused.map((d) => (
              <li key={d.id}>
                <strong>{d.name}</strong>: {d.refused}.
              </li>
            ))}
          </ul>
        </section>
      )}
      {ignored === null ? null : <p className="note">Not imported: {ignored}.</p>}
    </>
  );
}

function Report({ report }: { report: CheckReport }) {
  const head = headline(report);
  return (
    <section className="check-report" aria-label="What we found">
      <p>Found {head.found}.</p>
      {head.links === null ? null : <p className="links-line">{head.links}</p>}
      <p className="amount">{head.exact}</p>
      {groupsOf(report).map((group) => (
        // The most common first, whatever became of it.
        <GroupView key={group.key} group={{ ...group, items: [...group.items].sort((a, b) => b.count - a.count) }} />
      ))}
    </section>
  );
}
