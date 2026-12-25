// @vitest-environment happy-dom
import { act, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountSite } from "./mount.tsx";
import { PAGES } from "./pages.tsx";
import { documentOf } from "./prerender.tsx";

const APP = "https://app.example.com";
/** The built page's body, as a browser would have it before the script runs. */
const load = (path: string, app: string | null = APP) => {
  const html = documentOf(PAGES.find((p) => p.path === path)!, app);
  document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(html)![1]!.replace(/<script[\s\S]*?<\/script>/g, "");
};
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (errors = vi.spyOn(console, "error").mockImplementation(() => {})));
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
});
/** Takes the page over, checking it's the same elements: React throws them away when what it finds isn't what it expects. */
async function takeOver() {
  const h1 = document.querySelector("h1");
  let root!: ReturnType<typeof mountSite>;
  await act(async () => void (root = mountSite(document)));
  expect(document.querySelector("h1")).toBe(h1);
  expect(h1).not.toBeNull();
  expect(errors).not.toHaveBeenCalled();
  return root;
}
const shown = (id: string) => document.querySelector(`[data-testid="${id}"]`)!.textContent;

describe("positive", () => {
  it("takes the home page over as it was written, and its slider works", async () => {
    load("/");
    expect(shown("price")).toBe("$99");
    const root = await takeOver();
    act(() => void fireEvent.change(document.querySelector('input[type="range"]')!, { target: { value: "8" } }));
    expect(shown("price")).toBe("$39");
    act(() => root.unmount());
  });

  it("takes the calculator over as it was written, and its fields work", async () => {
    load("/pricing");
    expect(shown("current")).toBe("$300");
    const root = await takeOver();
    act(() => void fireEvent.change(document.querySelector('input[name="members"]')!, { target: { value: "10" } }));
    expect([shown("current"), shown("ours")]).toEqual(["$120", "$39"]);
    act(() => root.unmount());
  });

  it("fills the calculator in from a link, once it's taken over", async () => {
    // Written without the link, as the build does.
    load("/pricing");
    window.history.replaceState(null, "", "/pricing?members=40&seat=15");
    const root = await takeOverChanged();
    expect([shown("current"), shown("ours")]).toEqual(["$600", "$99"]);
    act(() => root.unmount());
  });
});

/** As takeOver, where the calculator is drawn again with a link's figures: only without a mismatch. */
async function takeOverChanged() {
  let root!: ReturnType<typeof mountSite>;
  await act(async () => void (root = mountSite(document)));
  expect(errors).not.toHaveBeenCalled();
  return root;
}

describe("negative", () => {
  it("won't mount without a root element", () => {
    expect(() => mountSite(document)).toThrow("no #root element");
  });

  it.each(['<div id="root"></div>', '<div id="root" data-page="/security" data-app="none"></div>', '<div id="root" data-page="constructor" data-app="none"></div>', '<div id="root" data-page="/"></div>'])("won't take over %s: not a page that needs it", (html) => {
    document.body.innerHTML = html;
    expect(() => mountSite(document)).toThrow("doesn't say which it is");
  });
});

describe("edge cases", () => {
  it("takes over a page built before the app is open, still with nothing to sign in to", async () => {
    load("/", null);
    const root = await takeOver();
    expect(document.body.textContent).not.toContain("Sign in");
    act(() => root.unmount());
  });

  it("says what's wrong with a link's figures instead of a result", async () => {
    // Written without the link, as the build does.
    load("/pricing");
    window.history.replaceState(null, "", "/pricing?members=0&seat=%3Cb%3E");
    const root = await takeOverChanged();
    expect(document.querySelector('[data-testid="current"]')).toBeNull();
    expect(document.querySelector("#members-error")!.textContent).toContain("Members must be");
    expect(document.querySelector("#root b")).toBeNull();
    act(() => root.unmount());
  });
});
