// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Exports } from "../exports/client.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { EXPORT_PATH, Workspace } from "./Workspace.tsx";

/** The export screen in the workspace (decision 0120): its sidebar link and route, for owners, admins and members. */
afterEach(cleanup);

const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });

function setup(role: Account["workspaces"][number]["role"] = "member", path = EXPORT_PATH) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], as(role));
  const calls: string[] = [];
  const exports = { list: async () => (calls.push("list"), { scope: role === "member" ? "private" : "workspace", left: 3, exports: [] }) } as unknown as Exports;
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} exports={exports} />;
  const rendered = render(view(path));
  return { visited, calls, go: (at: string) => rendered.rerender(view(at)) };
}

describe("positive", () => {
  it("opens the export screen from the sidebar's Export link, for a member too", async () => {
    const { visited } = setup("member", "/");
    const link = await within(await screen.findByRole("navigation", { name: "Pages" })).findByRole("link", { name: "Export" });
    fireEvent.click(link);
    expect(visited).toEqual([EXPORT_PATH]);
  });

  it("shows the screen at its path, naming the workspace", async () => {
    setup("owner");
    await screen.findByRole("heading", { name: "Export" });
    expect(await screen.findByText(/A copy of Studio as one ZIP/)).toBeTruthy();
    expect(within(screen.getByRole("navigation", { name: "Pages" })).getByRole("link", { name: "Export" }).getAttribute("aria-current")).toBe("page");
  });
});

describe("negative", () => {
  it("has no Export link or screen for a guest", async () => {
    const { calls } = setup("guest");
    await screen.findByText("Only the workspace's members can export.");
    expect(within(screen.getByRole("navigation", { name: "Pages" })).queryByRole("link", { name: "Export" })).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("edge cases", () => {
  it("leaves the screen for a page and comes back to it, reading the exports again", async () => {
    const { go, calls } = setup("member");
    await screen.findByRole("button", { name: "Export my Private pages" });
    go("/");
    expect(screen.queryByRole("heading", { name: "Export" })).toBeNull();
    go(EXPORT_PATH);
    await screen.findByRole("button", { name: "Export my Private pages" });
    expect(calls).toEqual(["list", "list"]);
  });
});
