// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pick, pickNow } from "../ui/testing.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * What is pressed the moment a place is drawn stays done (decision 0165). Going somewhere closes what was open over the
 * last place; closed a moment after the drawing, that would undo a press made in between.
 */
let narrow = false;
beforeEach(() => {
  narrow = false;
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ media: query, matches: query === "(max-width: 720px)" && narrow, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TWO: Account = {
  ...ACCOUNT,
  features: ["workspaces"],
  workspaces: [
    { id: "w_1", name: "Studio", role: "owner" },
    { id: "w_2", name: "Lab", role: "owner" },
  ],
};

/** The workspace on Alpha, with an address that moves as in the app. */
async function setup(path = "/p/p_a") {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha", sortKey: "a1" }), page({ id: "p_b", title: "Beta", sortKey: "a2" })], TWO);
  const { connect } = fakeConnector();
  let go!: (path: string) => void;
  let early: { shown: () => boolean; press: () => void } | null = null;
  let pressed = 0;
  // Called as each drawing is on the screen, before what React leaves for after it: the earliest a press could come.
  const onRender = () => {
    if (early === null || !early.shown()) return;
    const { press } = early;
    early = null;
    pressed++;
    press();
  };
  function World() {
    const [at, setAt] = useState(path);
    go = setAt;
    return (
      <Profiler id="workspace" onRender={onRender}>
        <Workspace api={api} connect={connect} rows={rows} path={at} navigate={setAt} />
      </Profiler>
    );
  }
  render(<World />);
  await screen.findByRole("link", { name: "Alpha", hidden: true });
  return {
    go: (to: string) => act(() => go(to)),
    /** Presses once, as soon as `shown`. */
    asSoonAs: (shown: () => boolean, press: () => void) => void (early = { shown, press }),
    pressed: () => pressed,
  };
}
const title = () => (screen.queryByLabelText("Page title") as HTMLInputElement | null)?.value;
const onBeta = () => title() === "Beta";
const list = () => screen.getByRole("navigation", { name: "Pages", hidden: true });
const isOpen = () => list().classList.contains("open");
const opener = () => screen.getByRole("button", { name: /^Pages/, hidden: true });
const dialog = (name: string | RegExp) => screen.queryByRole("dialog", { name });
/** What an open menu offers by this name. */
const item = (name: string) => screen.getAllByRole("menuitem").find((i) => i.querySelector(".words")?.textContent === name)!;

describe("positive", () => {
  it("opens the page list on a phone for a tap on Pages as a page is drawn", async () => {
    narrow = true;
    const s = await setup();
    s.asSoonAs(onBeta, () => fireEvent.click(opener()));
    s.go("/p/p_b");
    expect([s.pressed(), title()]).toEqual([1, "Beta"]);
    expect(isOpen()).toBe(true);
  });

  it("opens the Share dialog for a press as its page is drawn", async () => {
    const s = await setup();
    s.asSoonAs(onBeta, () => fireEvent.click(screen.getByRole("button", { name: "Share" })));
    s.go("/p/p_b");
    expect(s.pressed()).toBe(1);
    expect(dialog(/Beta/)).not.toBeNull();
  });

  it.each([
    ["From a template", "Start a page"],
    ["New workspace…", "New workspace"],
  ])("opens what %s opens, chosen from an open menu as another page is drawn", async (name, opens) => {
    const s = await setup();
    fireEvent.click(name === "From a template" ? screen.getByRole("button", { name: "New" }) : document.querySelector(".workspace-menu")!);
    s.asSoonAs(onBeta, () => fireEvent.click(item(name)));
    s.go("/p/p_b");
    expect(s.pressed()).toBe(1);
    expect(dialog(opens)).not.toBeNull();
  });

  it("opens search for a press as another workspace is drawn", async () => {
    const s = await setup();
    s.asSoonAs(() => document.querySelector(".workspace-menu")?.textContent?.includes("Lab") === true, () => fireEvent.keyDown(window, { key: "k", ctrlKey: true }));
    fireEvent.click(document.querySelector(".workspace-menu")!);
    fireEvent.click(screen.getAllByRole("menuitemradio").find((i) => i.textContent?.includes("Lab"))!);
    await waitFor(() => expect(s.pressed()).toBe(1));
    expect(dialog(/Search/)).not.toBeNull();
  });
});

describe("negative", () => {
  it("still closes what was open over the last page when another opens", async () => {
    const s = await setup();
    await waitFor(() => expect(title()).toBe("Alpha"));
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(dialog(/Alpha/)).not.toBeNull();
    s.go("/p/p_b");
    expect(dialog(/Alpha|Beta/)).toBeNull();
    await pick("From a template");
    expect(dialog("Start a page")).not.toBeNull();
    s.go("/p/p_a");
    expect(dialog("Start a page")).toBeNull();
    pickNow("New workspace…");
    expect(dialog("New workspace")).not.toBeNull();
    s.go("/p/p_b");
    expect(dialog("New workspace")).toBeNull();
  });

  it("still closes the page list on a phone once a page opens, with nothing pressed", async () => {
    narrow = true;
    const s = await setup();
    fireEvent.click(opener());
    expect(isOpen()).toBe(true);
    s.go("/p/p_b");
    expect(isOpen()).toBe(false);
  });
});

describe("edge cases", () => {
  it("keeps the page list open for two taps in a row, and lets the next page close it", async () => {
    narrow = true;
    const s = await setup();
    s.asSoonAs(onBeta, () => {
      fireEvent.click(opener());
      fireEvent.click(opener());
    });
    s.go("/p/p_b");
    expect(isOpen()).toBe(true);
    s.go("/p/p_a");
    expect(isOpen()).toBe(false);
    expect(within(list()).getByRole("link", { name: "Alpha", hidden: true })).toBeTruthy();
  });
});
