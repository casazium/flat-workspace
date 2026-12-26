// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickNow, signOut, signOutOnceShown } from "../ui/testing.ts";
import * as Y from "yjs";
import { ApiError, SIGN_OUT_PENDING_CODE, SIGN_OUT_PENDING_KEY, type Account } from "./api.ts";
import { ATTACHMENT_CACHE, OWNER_KEY } from "../attachments/cache.ts";
import { pastedOn } from "../attachments/pasted.ts";
import { SNAPSHOT_KEY } from "../offline/local.ts";
import { memoryLocal } from "../offline/testing.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { SCHEMA, SIGN_OUT_PENDING_TEXT, SIGN_OUT_RETRY_MS, Workspace } from "./Workspace.tsx";

/**
 * Signing out when the server can't be reached, and what stays when a session ends (M7 PR 6d; decision 0098). The
 * device is cleared at once and the sign-out sent later; a session that ends keeps only changes not yet uploaded.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const EMPTY = Y.encodeStateAsUpdate(new Y.Doc());
const mine = (p: string) => `fw1:u_1:${SCHEMA}:${p}`;
const theirs = (user: string, p: string) => `fw1:${user}:${SCHEMA}:${p}`;
const left = (local: ReturnType<typeof memoryLocal>) => [...local.stored.keys()].sort();
/** Whose rows are noted to hold changes not yet uploaded. */
const noted = (local: ReturnType<typeof memoryLocal>) => [...local.unsentRows().keys()].sort();
const UNSENT_TEXT = /changes? on this device ha/;

function device(...names: string[]) {
  const local = memoryLocal();
  for (const n of names) local.stored.set(n, EMPTY);
  return local;
}

/** A workspace whose server answers `account`, with a sign-out that can be made to wait for the server. */
function open(local: ReturnType<typeof memoryLocal>, { account = ACCOUNT as Account | null, pending = false } = {}) {
  const world = fakeWorld([page({ id: "p_a", title: "Alpha" })], account);
  const state = { pending, reachable: true, reloads: 0 };
  world.api.signOutPending = () => state.pending;
  world.api.finishSignOut = async () => {
    if (!state.reachable) return false;
    state.pending = false;
    return true;
  };
  // While a sign-out waits, the API refuses everything that would use the session.
  const account0 = world.api.account;
  world.api.account = async () => (state.pending ? Promise.reject(new ApiError(401, "signed out on this device", SIGN_OUT_PENDING_CODE)) : account0());
  const { connect } = fakeConnector();
  render(<Workspace api={world.api} connect={connect} rows={world.rows} path="/" navigate={() => {}} local={local} reloadApp={() => void state.reloads++} />);
  return { ...world, state };
}
/** Makes the API's sign-out find the server unreachable, and note it. */
function offline(world: ReturnType<typeof open>) {
  world.state.reachable = false;
  world.api.signOut = async () => {
    world.api.calls.push("signOut");
    world.state.pending = true;
    return "pending";
  };
}
const notice = () => screen.queryByText(SIGN_OUT_PENDING_TEXT);

