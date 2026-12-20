import { writeWorkspace } from "@workspace/export/workspace";
import { archiveOf, goldenWorkspace, memorySink, memorySource } from "@workspace/export/workspace/testing";
import { describe, expect, it } from "vitest";
import { importFiles } from "../node.ts";
import { readWorkspaceExport, ExportFormatError } from "./read.ts";

/**
 * The layout read by any other tool (docs/design/workspace-export.md, "The layout"): with `_exact` deleted, our own
 * generic importer still makes pages, folders, links, images and a database per CSV. What it can't take back is
 * recorded here, so a change to either side that makes it worse fails.
 */

async function layout(keep: (path: string) => boolean = (p) => !p.startsWith("_exact/")) {
  const w = await goldenWorkspace();
  const sink = memorySink(w.bytes);
  await writeWorkspace(memorySource(w), sink);
  const files = [...sink.files].filter(([p]) => keep(p)).map(([path, bytes]) => ({ path, bytes }));
  return { files, bundle: await importFiles(files) };
}

describe("positive", () => {
  it("makes the tree of pages, a folder's index.md its own page", async () => {
    const { bundle } = await layout();
    const plans = bundle.pages.find((p) => p.path === "Plans/index.md")!;
    expect(plans.title).toBe("Plans");
    const q1 = bundle.pages.find((p) => p.path === "Plans/Q1.md")!;
    expect(q1.parentId).toBe(plans.id);
    // Front matter comes along as properties; "private" is just a key to a generic import, which keeps it.
    expect(Object.keys(bundle.pages.find((p) => p.path === "Mine.md")!.properties)).toContain("private");
  });

  it("takes a relative link to a page back as a link to that page", async () => {
    const { bundle } = await layout();
    const plans = bundle.pages.find((p) => p.path === "Plans/index.md")!;
    const q1 = JSON.stringify(bundle.pages.find((p) => p.path === "Plans/Q1.md")!.doc);
    expect(q1).toContain(`"kind":"page","targetId":"${plans.id}"`);
  });

  it("makes each CSV a database, its columns typed from what they hold", async () => {
    const { bundle } = await layout();
    const tasks = bundle.databases.find((d) => d.name === "Tasks")!;
    expect(tasks.rows).toHaveLength(3);
    const types = Object.fromEntries(tasks.columns.map((c) => [c.property.name, c.property.type]));
    expect(types).toMatchObject({ Due: "date", Urgent: "checkbox", Link: "url", Score: "number" });
    expect(bundle.databases.find((d) => d.name === "Projects")!.rows).toHaveLength(2);
  });

  it("takes the files a page links to as attachments", async () => {
    const { bundle } = await layout();
    const files = bundle.attachments.map((a) => a.path);
    expect(files.some((p) => p.endsWith("/diagram.png"))).toBe(true);
    expect(files.some((p) => p.endsWith("/report (final).pdf"))).toBe(true);
  });
});

describe("negative", () => {
  it("can't take back people, dates, toggles or callouts: they come back as text and quotes", async () => {
    const { bundle } = await layout();
    const q1 = JSON.stringify(bundle.pages.find((p) => p.path === "Plans/Q1.md")!.doc);
    expect(q1).toContain("@Ada Lovelace (fw-mention:user/u_ada)");
    expect(q1).not.toContain('"kind":"user"');
    expect(q1).toContain("[!TOGGLE]");
    expect(q1).toContain("[!CALLOUT 🔥]");
    expect(q1).not.toContain('"type":"toggle"');
  });

  it("isn't taken for our format once workspace.yaml is gone, nor read exactly without it", async () => {
    const { files } = await layout((p) => p !== "workspace.yaml");
    await expect(readWorkspaceExport(archiveOf(new Map(files.map((f) => [f.path, f.bytes]))))).rejects.toThrow(ExportFormatError);
  });
});

describe("edge cases", () => {
  it("reads a relation and a select as their text, and a database's schema file as an attachment", async () => {
    const { bundle } = await layout();
    const tasks = bundle.databases.find((d) => d.name === "Tasks")!;
    const types = Object.fromEntries(tasks.columns.map((c) => [c.property.name, c.property.type]));
    expect(types["Project"]).toBe("text");
    expect(bundle.attachments.map((a) => a.path)).toContain("Tasks/Tasks.schema.yaml");
  });

  it("keeps a branch moved under _deep as pages under a folder of that name", async () => {
    const { bundle } = await layout();
    expect(bundle.pages.some((p) => p.path.startsWith("_deep/"))).toBe(true);
    expect(bundle.pages.find((p) => p.path === "_deep")!.parentId).toBeNull();
  });
});
