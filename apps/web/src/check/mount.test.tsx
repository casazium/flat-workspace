// @vitest-environment happy-dom
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserServices, mountCheck, registerCheckShell, saveText, sessionStore } from "./mount.tsx";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  sessionStorage.clear();
});

describe("positive", () => {
  it("saves text through a clicked download link to an object URL, then lets the URL go", async () => {
    vi.useFakeTimers();
    const made: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => (made.push(blob as Blob), "blob:report"));
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clicked: { href: string; download: string; attached: boolean }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download, attached: this.isConnected });
    });
    saveText(document, "import-check-2026-12-10.md", "# Import check\n");
    expect(clicked).toEqual([{ href: "blob:report", download: "import-check-2026-12-10.md", attached: true }]);
    expect(await made[0]!.text()).toBe("# Import check\n");
    expect(made[0]!.type).toBe("text/markdown;charset=utf-8");
    expect(document.querySelector("a")).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(revoke).toHaveBeenCalledWith("blob:report");
  });

  it("mounts the page, and gives it the browser's services", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const services = browserServices(window, "team@example.com");
    expect(services.contactEmail).toBe("team@example.com");
    expect(services.now()).toBeInstanceOf(Date);
    services.journal.begin("a.md");
    expect(services.journal.interrupted()).toBe("a.md");
    services.journal.end();
    const root = mountCheck(document, services);
    await act(async () => {});
    expect(document.querySelector("h1")!.textContent).toBe("Check your export before you move");
    act(() => root.unmount());
  });

  it("registers the page's own service worker, scoped to /check/, in built pages", async () => {
    const register = vi.fn(async () => ({}));
    expect(registerCheckShell({ serviceWorker: { register } as unknown as ServiceWorkerContainer }, true)).toBe(true);
    expect(register).toHaveBeenCalledWith("/check/sw.js", { scope: "/check/" });
  });
});

describe("negative", () => {
  it("won't mount without a root element", () => {
    expect(() => mountCheck(document, browserServices(window, undefined))).toThrow("no #root element");
  });

  it("leads nowhere from the app's own copy: only the public site has a home page to go back to", () => {
    document.body.innerHTML = '<div id="root"></div>';
    for (const publicSite of [undefined, false, true]) {
      let root!: ReturnType<typeof mountCheck>;
      act(() => void (root = mountCheck(document, browserServices(window, undefined, publicSite))));
      expect(document.querySelector('[data-testid="home"]')?.getAttribute("href")).toBe(publicSite === true ? "/" : undefined);
      act(() => root.unmount());
    }
  });

  it("registers no worker in development or without service workers, and shrugs off a failed registration", async () => {
    const register = vi.fn(async () => Promise.reject(new Error("blocked")));
    const nav = { serviceWorker: { register } as unknown as ServiceWorkerContainer };
    expect(registerCheckShell(nav, false)).toBe(false);
    expect(registerCheckShell(undefined, true)).toBe(false);
    expect(registerCheckShell({} as Pick<Navigator, "serviceWorker">, true)).toBe(false);
    expect(register).not.toHaveBeenCalled();
    expect(registerCheckShell(nav, true)).toBe(true);
    expect(register).toHaveBeenCalledTimes(1);
    // The rejection is caught: an unhandled one would fail this test run.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("keeps no journal where the browser refuses session storage", () => {
    const refusing = Object.defineProperty({}, "sessionStorage", { get: () => { throw new Error("SecurityError"); } }) as Window;
    expect(sessionStore(refusing)).toBeNull();
    const win = Object.defineProperty(Object.create(window), "sessionStorage", { get: () => { throw new Error("no"); } }) as Window & typeof globalThis;
    const services = browserServices(win, undefined);
    services.journal.begin("a.md");
    expect(services.journal.interrupted()).toBeNull();
  });
});

describe("edge cases", () => {
  it("gives each save its own URL, and saves an empty report", async () => {
    vi.useFakeTimers();
    let n = 0;
    const made: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => (made.push(blob as Blob), `blob:${++n}`));
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    saveText(document, "a.md", "");
    // The page's services save the same way, into the window's own document.
    browserServices(window, undefined).save("b.md", "é");
    vi.advanceTimersByTime(60_000);
    expect(revoke.mock.calls).toEqual([["blob:1"], ["blob:2"]]);
    expect([made[0]!.size, await made[1]!.text()]).toEqual([0, "é"]);
  });

  it("uses session storage, so a crash is remembered across a reload of the tab but not by other tabs", () => {
    expect(sessionStore(window)).toBe(window.sessionStorage);
    browserServices(window, undefined).journal.begin("big.md");
    expect(browserServices(window, undefined).journal.interrupted()).toBe("big.md");
  });
});
