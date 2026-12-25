import type { Group } from "./model.ts";

/** One group of the report: what carries over exactly, what changes a little, or what doesn't carry over. Shared by the check page and the import screen. */
export function GroupView({ group }: { group: Group }) {
  return (
    <section className={`check-group ${group.key}`} data-group={group.key}>
      <h3>
        {group.title} <span className="note">({group.total.toLocaleString("en-US")})</span>
      </h3>
      {group.items.length === 0 ? (
        <p className="note">Nothing.</p>
      ) : (
        <ul>
          {group.items.map((item, i) => (
            <li key={`${i}:${item.label}`}>
              <strong>{item.label}</strong> ({item.count.toLocaleString("en-US")}){item.plain !== null && `: ${item.plain}`}
              {item.examples !== undefined && <span className="note"> For example: {item.examples.join(" · ")}</span>}
              {item.files.length > 0 && (
                <details>
                  <summary>{item.files.length === 1 ? "In 1 file" : `In ${item.files.length.toLocaleString("en-US")} files`}</summary>
                  <ul className="files">
                    {item.files.map((file) => (
                      <li key={file}>{file}</li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
