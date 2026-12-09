// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkspaceLinkRow } from "../rows/queries.ts";
import { makerName, whyClosed, WorkspaceLinks, type WorkspaceLinksProps } from "./WorkspaceLinks.tsx";

/** The workspace's links screen (M2 PR 12d); Workspace.linklist.test.tsx runs it in the workspace on synced rows. */
afterEach(cleanup);

const link = (id: string, over: Partial<WorkspaceLinkRow> = {}): WorkspaceLinkRow => ({
  id,
  pageId: `p_${id}`,
  title: `Page ${id}`,
  trashed: false,
  createdBy: "u_a",
  name: "Ada",
  role: "member",
  createdAt: "2026-12-01T12:00:00.000Z",
  revokedAt: null,
  lastViewedAt: null,
  ...over,
});

function setup(over: Partial<WorkspaceLinksProps> = {}) {
  const calls: string[] = [];
  const props: WorkspaceLinksProps = {
    workspaceName: "Studio",
    links: [],
    enabled: true,
    onSwitch: (on) => calls.push(`switch ${on}`),
    onRevoke: (id) => calls.push(`revoke ${id}`),
    openPage: (id) => calls.push(`open ${id}`),
    day: (iso) => iso.slice(0, 10),
    ...over,
  };
  render(<WorkspaceLinks {...props} />);
  return { calls };
}
const rows = (name: string) =>
  within(screen.getByRole("list", { name }))
    .getAllByRole("listitem")
    .map((li) => li.querySelector(".name")!.textContent);

describe("positive", () => {
  it("lists live and revoked links with their pages, makers, views and revocations", () => {
    setup({ links: [link("a", { lastViewedAt: "2026-12-03T00:00:00.000Z" }), link("b", { revokedAt: "2026-12-04T00:00:00.000Z", lastViewedAt: "2026-12-02T00:00:00.000Z" })] });
    expect(screen.getByRole("heading", { name: "Links in Studio" })).toBeTruthy();
    expect(rows("Live links")).toEqual(["Page a made by Ada on 2026-12-01 · last opened 2026-12-03"]);
    expect(rows("Revoked links")).toEqual(["Page b made by Ada on 2026-12-01 · revoked 2026-12-04 · last opened 2026-12-02"]);
    expect(within(screen.getByRole("list", { name: "Revoked links" })).queryByRole("button")).toBeNull();
  });

  it("switches links off and on, and revokes a live link", () => {
    const t = setup({ links: [link("a")] });
    const box = screen.getByRole("checkbox", { name: "Let members share pages by link" }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Revoke the link to Page a made by Ada on 2026-12-01" }));
    expect(t.calls).toEqual(["switch false", "revoke a"]);
  });

  it("opens a link's page from the list", () => {
    const t = setup({ links: [link("a")] });
    // The app opens it in place: the browser doesn't follow the href.
    expect(fireEvent.click(screen.getByRole("link", { name: "Page a" }))).toBe(false);
    expect(t.calls).toEqual(["open p_a"]);
  });
});

describe("negative", () => {
  it("says why a live link opens nothing: links off, its maker gone or a guest, its page gone or in the trash", () => {
    const base = link("x");
    expect(whyClosed(base, true)).toBeNull();
    expect(whyClosed(base, false)).toBe("links are off");
    expect(whyClosed(link("x", { role: null }), true)).toBe("its maker left");
    expect(whyClosed(link("x", { role: "guest" }), true)).toBe("its maker is a guest");
    expect(whyClosed(link("x", { title: null }), true)).toBe("its page is gone");
    expect(whyClosed(link("x", { trashed: true }), true)).toBe("its page is in the trash");
    setup({ links: [link("a", { role: null, name: "" }), link("b", { trashed: true })] });
    expect(rows("Live links")).toEqual([
      "Page a made by a former member on 2026-12-01 · not opened yet · doesn't open: its maker left",
      "Page b made by Ada on 2026-12-01 · not opened yet · doesn't open: its page is in the trash",
    ]);
  });

  it("says, with links off, that none opens and what turning them back on does", () => {
    const t = setup({ enabled: false, links: [link("a")] });
    expect(screen.getByText(/No link to a page in this workspace opens/)).toBeTruthy();
    expect(rows("Live links")[0]).toContain("doesn't open: links are off");
    fireEvent.click(screen.getByRole("checkbox"));
    expect(t.calls).toEqual(["switch true"]);
  });
});

describe("edge cases", () => {
  it("shows an empty list, a page no longer here without a link, an untitled page, and a link made just now", () => {
    setup();
    expect(screen.getByText("No live links.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Revoked" })).toBeNull();
    cleanup();
    setup({ links: [link("a", { title: null }), link("b", { title: "  ", createdAt: null })] });
    expect(rows("Live links")).toEqual(["A page no longer here made by Ada on 2026-12-01 · not opened yet · doesn't open: its page is gone", "Untitled made by Ada, just now · not opened yet"]);
    expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual(["Untitled"]);
  });

  it("names a maker with no name Someone, and one no longer in the workspace a former member", () => {
    expect(makerName({ name: " ", role: "member" })).toBe("Someone");
    expect(makerName({ name: "Bo", role: null })).toBe("a former member");
    expect(makerName({ name: "Bo", role: "guest" })).toBe("Bo");
  });
});
