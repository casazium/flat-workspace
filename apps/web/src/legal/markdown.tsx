import type { ReactNode } from "react";

/**
 * The few Markdown forms our terms and privacy notice use (decision 0107), turned into React elements: `#` and `##`
 * headings, paragraphs, `-` lists (with indented items under them), tables, `**bold**`, `*italic*`, and links to our own
 * pages, `mailto:` or `https:`. Text is only ever text: nothing here writes HTML, so the documents can't inject any.
 * Anything else stays as written.
 */

export type Block =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: Array<{ text: string; children: string[] }> }
  | { kind: "table"; head: string[]; rows: string[][] };

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());
const HEADING = /^(#{1,3})\s+(\S.*)$/;
const isRule = (line: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);

/** Splits a document into blocks. Blank lines end paragraphs, lists and tables; `---` lines are dropped. */
export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "" || /^-{3,}\s*$/.test(line)) {
      i++;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push({ kind: "heading", level: heading[1]!.length as 1 | 2 | 3, text: heading[2]!.trim() });
      i++;
      continue;
    }
    if (line.trimStart().startsWith("|") && i + 1 < lines.length && isRule(lines[i + 1]!)) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trimStart().startsWith("|")) rows.push(cells(lines[i++]!));
      blocks.push({ kind: "table", head, rows });
      continue;
    }
    if (/^- /.test(line)) {
      const items: Array<{ text: string; children: string[] }> = [];
      while (i < lines.length && lines[i]!.trim() !== "") {
        const current = lines[i]!;
        if (/^- /.test(current)) items.push({ text: current.slice(2).trim(), children: [] });
        else if (/^\s+- /.test(current)) items.at(-1)!.children.push(current.trim().slice(2).trim());
        else {
          // A wrapped line belongs to the item above it, or to its last child.
          const last = items.at(-1)!;
          if (last.children.length > 0) last.children[last.children.length - 1] += ` ${current.trim()}`;
          else last.text += ` ${current.trim()}`;
        }
        i++;
      }
      blocks.push({ kind: "list", items });
      continue;
    }
    // The first line is always taken, so a line no other block takes (such as "# " with no text) can't stop the loop.
    const text: string[] = [lines[i++]!.trim()];
    while (i < lines.length && lines[i]!.trim() !== "" && !HEADING.test(lines[i]!) && !/^- /.test(lines[i]!)) text.push(lines[i++]!.trim());
    blocks.push({ kind: "paragraph", text: text.join(" ") });
  }
  return blocks;
}

/** Only our own pages, mail and https; anything else (javascript:, data:, …) is shown as plain text. */
export function safeHref(href: string): string | null {
  return /^(\/(?![/\\])|#|mailto:|https:\/\/)/i.test(href) ? href : null;
}

/** Bold, italic and links inside one block, as React nodes. */
export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /\*\*(.+?)\*\*|\*(.+?)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    if (match[1] !== undefined) out.push(<strong key={key++}>{inline(match[1])}</strong>);
    else if (match[2] !== undefined) out.push(<em key={key++}>{inline(match[2])}</em>);
    else {
      const href = safeHref(match[4]!);
      out.push(href === null ? match[3]! : <a key={key++} href={href}>{inline(match[3]!)}</a>);
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A whole document, as elements. */
export function Markdown({ source }: { source: string }) {
  return (
    <>
      {parseBlocks(source).map((block, n) => {
        switch (block.kind) {
          case "heading":
            return block.level === 1 ? <h1 key={n}>{inline(block.text)}</h1> : block.level === 2 ? <h2 key={n}>{inline(block.text)}</h2> : <h3 key={n}>{inline(block.text)}</h3>;
          case "paragraph":
            return <p key={n}>{inline(block.text)}</p>;
          case "list":
            return (
              <ul key={n}>
                {block.items.map((item, m) => (
                  <li key={m}>
                    {inline(item.text)}
                    {item.children.length === 0 ? null : (
                      <ul>
                        {item.children.map((child, c) => (
                          <li key={c}>{inline(child)}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            );
          case "table":
            return (
              <div key={n} className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      {block.head.map((h, c) => (
                        <th key={c}>{inline(h)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, c) => (
                          <td key={c}>{inline(cell)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </>
  );
}
