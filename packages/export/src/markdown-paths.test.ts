import { parseDoc } from "@workspace/editor";
import { describe, expect, it } from "vitest";
import { writeMarkdown, type Names, type Paths } from "./markdown.ts";

/**
 * The export dialect (docs/design/workspace-export.md, "Page text"): with `Paths`, pages and files are linked by
 * relative address, and anything outside the export is written as text, never by its id or address.
 */

const names: Names = { user: (id) => (id === "u1" ? "Ada" : null), page: (id) => (id === "p1" ? "Plans" : null) };
const paths: Paths = { page: (id) => (id === "p1" ? "Plans/index.md" : null), file: (id) => (id === "a_inexport00000000" ? "_files/ab/ab/x.png" : null) };
const doc = (...content: unknown[]) => parseDoc({ type: "doc", content });
const para = (...content: unknown[]) => ({ type: "paragraph", attrs: { id: "b9" }, content });

describe("positive", () => {
  it("links a page, a page mention and a file by their paths", () => {
    const out = writeMarkdown(
      doc(
        { type: "pageLink", attrs: { id: "b1", pageId: "p1" } },
        para({ type: "text", text: "see " }, { type: "mention", attrs: { kind: "page", targetId: "p1" } }),
        { type: "image", attrs: { id: "b2", attachmentId: "a_inexport00000000", url: null, alt: "pic", width: null } },
        { type: "file", attrs: { id: "b3", attachmentId: "a_inexport00000000", name: "x.png", size: 1 } },
      ),
      names,
      paths,
    );
    expect(out.markdown).toBe("[Plans](Plans/index.md)\n\nsee [Plans](Plans/index.md)\n\n![pic](_files/ab/ab/x.png)\n\n[x.png](_files/ab/ab/x.png)");
  });

  it("keeps the agent dialect for people and dates", () => {
    const out = writeMarkdown(doc(para({ type: "mention", attrs: { kind: "user", targetId: "u1" } }, { type: "text", text: " " }, { type: "mention", attrs: { kind: "date", targetId: "2026-12-24" } })), names, paths);
    expect(out.markdown).toBe("[\\@Ada](fw-mention:user/u1) [2026-12-24](fw-mention:date/2026-12-24)");
  });
});

describe("negative", () => {
  it("writes a page or file outside the export as text, with no id or link", () => {
    const out = writeMarkdown(
      doc(
        { type: "pageLink", attrs: { id: "b1", pageId: "secret" } },
        para({ type: "mention", attrs: { kind: "page", targetId: "secret" } }),
        { type: "image", attrs: { id: "b2", attachmentId: "a_elsewhere0000000", url: null, alt: "theirs", width: null } },
        { type: "file", attrs: { id: "b3", attachmentId: "a_elsewhere0000000", name: "plan.pdf", size: 1 } },
      ),
      names,
      paths,
    );
    expect(out.markdown).toBe("a page\n\na page\n\ntheirs\n\nplan.pdf");
    expect(out.markdown).not.toContain("secret");
    expect(out.markdown).not.toContain("a_elsewhere");
  });
});

describe("edge cases", () => {
  it("names an image with no alt text, and escapes text that would be syntax", () => {
    const out = writeMarkdown(
      doc({ type: "image", attrs: { id: "b2", attachmentId: "a_elsewhere0000000", url: null, alt: "", width: null } }, { type: "file", attrs: { id: "b3", attachmentId: "a_elsewhere0000000", name: "# not a heading", size: 1 } }),
      names,
      paths,
    );
    expect(out.markdown).toBe("an image\n\n\\# not a heading");
  });

  it("leaves an image from the web as it was", () => {
    const out = writeMarkdown(doc({ type: "image", attrs: { id: "b2", attachmentId: null, url: "https://example.com/a.png", alt: "web", width: null } }), names, paths);
    expect(out.markdown).toBe("![web](https://example.com/a.png)");
  });
});