describe("positive", () => {
  it("signs out offline: clears the person's rows, copies and recent pages, and says the server will be told", async () => {
    // Someone else's copy with unsaved edits outlives a sign-in (M2 PR 13d), and this sign-out leaves it too.
    const local = device(mine("p_a"), theirs("u_2", "p_x"));
    local.markUnsent(theirs("u_2", "p_x"), true);
    local.rememberRecent?.("u_1", "w_1", "p_a");
    const world = open(local);
    await screen.findByText("Alpha");
    offline(world);
    signOut();
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(SIGN_OUT_PENDING_TEXT);
    expect(world.api.calls).toEqual(["signOut"]);
    expect(world.rows.latest().state.cleared).toBe(true);
    await waitFor(() => expect(left(local)).toEqual([theirs("u_2", "p_x")]));
    expect(local.recall()).toBeNull();
    expect(noted(local)).toEqual([]);
    expect(local.recent?.("u_1", "w_1")).toEqual([]);
  });

  it("tells the server as soon as the device is online again, and stops saying so", async () => {
    const world = open(memoryLocal());
    await screen.findByText("Alpha");
    offline(world);
    signOut();
    await screen.findByText(SIGN_OUT_PENDING_TEXT);
    world.state.reachable = true;
    await act(async () => void dispatchEvent(new Event("online")));
    await waitFor(() => expect(notice()).toBeNull());
    expect(world.state.pending).toBe(false);
  });

  it("stops saying so however the sign-out reaches the server, and tries again every half minute meanwhile", async () => {
    const world = open(memoryLocal());
    const heard: Array<() => void> = [];
    world.api.onSignOutSent = (listener) => (heard.push(listener), () => void heard.splice(heard.indexOf(listener), 1));
    await screen.findByText("Alpha");
    offline(world);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      signOut();
      await screen.findByText(SIGN_OUT_PENDING_TEXT);
      expect(heard).toHaveLength(1);
      // The server was down, not the device: no "online" event comes, and the timer tries again.
      world.state.reachable = true;
      await act(async () => void vi.advanceTimersByTime(SIGN_OUT_RETRY_MS - 1));
      expect(world.state.pending).toBe(true);
      await act(async () => void vi.advanceTimersByTime(1));
      await waitFor(() => expect(notice()).toBeNull());
      expect(world.state.pending).toBe(false);
      expect(heard).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the notice when the API says the pending sign-out was sent by another request", async () => {
    const world = open(memoryLocal());
    const heard: Array<() => void> = [];
    world.api.onSignOutSent = (listener) => (heard.push(listener), () => void heard.splice(heard.indexOf(listener), 1));
    await screen.findByText("Alpha");
    offline(world);
    signOut();
    await screen.findByText(SIGN_OUT_PENDING_TEXT);
    world.state.pending = false;
    await act(async () => heard[0]!());
    await waitFor(() => expect(notice()).toBeNull());
  });

  it("opens on the sign-in screen, saying so, while a sign-out made earlier still waits", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    local.markRowsUnsent("u_1", true);
    const world = open(local, { pending: true });
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(notice()).toBeTruthy();
    // Nothing is kept for later after a sign-out, even rows that were waiting to upload.
    expect(noted(local)).toEqual([]);
    expect(world.rows.swept.at(-1)).toBeNull();
    expect(world.rows.made).toHaveLength(0);
  });

  it("keeps the rows of the person last signed in, found signed out on opening, when they hold changes not yet uploaded", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    local.markRowsUnsent("u_1", true);
    const world = open(local, { account: null });
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(noted(local)).toEqual(["u_1"]);
    expect(world.rows.swept.at(-1)).toBe("u_1");
    expect(notice()).toBeNull();
  });

  it("notes whose rows hold changes not yet uploaded, and clears it once they're sent", async () => {
    const local = memoryLocal();
    const world = open(local);
    await screen.findByText("Alpha");
    expect(noted(local)).toEqual([]);
    pickNow("New page");
    await waitFor(() => expect(noted(local)).toEqual(["u_1"]));
    await act(async () => world.rows.latest().deliver());
    await waitFor(() => expect(noted(local)).toEqual([]));
  });
});

