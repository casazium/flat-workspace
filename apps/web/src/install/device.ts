import { VERSION_META } from "./names.ts";
import { watchVersions, type WorkerContainer } from "./updates.ts";

/**
 * The app on this device (M1b PR 1; docs/design/m1b-workspace.md, "The installed app"): whether it can be installed and
 * how, whether a new version is ready, and whether the browser will keep what is stored.
 */
export type DeviceState = {
  /** Another version of the app has taken over; reloading the page opens it. */
  update: boolean;
  /** `button`: the browser offers to install the app. `steps`: an iPhone or iPad, where only the person can. */
  install: "button" | "steps" | null;
};
/** `persisted`: the browser said it won't clear it by itself; null when it can't say. `usage` in bytes. */
export type Storage = { persisted: boolean | null; usage: number | null };
export type Device = {
  readonly version: string | null;
  /** Whether this is the installed app. A browser can move a tab into it without loading the page again. */
  readonly installed: boolean;
  state: () => DeviceState;
  subscribe: (listener: () => void) => () => void;
  /** Shows the browser's own install dialog. */
  install: () => Promise<void>;
  /** The note with the steps goes, for good. */
  dismissSteps: () => void;
  reload: () => void;
  storage: () => Promise<Storage>;
  /** Asks the browser to keep what's stored; resolves with whether it will. */
  keep: () => Promise<boolean>;
};

/** Chrome's and Edge's event, which TypeScript's DOM types don't have. */
type InstallPrompt = Event & { prompt(): Promise<unknown> };
export const STEPS_KEY = "fw1:install-steps";

export type DeviceWindow = Pick<Window, "addEventListener" | "matchMedia"> & {
  document: Document;
  location: Pick<Location, "reload">;
  navigator: Partial<Pick<Navigator, "maxTouchPoints">> & {
    /** Safari's alone: whether the page was opened from the Home Screen. */
    standalone?: boolean;
    storage?: Partial<StorageManager>;
    serviceWorker?: WorkerContainer;
  };
};

export function browserDevice(window: DeviceWindow, kept: Pick<globalThis.Storage, "getItem" | "setItem"> | undefined): Device {
  const { navigator, document } = window;
  const listeners = new Set<() => void>();
  const apart = window.matchMedia("(display-mode: standalone)");
  const isInstalled = () => navigator.standalone === true || apart.matches;
  const dismissed = () => {
    try {
      return kept?.getItem(STEPS_KEY) === "no";
    } catch {
      return false;
    }
  };
  // A Mac's Safari has `standalone` too, and no touch screen.
  const steps = !isInstalled() && navigator.standalone === false && (navigator.maxTouchPoints ?? 0) > 0 && !dismissed();
  let state: DeviceState = { update: false, install: steps ? "steps" : null };
  const set = (change: Partial<DeviceState>) => {
    state = { ...state, ...change };
    for (const listener of [...listeners]) listener();
  };

  let prompt: InstallPrompt | null = null;
  window.addEventListener("beforeinstallprompt", (event) => {
    // Kept for the Install button, instead of a bar of the browser's own.
    event.preventDefault();
    prompt = event as InstallPrompt;
    set({ install: "button" });
  });
  window.addEventListener("appinstalled", () => {
    prompt = null;
    set({ install: null });
  });

  apart.addEventListener?.("change", () => set(isInstalled() ? { install: null } : {}));

  const version = document.querySelector<HTMLMetaElement>(`meta[name="${VERSION_META}"]`)?.content ?? "";
  if (navigator.serviceWorker !== undefined && version !== "") watchVersions(navigator.serviceWorker, version, document, (update) => set({ update }));

  return {
    version: version === "" ? null : version,
    get installed() {
      return isInstalled();
    },
    state: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    install: async () => {
      const asked = prompt;
      // It can be shown once. After a no, the browser sends another when it's ready to ask again.
      prompt = null;
      set({ install: null });
      await asked?.prompt();
    },
    dismissSteps: () => {
      try {
        kept?.setItem(STEPS_KEY, "no");
      } catch {
        // Full or blocked storage: the note is back at the next load.
      }
      set({ install: null });
    },
    reload: () => window.location.reload(),
    storage: async () => {
      const [persisted, estimate] = await Promise.all([navigator.storage?.persisted?.().catch(() => null), navigator.storage?.estimate?.().catch(() => null)]);
      return { persisted: persisted ?? null, usage: estimate?.usage ?? null };
    },
    keep: async () => {
      try {
        return (await navigator.storage?.persist?.()) ?? false;
      } catch {
        return false;
      }
    },
  };
}
