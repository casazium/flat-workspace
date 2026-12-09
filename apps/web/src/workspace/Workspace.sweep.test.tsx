// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { ApiError, type Account } from "./api.ts";
import { memoryLocal } from "../offline/testing.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { SCHEMA, Workspace } from "./Workspace.tsx";

/**
 * On sign-in the device keeps only the signed-in person's page copies, and other people's that hold unsaved edits
 * (M2 PR 13d). Opening offline or signed out deletes nothing of anyone's.
 */

afterEach(cleanup);
const EMPTY = Y.encodeStateAsUpdate(new Y.Doc());
const mine = (p: string) => `fw1:u_1:${SCHEMA}:${p}`;
const theirs = (user: string, p: string) => `fw1:${user}:${SCHEMA}:${p}`;
const PAGES = () => [page({ id: "p_a", title: "Alpha" })];

function device(...names: string[]) {
  const local = memoryLocal();
  for (const n of names) local.stored.set(n, EMPTY);
  return local;
}
function open(local: ReturnType<typeof memoryLocal>, { account = ACCOUNT as Account | null, reachable = true, path = "/" } = {}) {
  const world = fakeWorld(PAGES(), account);
  if (!reachable) world.api.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
  const { connect, made } = fakeConnector();
  render(<Workspace api={world.api} connect={connect} rows={world.rows} path={path} navigate={() => {}} local={local} />);
  return { ...world, made };
}
const left = (local: ReturnType<typeof memoryLocal>) => [...local.stored.keys()].sort();

describe("positive", () => {
  it("deletes other people's copies on sign-in, M1's too, and keeps the signed-in person's and unsaved ones", async () => {
    const local = device(mine("p_a"), theirs("u_2", "p_a"), theirs("u_3", "p_x"), theirs("m_old_member", "p_a"));
    local.markUnsent(theirs("u_3", "p_x"), true);
    open(local);
    await screen.findByText("Alpha");
    await waitFor(() => expect(left(local)).toEqual([mine("p_a"), theirs("u_3", "p_x")]));
    expect([...local.unsentCopies().keys()]).toEqual([theirs("u_3", "p_x")]);
  });

  it("marks an open page's copy while an edit waits, and clears it once the server saves", async () => {
    const local = device();
    const { made } = open(local, { path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    expect(local.log).toContain(`open ${mine("p_a")}`);
    act(() => made[0]!.doc.getMap("edits").set("k", "typed"));
    expect([...local.unsentCopies().keys()]).toEqual([mine("p_a")]);
    act(() => made[0]!.set("open", true));
    expect(local.unsentCopies().size).toBe(0);
  });
});

describe("negative", () => {
  it("deletes nobody's copies when opening offline", async () => {
    const local = device(mine("p_a"), theirs("u_2", "p_a"));
    local.remember({ user: { id: "u_1", name: "Ada" } });
    open(local, { reachable: false });
    await screen.findByText("Alpha");
    expect(left(local)).toEqual([mine("p_a"), theirs("u_2", "p_a")]);
  });

  it("deletes nobody's copies when nobody is signed in", async () => {
    const local = device(theirs("u_2", "p_a"));
    open(local, { account: null });
    await screen.findByRole("heading", { name: "Sign in" });
    expect(left(local)).toEqual([theirs("u_2", "p_a")]);
  });

  it("on sign-out deletes the person's own copies with their marks, and leaves others' unsaved ones", async () => {
    const local = device(mine("p_a"), theirs("u_2", "p_b"));
    local.markUnsent(mine("p_a"), true);
    local.markUnsent(theirs("u_2", "p_b"), true);
    open(local);
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("heading", { name: "Sign in" });
    expect(left(local)).toEqual([theirs("u_2", "p_b")]);
    expect([...local.unsentCopies().keys()]).toEqual([theirs("u_2", "p_b")]);
  });
});

describe("edge cases", () => {
  it("still opens when the sweep fails", async () => {
    const local = device(theirs("u_2", "p_a"));
    local.purge = async () => Promise.reject(new Error("can't delete"));
    open(local);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(left(local)).toEqual([theirs("u_2", "p_a")]);
  });

  it("sweeps for an account in no workspace too", async () => {
    const local = device(theirs("u_2", "p_a"));
    local.markUnsent(theirs("u_2", "p_a"), true);
    local.stored.set(theirs("u_9", "p_z"), EMPTY);
    open(local, { account: { ...ACCOUNT, workspaces: [] } });
    await screen.findByRole("heading", { name: "No workspace yet" });
    await waitFor(() => expect(left(local)).toEqual([theirs("u_2", "p_a")]));
  });

  it("sweeps again on the next sign-in, after a spared copy's edits are saved elsewhere and its mark cleared", async () => {
    const local = device(theirs("u_2", "p_a"));
    local.markUnsent(theirs("u_2", "p_a"), true);
    open(local);
    await screen.findByText("Alpha");
    expect(left(local)).toEqual([theirs("u_2", "p_a")]);
    cleanup();
    local.markUnsent(theirs("u_2", "p_a"), false);
    open(local);
    await screen.findByText("Alpha");
    await waitFor(() => expect(left(local)).toEqual([]));
  });
});
