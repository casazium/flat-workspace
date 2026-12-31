// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { findSettingsLink, settingsLink, settingsListed } from "../ui/testing.ts";
import type { Imports, JobView } from "../imports/client.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { IMPORT_PATH, MEMBERS_PATH, SETTINGS_PATH } from "./settings.ts";
import { Workspace } from "./Workspace.tsx";

/** The import screen in the workspace (M4 PR 3): its sidebar link and route, for members only, with the places to import under. */
afterEach(cleanup);

const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });

function setup(role: Account["workspaces"][number]["role"] = "member", path = IMPORT_PATH, listed: JobView[] = []) {
  const { api, rows } = fakeWorld(
    [page({ id: "p_a", title: "Alpha" }), page({ id: "p_db", title: "Table", kind: "database" }), page({ id: "p_gone", title: "Gone", trashedAt: "2026-12-01T00:00:00.000Z" })],
    as(role),
  );
  const calls: string[] = [];
  const imports = { list: async () => (calls.push("list"), listed) } as unknown as Imports;
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} imports={imports} />;
  const rendered = render(view(path));
  return { visited, calls, go: (at: string) => rendered.rerender(view(at)) };
}

describe("positive", () => {
  it("opens the import screen from the list of Settings", async () => {
    const { visited } = setup("member", SETTINGS_PATH);
    const link = await findSettingsLink("Import");
    expect(link.getAttribute("aria-current")).toBeNull();
    fireEvent.click(link);
    expect(visited).toEqual([IMPORT_PATH]);
  });

  it("shows the screen at its path, offering pages to import under but not databases or the trash", async () => {
    const { calls } = setup("member");
    await screen.findByRole("heading", { name: "Import" });
    expect(settingsLink("Import")!.getAttribute("aria-current")).toBe("page");
    expect(calls).toEqual(["list"]);
    fireEvent.click(await screen.findByLabelText(/^The team/));
    const options = within(screen.getByLabelText(/^Put them/)).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["at the top level of the workspace", "under Alpha"]);
  });

  it("follows an open import, with a link back to what it made", async () => {
    const done: JobView = {
      id: "j_1",
      mine: true,
      state: "writing",
      destination: "page",
      parentId: "p_a",
      sourceKey: "Export",
      problem: null,
      files: { count: 1, bytes: 1, received: 1, incomplete: [] },
      progress: { batches: 4, done: 1 },
      preview: null,
      result: null,
      createdAt: "",
      finishedAt: null,
    };
    setup("owner", IMPORT_PATH, [done]);
    await screen.findByText("Moved part 1 of 4");
    expect(screen.getByText(/under “Alpha”/)).toBeTruthy();
    cleanup();
    // Once it's done, on to the people it's for.
    const { visited } = setup("owner", IMPORT_PATH, [{ ...done, state: "done", result: { counts: { pages: 1, databases: 0, rows: 0, attachments: 0 }, left: [] } }]);
    fireEvent.click(await screen.findByRole("button", { name: "Invite people" }));
    expect(visited).toEqual([MEMBERS_PATH]);
  });
});

describe("negative", () => {
  it("has no Import link or screen for a guest", async () => {
    const { calls } = setup("guest");
    await screen.findByText("Only the workspace's members can import.");
    expect(settingsListed()).toContain("General");
    expect(settingsLink("Import")).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("edge cases", () => {
  it("leaves the screen for a page and comes back to it", async () => {
    const { go, calls } = setup("member");
    await screen.findByRole("heading", { name: "Import" });
    go("/");
    expect(screen.queryByRole("heading", { name: "Import" })).toBeNull();
    go(IMPORT_PATH);
    await screen.findByRole("heading", { name: "Import" });
    expect(calls).toEqual(["list", "list"]);
  });
});