describe("negative", () => {
  it("doesn't treat a sign-out the server refused as offline: the device is kept, and the reason shown", async () => {
    const local = device(mine("p_a"));
    const world = open(local);
    await screen.findByText("Alpha");
    world.api.signOut = async () => Promise.reject(new ApiError(500, "the server failed"));
    signOut();
    expect((await screen.findByRole("alert")).textContent).toBe("the server failed");
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
    expect(world.rows.latest().state.cleared).toBe(false);
    expect(left(local)).toEqual([mine("p_a")]);
  });

  it("keeps the device when the sign-out can't be noted for later, and says why", async () => {
    const local = device(mine("p_a"));
    const world = open(local);
    await screen.findByText("Alpha");
    world.api.signOut = async () => Promise.reject(new ApiError(0, "can't reach the server, and this device can't keep a note to tell it later"));
    signOut();
    expect((await screen.findByRole("alert")).textContent).toContain("can't keep a note");
    expect(world.rows.latest().state.cleared).toBe(false);
    expect(world.state.pending).toBe(false);
  });

  it("keeps saying so while the device is still offline", async () => {
    const world = open(memoryLocal());
    await screen.findByText("Alpha");
    offline(world);
    signOut();
    await screen.findByText(SIGN_OUT_PENDING_TEXT);
    await act(async () => void dispatchEvent(new Event("online")));
    await new Promise((r) => setTimeout(r, 20));
    expect(notice()).toBeTruthy();
    expect(world.state.pending).toBe(true);
  });

  it("keeps no rows of someone found signed out on opening when nothing of theirs was waiting to upload", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    const world = open(local, { account: null });
    await screen.findByRole("heading", { name: "Sign in" });
    expect(noted(local)).toEqual([]);
    expect(world.rows.swept.at(-1)).toBeNull();
  });

  it("keeps the rows of anyone else whose changes wait, but not those of the person last signed in when theirs don't", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    local.markRowsUnsent("u_2", true);
    const world = open(local, { account: null });
    await screen.findByRole("heading", { name: "Sign in" });
    expect(noted(local)).toEqual(["u_2"]);
    expect([world.rows.swept, world.rows.spared]).toEqual([[null], [["u_2"]]]);
  });
});

