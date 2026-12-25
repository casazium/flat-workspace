/**
 * Every reason a report item can give, by stable code (docs/design/partner-demo.md, 1b). `text` is the short technical
 * reason stored on the item, unchanged from before codes existed; `plain` is the sentence a team reads in the import
 * check. A new reason is a new entry here, so a reason with no plain sentence can't compile.
 */

type Entry<P> = { text: (params: P) => string; plain: string };
const fixed = (text: string, plain: string): Entry<void> => ({ text: () => text, plain });

export const REASONS = {
  // Paths and the import as a whole.
  "path-duplicate": fixed("the same path appears more than once", "Two files have exactly the same path, so neither was read."),
  "path-empty": fixed("empty path", "A file had no name, so it wasn't read."),
  "path-not-unicode": fixed("path isn't valid Unicode", "A file name isn't valid text, so the file wasn't read."),
  "path-control-characters": fixed("path contains control or bidirectional characters", "A file name contains hidden control characters, so the file wasn't read."),
  "path-absolute": fixed("absolute path", "A file pointed outside the export, so it wasn't read."),
  "path-escapes": fixed("path escapes the import root", "A file pointed outside the export, so it wasn't read."),
  "path-too-long": fixed("path is too long or too deep", "A file is nested too deeply or has too long a path, so it wasn't read."),
  "path-same-after-normalizing": fixed("different paths normalize to the same name", "Two file names differ only in how their characters are encoded; both were kept, but links to them may be ambiguous."),
  "path-same-but-case": fixed("paths differ only by case", "Two file names differ only in upper and lower case; both were kept, but links to them may be ambiguous."),
  "import-too-many-folders": fixed("import has too many folders", "The export has more folders than one import can take; the rest weren't read."),
  "import-too-large": fixed("import is too large", "The export is larger than one import can take; the rest wasn't read."),
  "import-output-too-large": fixed("import output is too large", "The export holds more content than one import can keep; this file wasn't read."),
  "import-too-many-cells": fixed("import has too many database cells", "The tables in the export have more cells than one import can take; this one wasn't read."),

  // Archives and the check's own reading (import-check plan, sections 3 and 4).
  "archive-not-zip": fixed("not a ZIP archive", "This file isn't a ZIP archive the check can open."),
  "archive-damaged": { text: ({ detail }: { detail: string }) => `damaged archive entry: ${detail}`, plain: "This part of the archive is damaged, so it wasn't read." },
  "archive-encrypted": fixed("encrypted archive entry", "This file is password-protected inside the archive, so it wasn't read."),
  "archive-link": fixed("symbolic link in the archive", "This is a link to another file rather than a file, so it wasn't read."),
  "archive-method": { text: ({ method }: { method: number }) => `compression method ${method} isn't supported`, plain: "This file is compressed in a way the check can't read, so it wasn't read." },
  "archive-too-many-entries": fixed("archive has too many entries", "The archive holds more files than one import can take; the rest weren't read."),
  "check-stopped-here": fixed("skipped: the check stopped on this file last time", "The check stopped on this file last time, so it was skipped this time."),

  // Whole files that couldn't be read normally.
  "parse-out-of-memory": fixed("ran out of memory", "Reading this file needed too much memory."),
  "parse-crashed": { text: ({ message }: { message: string }) => `parser crashed: ${message}`, plain: "The reader stopped unexpectedly on this file." },
  "parse-exited": fixed("parser exited", "The reader stopped unexpectedly on this file."),
  "parse-timed-out": fixed("parsing timed out", "Reading this file took too long."),
  "parse-too-large": fixed("parsed result too large", "This file's structure is too large to keep."),
  "parse-too-deep": fixed("nested too deeply to parse", "This file is nested too deeply to read."),
  "parse-error": { text: ({ message }: { message: string }) => message, plain: "This file couldn't be read." },
  "file-too-large": { text: ({ bytes }: { bytes: number }) => `larger than ${bytes} bytes`, plain: "This file is larger than one page or table can be." },
  "file-dropped": { text: ({ cause }: { cause: string }) => `${cause}; too large to keep as text`, plain: "This file couldn't be read and is too large to keep as plain text, so it was left out." },
  "file-kept-as-text": { text: ({ cause }: { cause: string }) => `${cause}; source kept as text`, plain: "This file couldn't be read as a structured page, so its text was kept as one plain page." },
  "page-build-failed": { text: ({ message }: { message: string }) => `couldn't build the page: ${message}`.slice(0, 200), plain: "This page couldn't be built, so it was left out." },
  "encoding-detected": { text: ({ encoding }: { encoding: string }) => encoding, plain: "The file's text encoding was recognized." },
  "encoding-replaced": fixed("invalid UTF-8 replaced", "Some characters weren't valid text and were replaced."),

  // Building pages.
  "empty-first-paragraph": fixed("empty first paragraph added", "An empty paragraph was added where a block can't start with something else."),
  "nesting-flattened": fixed("nested too deeply; kept as paragraphs", "Content nested very deeply was kept as plain paragraphs."),
  "table-cell-flattened": fixed("tables hold only text; kept as paragraphs", "Table cells hold only text, so lists, images or other blocks inside them became plain text."),
  "table-too-large": fixed("table too large; kept as paragraphs", "A very large table was kept as plain paragraphs."),
  "table-empty": fixed("table has no cells", "An empty table was left out."),
  "list-numbering-changed": { text: ({ start }: { start: number }) => `numbering changed: ${start} is out of range`, plain: "A numbered list's starting number was out of range and was changed." },
  "link-label-not-title": fixed("link label differs from the page title", "A link's text differs from the title of the page it points to; the link works, but shows the page's title."),
  "link-label-not-file": fixed("link label differs from the file name", "A link's text differs from the name of the file it points to; the link works, but shows the file's name."),
  "link-fragment": fixed("link fragment or query has no destination", "A link pointed to a part of a page; it now points to the whole page."),
  "link-title": fixed("link title kept as text", "A link's hover title was kept as text."),
  "link-label-formatting": fixed("formatting on the link label isn't stored", "Bold, italic or other formatting on a link's text was removed."),
  "link-became-mention": fixed("link to a page inside text became a mention", "A link to another page inside a sentence became a page mention."),
  "link-file-reference": fixed("link to a file inside text kept as a reference", "A link to a file inside a sentence was kept as a link to it."),
  "link-unresolved": fixed("link target not found or not allowed", "A link points to something that isn't in the export, or isn't allowed, so it was kept as text."),
  "bracket-link-unknown": fixed("name in double brackets not found", "A link in double brackets names nothing in the export, so its text was kept as it was."),
  "bracket-link-several": fixed("name in double brackets fits several files", "A link in double brackets could mean several files, so it wasn't linked. Its text was kept as it was."),
  "bracket-link-not-read": fixed("double brackets where no link can be read", "A link in double brackets stands where one can't be read (in HTML, in a field at the top of a page, among other words in a table's cell, or split by a table's columns), so its text was kept."),
  "link-words-left-out": fixed("link words not stored", "A link had its own words; it now shows the page's title instead."),
  "page-embedded": fixed("page shown in another became a link", "A page was shown inside another; it's now a link to that page."),
  "image-size": fixed("image size isn't stored", "An image's display size was left out."),
  "attachment-unused": fixed("no page uses it", "No page shows this file, so it wouldn't come along."),
  "image-link": fixed("link on an image kept as text", "A link on an image was kept as text."),
  "image-title": fixed("image title or link kept as text", "An image's title or link was kept as text."),
  "image-moved": fixed("image moved out of its text", "An image inside a paragraph was moved to its own line."),
  "image-in-table": fixed("tables hold only text; image kept as a reference", "Table cells hold only text, so an image in a table became a link to it."),
  "image-remote": fixed("image address isn't http or https", "An image whose address isn't a web address was kept as a link."),
  "image-missing": fixed("image file not found", "An image the page refers to isn't in the export."),
  "image-not-kept": fixed("image address a model chose", "An image a model added from the web was kept as a link, so the page never loads an address a model chose."),

  // Front matter.
  "yaml-tag": { text: ({ tag }: { tag: string }) => `tag ${tag} kept as its source text`, plain: "A typed value in the page's properties was kept as text." },
  "yaml-value-text": fixed("value kept as text", "A property value was kept as text."),
  "yaml-key-not-scalar": fixed("non-scalar key", "A property with a complex name was left out."),
  "yaml-key-collision": fixed("key collides after conversion to text", "Two properties ended up with the same name; one was left out."),
  "yaml-value-unsupported": fixed("unsupported value", "A property value of an unsupported kind was left out."),
  "yaml-comment": fixed("comments aren't stored", "Comments in the page's properties were left out."),
  "yaml-not-mapping": fixed("opening block isn't a mapping; read as Markdown", "The block at the top of the page isn't a list of properties, so it was read as page text."),
  "yaml-invalid": { text: ({ message }: { message: string }) => `invalid YAML kept as code: ${message}`.slice(0, 200), plain: "The page's properties couldn't be read, so they were kept as a code block." },

  // Markdown.
  "kept-as-text-too-deep": fixed("nested too deeply; kept as text", "Content nested very deeply was kept as plain text."),
  "reference-undefined": fixed("reference has no definition", "A link or image refers to a definition that doesn't exist, so it was kept as text."),
  "raw-html": fixed("raw HTML kept as text", "HTML inside a Markdown page was kept as text."),
  "raw-html-changed": fixed("raw HTML read with changes", "HTML inside a Markdown page was read, but not all of it could be kept as it was."),
  "footnote-unused": fixed("footnote nothing refers to", "A footnote nothing in the text refers to was kept at the end of the page's notes."),
  "unknown-construct": fixed("unknown construct kept as text", "Something we don't recognize was kept as text."),
  "heading-level": { text: ({ level }: { level: number }) => `level ${level} became level 3`, plain: "Headings deeper than three levels became level-3 headings." },
  "highlight-kept": fixed("highlight kept as text", "Highlighted text that starts and ends inside different formatting was kept with its signs."),
  "callout-title": fixed("callout title kept as its first line", "A callout's title became its first line, in bold. One that could fold is always open."),
  "callout-unknown": fixed("unknown callout kind kept as a quote", "A callout of a kind we don't recognize was kept as a quote."),
  "hidden-note": fixed("hidden note left out", "A hidden note (between %% signs) was left out, so it isn't shown to anyone."),
  "hidden-note-kept": fixed("possible hidden note kept as text", "Text after a %% sign may be a hidden note. It was kept, and people can read it."),
  "math-kept": fixed("math kept as text", "Math was kept as its text, not drawn."),
  "block-label-kept": fixed("block label kept as text", "A label for linking to one line (starting with ^) was kept as text."),
  "code-fence-info": fixed("code fence info after the language isn't stored", "Extra settings on a code block, after its language, were left out."),
  "list-split": fixed("list with tasks was split or lost its numbers", "A list mixing to-dos with other items was split, or lost its numbering."),
  "definition-unused": fixed("unused reference definition kept as text", "A link definition nothing uses was kept as text."),
  "definition-repeated": fixed("repeated reference definition kept as text", "A link definition given twice was kept as text."),

  // HTML.
  "styling": fixed("colors, classes and inline styles aren't stored", "Colors, fonts and other styling were left out."),
  "hidden": fixed("hidden content kept as visible text", "Hidden content was kept as visible text."),
  "html-comment": fixed("HTML comments aren't stored", "Comments in the HTML were left out."),
  "cdata": fixed("CDATA kept as text", "A raw data section was kept as text."),
  "element-dropped": fixed("not stored", "An element with no content of its own (such as a script or style) was left out."),
  "form-control": fixed("form control kept as text", "A form field was kept as text."),
  "noscript": fixed("noscript content kept", "Content meant for browsers without scripts was kept."),
  "code-block-text": fixed("code blocks hold only text", "Formatting inside a code block was left out."),

  "highlight-as-bold": fixed("highlighted text became bold", "Highlighted text became bold, since pages have no highlight."),
  "unknown-element": fixed("unknown element; its content is kept", "An HTML element we don't recognize was dropped, but its content was kept."),
  "anchor-without-href": fixed("anchor without href kept as text", "A link with no destination was kept as text."),
  "image-no-source": fixed("image has no source", "An image with no file was kept as its description."),
  "image-data-url": fixed("embedded data images aren't extracted", "An image stored inside the HTML itself was kept as its description, not extracted."),
  "form-control-empty": fixed("empty or hidden form control", "An empty or hidden form field was left out."),
  "list-item-outside-list": fixed("list item outside a list", "A list item outside any list was kept as a list."),
  "html-heading-level": fixed("heading level became 3", "Headings deeper than three levels became level-3 headings."),
  "heading-blocks-moved": fixed("blocks moved out of the heading", "Content inside a heading was moved after it."),
  "list-numbering-style": fixed("reversed, lettered or custom numbering isn't stored", "Reversed, lettered or custom list numbering became ordinary numbering."),
  "list-repaired": fixed("malformed list repaired", "A malformed list was repaired."),
  "nested-text-only": fixed("only the text of nested elements is kept", "Only the text inside this element was kept."),
  "details-no-summary": fixed("details without a summary", "A collapsible section had no title, so it was given an empty one."),
  "table-caption": fixed("caption kept as a paragraph before the table", "A table's caption became a paragraph before it."),
  "table-columns": fixed("column settings aren't stored", "Table column widths and styles were left out."),
  "table-merged-cells": fixed("merged cells became blank cells", "Merged table cells were split, leaving blank cells."),
  "title-first-only": fixed("only the first title is kept", "A page with several titles kept only the first."),

  // CSV.
  "header-blank": fixed("blank column name", "A column had no name and was given one."),
  "header-row-longer": fixed("row longer than the header", "A row had more cells than there are columns; the extra cells became new columns."),
  "header-invisible": fixed("column name has no visible characters", "A column name had no visible characters and was given one."),
  "header-adjusted": fixed("column name adjusted", "A column name was adjusted to be valid."),
  "header-duplicate": fixed("duplicate column name", "Two columns had the same name; one was renamed."),
  "delimiter-unsure": { text: ({ note }: { note: string }) => note, plain: "We weren't sure what separates the columns; check that they line up." },
  "delimiter-one-column": fixed("one column", "The file has a single column."),
  "quote-unterminated": fixed("unterminated quote runs to the end of the file", "A quoted cell was never closed, so the rest of the file went into it."),
  "quote-trailing-text": fixed("text after a closing quote", "A cell had text after its closing quote, which was kept."),
  "cell-brackets": fixed("double brackets around a cell left out", "Table cells written as links in double brackets were read as the names in them, and aren't links."),
  "row-blank": fixed("blank line kept as an empty row", "A blank line became an empty row."),
  "row-short": fixed("short row padded with empty cells", "A row had fewer cells than there are columns; the missing ones are empty."),
  "row-long": fixed("row longer than the header", "A row had more cells than there are columns."),
  "column-uncertain": { text: ({ note }: { note: string }) => note, plain: "We guessed this column's type; the team should confirm it." },
  "column-needs-confirmation": fixed("needs confirmation", "We guessed this column's type; the team should confirm it."),
  "formula-text": { text: ({ count }: { count: number }) => `${count} cells look like spreadsheet formulas and stay text`, plain: "Cells that look like spreadsheet formulas were kept as their text, not calculated." },
} satisfies Record<string, Entry<never>>;

export type ReasonCode = keyof typeof REASONS;
type ParamsOf<C extends ReasonCode> = Parameters<(typeof REASONS)[C]["text"]>;

/** A coded reason with its stored text. */
export type Reason = { code: ReasonCode; text: string };

export function because<C extends ReasonCode>(code: C, ...params: ParamsOf<C>): Reason {
  const entry = REASONS[code] as { text: (...args: ParamsOf<C>) => string };
  return { code, text: entry.text(...params) };
}

/** The sentence a team reads for a reason. */
export const plainReason = (code: ReasonCode): string => REASONS[code].plain;
