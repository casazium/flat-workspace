// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ApiError, type Account } from "./api.ts";
import { ATTACHMENT_CACHE, OWNER_KEY } from "../attachments/cache.ts";
import { memoryLocal } from "../offline/testing.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { SCHEMA, Workspace } from "./Workspace.tsx";

/**
 * On sign-in the device keeps only the signed-in person's page copies, and other people's that hold unsaved edits
 * (M2 PR 13d). Opening offline or signed out deletes nothing of anyone's.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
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
    const shown = vi.spyOn(Element.prototype, "scrollIntoView");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    // Not without asking: the text is nowhere else.
    const ask = await screen.findByRole("alertdialog", { name: "Sign out with unsaved changes" });
    // Below its button, at the end of the page list: brought into view.
    expect(shown.mock.contexts).toEqual([ask]);
    shown.mockRestore();
    expect(ask.textContent).toContain("1 change on this device hasn't reached the server yet. Signing out deletes it.");
    expect(ask.textContent).toContain("Text written on “Alpha” is waiting. Open the page while you're online to send it.");
    expect(left(local)).toEqual([mine("p_a"), theirs("u_2", "p_b")]);
    fireEvent.click(within(ask).getByRole("button", { name: "Sign out anyway" }));
    await screen.findByRole("heading", { name: "Sign in" });
    expect(left(local)).toEqual([theirs("u_2", "p_b")]);
    expect([...local.unsentCopies().keys()]).toEqual([theirs("u_2", "p_b")]);
  });
});

describe("edge cases", () => {
  it("after an update with another schema, deletes the copies made before it, but not one with unsaved edits", async () => {
    const before = (p: string) => `fw1:u_1:0ldschema:${p}`;
    const local = device(before("p_a"), before("p_b"), "fw1:u_2:0ldschema:p_a");
    local.markUnsent(before("p_a"), true);
    local.markUnsent("fw1:u_2:0ldschema:p_a", true);
    open(local);
    await screen.findByText("Alpha");
    await waitFor(() => expect(left(local)).toEqual([before("p_a"), "fw1:u_2:0ldschema:p_a"]));
    expect(local.unsentCopies().size).toBe(2);
  });

  it("sends what such a copy holds once its page is opened, and deletes the copy", async () => {
    const before = `fw1:u_1:0ldschema:p_a`;
    const local = device();
    local.stored.set(before, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "written on the train" }] }] })));
    local.markUnsent(before, true);
    const { made } = open(local, { path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    expect(made[0]!.doc.getXmlFragment("body").toString()).toContain("written on the train");
    expect(left(local)).toEqual([mine("p_a")]);
    expect([...local.unsentCopies().keys()]).toEqual([mine("p_a")]);
    act(() => made[0]!.set("open", true));
    expect(local.unsentCopies().size).toBe(0);
  });

  it("keeps attachments for the person they were kept for: someone else's go at sign-in, and one's own at sign-out", async () => {
    const deleted: string[] = [];
    vi.stubGlobal("caches", { delete: async (name: string) => (deleted.push(name), true) });
    localStorage.setItem(OWNER_KEY, "u_2");
    open(device());
    await screen.findByText("Alpha");
    await waitFor(() => expect(deleted).toEqual([ATTACHMENT_CACHE]));
    expect(localStorage.getItem(OWNER_KEY)).toBe("u_1");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("heading", { name: "Sign in" });
    expect(deleted).toEqual([ATTACHMENT_CACHE, ATTACHMENT_CACHE]);
    expect(localStorage.getItem(OWNER_KEY)).toBeNull();
  });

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