describe("edge cases", () => {
  it("loads again when another tab notes a sign-out, and not for any other note or its removal", async () => {
    const world = open(memoryLocal());
    await screen.findByText("Alpha");
    const note = (key: string, newValue: string | null) => act(async () => void dispatchEvent(new StorageEvent("storage", { key, newValue })));
    await note("fw1:recent:u_1:w_1", "[]");
    await note(SIGN_OUT_PENDING_KEY, null);
    expect(world.state.reloads).toBe(0);
    await note(SIGN_OUT_PENDING_KEY, "2026-12-17T12:00:00.000Z");
    expect(world.state.reloads).toBe(1);
  });

  it("loads again when someone else signs in from another tab, and not for its own person or anything unreadable (decision 0121)", async () => {
    const world = open(memoryLocal());
    await screen.findByText("Alpha");
    const signedIn = (newValue: string | null) => act(async () => void dispatchEvent(new StorageEvent("storage", { key: SNAPSHOT_KEY, newValue })));
    for (const same of ["not json", '{"user":{"id":"u_1","name":"Ada again"}}']) await signedIn(same);
    expect(world.state.reloads).toBe(0);
    await signedIn('{"user":{"id":"u_2","name":"Grace"}}');
    expect(world.state.reloads).toBe(1);
  });

  it("loads again when another tab signs out online, which leaves nobody noted as signed in (decision 0136)", async () => {
    const world = open(memoryLocal());
    await screen.findByText("Alpha");
    await act(async () => void dispatchEvent(new StorageEvent("storage", { key: SNAPSHOT_KEY, newValue: null })));
    expect(world.state.reloads).toBe(1);
  });

  it("doesn't load again when another tab signs out while this one shows nobody's workspace", async () => {
    const world = open(memoryLocal(), { account: null });
    await screen.findByRole("heading", { name: "Sign in" });
    await act(async () => void dispatchEvent(new StorageEvent("storage", { key: SNAPSHOT_KEY, newValue: null })));
    expect(world.state.reloads).toBe(0);
  });

  it("when its session ends because someone else signed in, loads again and leaves theirs alone", async () => {
    const local = memoryLocal();
    const world = open(local);
    await screen.findByText("Alpha");
    const sweeps = world.rows.swept.length;
    local.remember({ user: { id: "u_2", name: "Grace" } });
    await act(async () => world.rows.made[0]!.signOut());
    await waitFor(() => expect(world.state.reloads).toBe(1));
    expect(local.recall()?.user.id).toBe("u_2");
    expect(world.rows.swept).toHaveLength(sweeps);
  });

  it("loads again when the rows find someone else signed in, keeping what waits, though nobody else opened the app yet", async () => {
    const local = memoryLocal();
    local.markRowsUnsent("u_1", true);
    const world = open(local);
    await screen.findByText("Alpha");
    const sweeps = world.rows.swept.length;
    await act(async () => world.rows.made[0]!.signOut(true));
    expect(world.state.reloads).toBe(1);
    expect(world.rows.swept).toHaveLength(sweeps);
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
  });

  it("finishes a sign-out the app died in the middle of, rather than keep the changes they chose to delete (decision 0121)", async () => {
    const local = device(mine("p_a"), theirs("u_2", "p_c"));
    local.markUnsent(mine("p_a"), true);
    // Grace's waits to be sent, so Ada opening the app leaves it.
    local.markUnsent(theirs("u_2", "p_c"), true);
    const world = open(local);
    await screen.findByText("Alpha");
    pickNow("New page");
    await waitFor(() => expect(noted(local)).toEqual(["u_1"]));
    // The server ends the session, and the app is gone before the device is cleared.
    world.rows.latest().clear = () => new Promise(() => {});
    signOut();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out anyway" }));
    await waitFor(() => expect(local.discards()).toEqual(["u_1"]));
    cleanup();
    const next = open(local, { account: null });
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(next.rows.removed).toEqual(["u_1"]);
    expect([noted(local), local.discards(), left(local)]).toEqual([[], [], [theirs("u_2", "p_c")]]);
    expect(next.rows.spared.at(-1)).toEqual([]);
  });

  it("doesn't open, offline, the copy of someone whose sign-out was cut short", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    local.markDiscard("u_1", true);
    const world = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    world.api.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    render(<Workspace api={world.api} connect={fakeConnector().connect} rows={world.rows} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(world.rows.made).toHaveLength(0);
    expect(local.recall()).toBeNull();
  });

  it("takes the note of a sign-out back when the server refuses it, so nothing is deleted later", async () => {
    const local = memoryLocal();
    const world = open(local);
    await screen.findByText("Alpha");
    const during: string[][] = [];
    world.api.signOut = async () => (during.push(local.discards()), Promise.reject(new ApiError(500, "the server failed")));
    signOut();
    await screen.findByRole("alert");
    expect([during, local.discards()]).toEqual([[["u_1"]], []]);
  });

  it("doesn't renew an old note when a session is found ended: what it was about has expired", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    local.markRowsUnsent("u_1", true, Date.now() - 40 * 86_400_000);
    const world = open(local, { account: null });
    await screen.findByRole("heading", { name: "Sign in" });
    expect([world.rows.swept, noted(local)]).toEqual([[null], []]);
    cleanup();
    // A recent one keeps its time too.
    const at = Date.now() - 2 * 86_400_000;
    local.remember({ user: { id: "u_1", name: "Ada" } });
    local.markRowsUnsent("u_1", true, at);
    open(local, { account: null });
    await screen.findByRole("heading", { name: "Sign in" });
    expect(local.unsentRows().get("u_1")).toBe(at);
  });

  it("asks before a sign-out from the terms deletes changes that wait, and clears only that person's (decision 0121)", async () => {
    const local = memoryLocal();
    for (const u of ["u_1", "u_2"]) local.markRowsUnsent(u, true);
    const world = open(local, { account: { ...ACCOUNT, termsAccepted: false } });
    await signOutOnceShown();
    expect((await screen.findByRole("alertdialog")).textContent).toContain("Changes on this device haven't reached the server yet. Signing out deletes them.");
    expect([...document.querySelectorAll("[role=alertdialog] button")].map((b) => `${b.textContent}: ${b.className}`)).toEqual(["Stay signed in: ", "Sign out anyway: danger"]);
    fireEvent.click(screen.getByRole("button", { name: "Stay signed in" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect([world.api.calls, noted(local)]).toEqual([[], ["u_1", "u_2"]]);
    signOut();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out anyway" }));
    await screen.findByRole("heading", { name: "Sign in" });
    expect([noted(local), world.rows.spared.at(-1), local.discards()]).toEqual([["u_2"], ["u_2"], []]);
  });

  it("says whose pages it opens, online and offline, so no page is sent as someone else's (decision 0121)", async () => {
    const local = memoryLocal();
    const online = open(local);
    await screen.findByText("Alpha");
    expect([online.api.workspace(), online.api.person()]).toEqual(["w_1", "u_1"]);
    cleanup();
    const world = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    world.api.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    render(<Workspace api={world.api} connect={fakeConnector().connect} rows={world.rows} path="/" navigate={() => {}} local={local} />);
    await waitFor(() => expect([world.api.workspace(), world.api.person()]).toEqual(["w_1", "u_1"]));
  });

  it("notes a deleted account before asking, and takes the note back when it's refused (decision 0121)", async () => {
    const local = memoryLocal();
    const world = open(local, { account: { ...ACCOUNT, termsAccepted: false } });
    const during: string[][] = [];
    world.api.deleteAccount = async () => (during.push(local.discards()), Promise.reject(new ApiError(500, "the server failed")));
    cleanup();
    render(<Workspace api={world.api} connect={fakeConnector().connect} rows={world.rows} path="/" navigate={() => {}} local={local} />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    await waitFor(() => expect(during).toEqual([["u_1"]]));
    await waitFor(() => expect(local.discards()).toEqual([]));
  });

  it("loads the workspace once, however often it's drawn, with the browser's own reload", async () => {
    const world = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    const { connect } = fakeConnector();
    const screenOf = () => <Workspace api={world.api} connect={connect} rows={world.rows} path="/" navigate={() => {}} local={memoryLocalOnce} />;
    const memoryLocalOnce = memoryLocal();
    const { rerender } = render(screenOf());
    await screen.findByText("Alpha");
    rerender(screenOf());
    rerender(screenOf());
    await new Promise((r) => setTimeout(r, 20));
    expect(world.rows.made).toHaveLength(1);
  });

  it("when a session ends, deletes that person's other copies, recent pages and kept files, but not unsaved copies or anyone else's", async () => {
    const deleted: string[] = [];
    vi.stubGlobal("caches", { delete: async (name: string) => (deleted.push(name), true) });
    const local = device(mine("p_a"), mine("p_b"), theirs("u_2", "p_c"));
    local.markUnsent(mine("p_a"), true);
    local.rememberRecent?.("u_1", "w_1", "p_b");
    local.remember({ user: { id: "u_1", name: "Ada" } });
    local.markRowsUnsent("u_1", true);
    localStorage.setItem(OWNER_KEY, "u_1");
    pastedOn("p_a").add(["a_1"]);
    open(local, { account: null });
    await screen.findByRole("heading", { name: "Sign in" });
    await waitFor(() => expect(left(local)).toEqual([mine("p_a"), theirs("u_2", "p_c")]));
    // Kept with the page's unsaved text, and whose they are (decision 0160).
    expect([pastedOn("p_a").list(), localStorage.getItem(OWNER_KEY)]).toEqual([["a_1"], "u_1"]);
    expect(local.recent?.("u_1", "w_1")).toEqual([]);
    await waitFor(() => expect(deleted).toContain(ATTACHMENT_CACHE));
    expect(noted(local)).toEqual(["u_1"]);
  });

  it("keeps the rows of a session that ends while open when their changes can't be counted", async () => {
    const local = memoryLocal();
    const world = open(local);
    await screen.findByText("Alpha");
    world.rows.made[0]!.rows.unsent = async () => Promise.reject(new Error("database closed"));
    await act(async () => world.rows.made[0]!.signOut());
    await screen.findByRole("heading", { name: "Sign in" });
    expect(noted(local)).toEqual(["u_1"]);
  });

  it("asks about changes not yet uploaded before an offline sign-out, as before", async () => {
    const world = open(memoryLocal());
    await screen.findByText("Alpha");
    pickNow("New page");
    await waitFor(() => expect(world.rows.latest().queue).toHaveLength(1));
    offline(world);
    signOut();
    expect((await screen.findByRole("alertdialog")).textContent).toMatch(UNSENT_TEXT);
    expect(world.api.calls).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Sign out anyway" }));
    await screen.findByText(SIGN_OUT_PENDING_TEXT);
    expect(world.rows.latest().state.cleared).toBe(true);
  });

  it("forgets whose rows held changes not yet uploaded once they sign out anyway", async () => {
    const local = memoryLocal();
    const world = open(local);
    await screen.findByText("Alpha");
    pickNow("New page");
    await waitFor(() => expect(noted(local)).toEqual(["u_1"]));
    offline(world);
    signOut();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out anyway" }));
    await screen.findByText(SIGN_OUT_PENDING_TEXT);
    expect(noted(local)).toEqual([]);
  });

  it("keeps nothing when the session is found ended while a sign-out waits, even changes not yet uploaded", async () => {
    // The sign-out was noted, then clearing the device failed: the rows' next token request finds the session ended.
    const local = memoryLocal();
    const world = open(local);
    await screen.findByText("Alpha");
    pickNow("New page");
    await waitFor(() => expect(world.rows.latest().queue).toHaveLength(1));
    world.state.pending = true;
    await act(async () => world.rows.made[0]!.signOut());
    await screen.findByRole("heading", { name: "Sign in" });
    expect(noted(local)).toEqual([]);
    expect(world.rows.swept.at(-1)).toBeNull();
  });

  it("finishes signing out, unsaved text and all, when another tab notices the session's end first (decision 0136)", async () => {
    const local = device(mine("p_a"));
    local.markUnsent(mine("p_a"), true);
    const world = open(local);
    await screen.findByText("Alpha");
    let cleared!: () => void;
    const rows = world.rows.made[0]!.rows;
    const clear = rows.clear;
    rows.clear = () => new Promise<void>((r) => (cleared = r)).then(clear);
    signOut();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out anyway" }));
    await waitFor(() => expect(cleared).toBeTypeOf("function"));
    local.forget();
    await act(async () => void dispatchEvent(new StorageEvent("storage", { key: SNAPSHOT_KEY, newValue: null })));
    expect(world.state.reloads).toBe(0);
    await act(async () => cleared());
    await screen.findByRole("heading", { name: "Sign in" });
    expect([left(local), [...local.unsentCopies()], local.discards()]).toEqual([[], [], []]);
  });

  it("loads again as before once a sign-out the server refused is over", async () => {
    const world = open(memoryLocal());
    await screen.findByText("Alpha");
    world.api.signOut = async () => Promise.reject(new ApiError(500, "not now"));
    signOut();
    await screen.findByText(/not now/);
    await act(async () => void dispatchEvent(new StorageEvent("storage", { key: SNAPSHOT_KEY, newValue: null })));
    expect(world.state.reloads).toBe(1);
  });

  it("leaves another tab's note of a chosen sign-out alone when it finds the session ended", async () => {
    const local = memoryLocal();
    const world = open(local);
    await screen.findByText("Alpha");
    local.markDiscard("u_1", true);
    await act(async () => world.rows.made[0]!.signOut());
    await screen.findByRole("heading", { name: "Sign in" });
    expect(local.discards()).toEqual(["u_1"]);
  });
});
