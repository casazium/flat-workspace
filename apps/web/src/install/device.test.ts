// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserDevice, STEPS_KEY, type DeviceWindow } from "./device.ts";

/** The app on this device (M1b PR 1): installing, new versions and storage, as each kind of browser offers them. */
afterEach(() => {
  document.head.innerHTML = "";
});

type Setup = { navigator?: DeviceWindow["navigator"]; standalone?: boolean; kept?: Map<string, string> | "blocked" | undefined };
function setup({ navigator = {}, standalone = false, kept = new Map() }: Setup = {}) {
  const listeners = new Map<string, (event: Event) => void>();
  const reload = vi.fn();
  const store =
    kept === "blocked"
      ? {
          getItem: () => {
            throw new Error("blocked");
          },
          setItem: () => {
            throw new Error("blocked");
          },
        }
      : { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  const mode = { matches: false, addEventListener: (_: string, l: () => void) => void (modeChanged = l) };
  let modeChanged = () => {};
  const window = { document, navigator, location: { reload }, matchMedia: (q: string) => Object.assign(mode, { matches: standalone && q === "(display-mode: standalone)" }), addEventListener: (type: string, l: (event: Event) => void) => void listeners.set(type, l) } as unknown as DeviceWindow;
  const device = browserDevice(window, store);
  const heard: unknown[] = [];
  const off = device.subscribe(() => heard.push(device.state()));
  const offer = (outcome: () => Promise<unknown> = async () => ({ outcome: "accepted" })) => {
    const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), { prompt: vi.fn(outcome) });
    listeners.get("beforeinstallprompt")!(event);
    return event;
  };
  const moved = (matches: boolean) => {
    mode.matches = matches;
    modeChanged();
  };
  return { device, moved, heard, off, offer, reload, fire: (type: string) => listeners.get(type)!(new Event(type)) };
}
const IPHONE = { standalone: false, maxTouchPoints: 5 };

describe("positive", () => {
  it("offers Install when the browser does, shows the browser's dialog once, and stops once installed", async () => {
    const s = setup();
    expect(s.device.state()).toEqual({ update: false, install: null });
    const event = s.offer();
    // The browser's own bar is held back for our button.
    expect(event.defaultPrevented).toBe(true);
    expect(s.device.state().install).toBe("button");
    await s.device.install();
    await s.device.install();
    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(s.device.state().install).toBeNull();
    s.offer();
    s.fire("appinstalled");
    expect(s.device.state().install).toBeNull();
    expect(s.heard).toHaveLength(5);
  });

  it("knows when the browser moves the open tab into the installed app", () => {
    const s = setup();
    s.offer();
    s.moved(true);
    expect(s.device.installed).toBe(true);
    expect(s.device.state().install).toBeNull();
    expect(s.heard).toHaveLength(2);
    s.moved(false);
    expect(s.device.installed).toBe(false);
  });

  it("shows an iPhone the steps until they're dismissed, for good", () => {
    const kept = new Map<string, string>();
    const s = setup({ navigator: IPHONE, kept });
    expect(s.device.state().install).toBe("steps");
    s.device.dismissSteps();
    expect(s.device.state().install).toBeNull();
    expect(kept.get(STEPS_KEY)).toBe("no");
    expect(setup({ navigator: IPHONE, kept }).device.state().install).toBeNull();
  });

  it("knows the installed app, and its version, from the page", () => {
    document.head.innerHTML = '<meta name="app-version" content="abc123">';
    const s = setup({ standalone: true });
    expect([s.device.installed, s.device.version]).toEqual([true, "abc123"]);
    expect(setup({ navigator: { standalone: true, maxTouchPoints: 5 } }).device).toMatchObject({ installed: true });
    s.device.reload();
    expect(s.reload).toHaveBeenCalledTimes(1);
  });

  it("tells of a new version from the worker that takes over", async () => {
    document.head.innerHTML = '<meta name="app-version" content="v1">';
    const on = new Map<string, () => void>();
    const serviceWorker = { controller: { postMessage: (_: unknown, [port]: Transferable[] = []) => (port as MessagePort | undefined)?.postMessage("v2") }, addEventListener: (type: string, l: () => void) => void on.set(type, l), getRegistration: async () => undefined };
    const s = setup({ navigator: { serviceWorker } as unknown as DeviceWindow["navigator"] });
    on.get("controllerchange")!();
    await vi.waitFor(() => expect(s.device.state().update).toBe(true));
    expect(s.heard).toEqual([{ update: true, install: null }]);
  });

  it("reads what is kept, and asks the browser to keep it", async () => {
    const storage = { persisted: async () => false, estimate: async () => ({ usage: 5_000_000, quota: 1 }), persist: async () => true };
    const s = setup({ navigator: { storage } });
    expect(await s.device.storage()).toEqual({ persisted: false, usage: 5_000_000 });
    expect(await s.device.keep()).toBe(true);
  });
});

describe("negative", () => {
  it("shows no steps on a Mac, in the installed app, or where the browser has no Home Screen", () => {
    for (const navigator of [{ standalone: false, maxTouchPoints: 0 }, { standalone: false }, { standalone: true, maxTouchPoints: 5 }, { maxTouchPoints: 5 }]) expect(setup({ navigator }).device.state().install, JSON.stringify(navigator)).toBeNull();
  });

  it("says it can't tell, and can't keep it, where the browser has no storage calls or they fail", async () => {
    const fails = async () => Promise.reject(new Error("no"));
    for (const navigator of [{}, { storage: {} }, { storage: { persisted: fails, estimate: fails, persist: fails } }]) {
      const s = setup({ navigator });
      expect(await s.device.storage()).toEqual({ persisted: null, usage: null });
      expect(await s.device.keep()).toBe(false);
    }
  });

  it("has no version, and watches for none, on a page that wasn't built", () => {
    const addEventListener = vi.fn();
    const s = setup({ navigator: { serviceWorker: { controller: null, addEventListener, getRegistration: async () => undefined } } });
    expect(s.device.version).toBeNull();
    expect(addEventListener).not.toHaveBeenCalled();
  });
});

describe("edge cases", () => {
  it("works with blocked storage: the steps go for now", () => {
    const s = setup({ navigator: IPHONE, kept: "blocked" });
    expect(s.device.state().install).toBe("steps");
    s.device.dismissSteps();
    expect(s.device.state().install).toBeNull();
  });

  it("offers Install again when the browser does after a no, and stops telling a listener that left", async () => {
    const s = setup();
    const first = s.offer(async () => ({ outcome: "dismissed" }));
    await s.device.install();
    const second = s.offer();
    expect(s.device.state().install).toBe("button");
    s.off();
    const before = s.heard.length;
    await s.device.install();
    expect([first, second].map((e) => e.prompt.mock.calls.length)).toEqual([1, 1]);
    expect(s.heard).toHaveLength(before);
  });
});
