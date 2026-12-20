// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown, parseBlocks, safeHref } from "./markdown.tsx";

/** The Markdown our terms and privacy notice use (decision 0107). */

afterEach(cleanup);

describe("positive", () => {
  it("reads headings, paragraphs, lists with indented items, and tables", () => {
    const source = "# Title\n\nOne line\nand its wrap.\n\n## Part\n\n- first\n  - under it\n- second\n  wrapped\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n";
    expect(parseBlocks(source)).toEqual([
      { kind: "heading", level: 1, text: "Title" },
      { kind: "paragraph", text: "One line and its wrap." },
      { kind: "heading", level: 2, text: "Part" },
      { kind: "list", items: [{ text: "first", children: ["under it"] }, { text: "second wrapped", children: [] }] },
      { kind: "table", head: ["A", "B"], rows: [["1", "2"]] },
    ]);
  });

  it("shows bold, italic and safe links as elements", () => {
    render(<Markdown source={"### Small\n\n**Bold** and *soft*, see [the notice](/privacy) or [mail](mailto:support@decklepad.com)."} />);
    expect(screen.getByRole("heading", { level: 3, name: "Small" })).toBeTruthy();
    expect(screen.getByText("Bold").tagName).toBe("STRONG");
    expect(screen.getByText("soft").tagName).toBe("EM");
    expect(screen.getByRole("link", { name: "the notice" }).getAttribute("href")).toBe("/privacy");
    expect(screen.getByRole("link", { name: "mail" }).getAttribute("href")).toBe("mailto:support@decklepad.com");
  });

  it("draws a table with its header, and a nested list", () => {
    render(<Markdown source={"| Data | Kept |\n| --- | --- |\n| Codes | 10 minutes |\n\n- a\n  - b"} />);
    expect(screen.getAllByRole("columnheader").map((c) => c.textContent)).toEqual(["Data", "Kept"]);
    expect(screen.getAllByRole("cell").map((c) => c.textContent)).toEqual(["Codes", "10 minutes"]);
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["ab", "b"]);
  });
});

describe("negative", () => {
  it("never makes a link from an unsafe address, and never writes HTML", () => {
    for (const href of ["javascript:alert(1)", "data:text/html,x", "//evil.example", "/\\evil.example", "http://plain.example", "vbscript:x"]) expect(safeHref(href)).toBeNull();
    const { container } = render(<Markdown source={"[click](javascript:alert(1)) <img src=x onerror=alert(1)> <b>raw</b>"} />);
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img, b")).toBeNull();
    expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("leaves a table without its rule line as a paragraph", () => {
    expect(parseBlocks("| A | B |\n| 1 | 2 |")).toEqual([{ kind: "paragraph", text: "| A | B | | 1 | 2 |" }]);
  });
});

describe("edge cases", () => {
  it("makes nothing of an empty document, blank lines or rules, and handles Windows line ends", () => {
    expect(parseBlocks("")).toEqual([]);
    expect(parseBlocks("\n\n---\n\n")).toEqual([]);
    expect(parseBlocks("# A\r\n\r\nb\r\n")).toEqual([{ kind: "heading", level: 1, text: "A" }, { kind: "paragraph", text: "b" }]);
  });

  it("keeps Unicode, unmatched markers and a heading with no text as written", () => {
    expect(parseBlocks("Ünïcode — “quotes” ✓ *open and ** half")).toEqual([{ kind: "paragraph", text: "Ünïcode — “quotes” ✓ *open and ** half" }]);
    expect(parseBlocks("#\n####  four")).toEqual([{ kind: "paragraph", text: "# ####  four" }]);
    // A heading's marker with only spaces after it is text, and ends (it once looped forever).
    expect(parseBlocks("# ")).toEqual([{ kind: "paragraph", text: "#" }]);
    expect(parseBlocks("text\n##  \n###\t")).toEqual([{ kind: "paragraph", text: "text ## ###" }]);
  });

  it("ends a paragraph at a heading or list that follows it directly, and wraps a nested item", () => {
    expect(parseBlocks("text\n## H\nmore\n- item\n  - child\n    wrapped child")).toEqual([
      { kind: "paragraph", text: "text" },
      { kind: "heading", level: 2, text: "H" },
      { kind: "paragraph", text: "more" },
      { kind: "list", items: [{ text: "item", children: ["child wrapped child"] }] },
    ]);
  });

  it("nests bold inside a link, and shows a table with no rows and a single cell", () => {
    render(<Markdown source={"[**strong link**](https://example.com)\n\n| Only |\n| --- |"} />);
    expect(screen.getByRole("link").querySelector("strong")?.textContent).toBe("strong link");
    expect(screen.getAllByRole("columnheader")).toHaveLength(1);
    expect(screen.queryAllByRole("cell")).toHaveLength(0);
  });
});
