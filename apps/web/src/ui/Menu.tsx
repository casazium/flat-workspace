import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./Icon.tsx";

export type MenuItem = {
  label: string;
  icon?: IconName;
  /** Where it goes, for an item that is a place: a real link, so it can be opened in a new tab. */
  href?: string;
  /** For one of several to choose from: whether it's the one in use. */
  checked?: boolean;
  /** An option's colour, drawn as a dot (database/tints.ts). */
  tint?: string;
  /** It takes something away. */
  risky?: boolean;
  /** Starts a new part of the menu, with a line above it. */
  apart?: boolean;
  /** Items beside each other with the same one are a group of that name. */
  group?: string;
  onSelect: () => void;
};

export type MenuProps = {
  items: readonly MenuItem[];
  /** The button's words, when what it shows has none. */
  label?: string;
  className?: string;
  /** Which of the button's edges the menu lines up with. */
  align?: "start" | "end";
  buttonRef?: Ref<HTMLButtonElement>;
  children: ReactNode;
};

/** Between the menu and its button, and the least left between it and the window's edge. */
const GAP = 4;
const EDGE = 8;
/** As long as a slow double-click takes. */
const DOUBLE_PRESS_MS = 700;

/** Where a menu goes, inside the window: under its button, or over it where there's more room there. */
export function placeMenu(button: { left: number; right: number; top: number; bottom: number }, menu: { width: number; height: number }, view: { width: number; height: number }, align: "start" | "end"): { left: number; top: number; maxHeight: number } {
  const below = view.height - button.bottom - GAP - EDGE;
  const above = button.top - GAP - EDGE;
  const under = menu.height <= below || below >= above;
  const maxHeight = Math.max(0, under ? below : above);
  const height = Math.min(menu.height, maxHeight);
  const left = align === "start" ? button.left : button.right - menu.width;
  return { left: Math.max(EDGE, Math.min(left, view.width - menu.width - EDGE)), top: under ? button.bottom + GAP : button.top - GAP - height, maxHeight };
}

/** The items in runs of one group, each with where it starts. */
function runs(items: readonly MenuItem[]): Array<[string | undefined, number, MenuItem[]]> {
  const out: Array<[string | undefined, number, MenuItem[]]> = [];
  items.forEach((item, n) => {
    const last = out.at(-1);
    if (last !== undefined && last[0] === item.group) last[2].push(item);
    else out.push([item.group, n, [item]]);
  });
  return out;
}

/**
 * `items` without those that came since a menu showed `labels`: they wait, or they would push the others from under a
 * pointer. A new name where another has gone is that one renamed.
 */
export function withoutArrivals(items: readonly MenuItem[], labels: readonly string[]): readonly MenuItem[] {
  if (items.length <= labels.length && items.every((item, n) => item.label === labels[n])) return items;
  const left = [...labels];
  const known = items.map(({ label }) => {
    const at = left.indexOf(label);
    if (at !== -1) left.splice(at, 1);
    return at !== -1;
  });
  return known.filter((k) => !k).length <= left.length ? items : items.filter((_, n) => known[n]);
}

/**
 * The second click of a double-click on an item lands on whatever the closed menu was over: it does nothing there.
 */
export function swallowSecondClick(): void {
  const stop = (e: MouseEvent) => {
    if (e.type === "click") done();
    if (e.detail < 2) return;
    // Its press as well, or what's under it would take the keyboard from what the choice opened.
    e.preventDefault();
    e.stopPropagation();
  };
  const timer = setTimeout(() => done(), DOUBLE_PRESS_MS);
  const done = () => {
    clearTimeout(timer);
    window.removeEventListener("mousedown", stop, true);
    window.removeEventListener("click", stop, true);
  };
  window.addEventListener("mousedown", stop, true);
  window.addEventListener("click", stop, true);
}

/**
 * A button that opens a short list of things to do (decision 0128). The list is drawn at the end of the page, so a part
 * that scrolls or slides, such as a phone's page list, can't cut it off. Choosing gives the keyboard back to the button
 * before anything happens: a dialog opened from here then gives it back to the button too.
 */
export function Menu({ items: given, label, className, align = "start", buttonRef, children }: MenuProps) {
  // Which item takes the keyboard as it opens; "none" when it was opened with a pointer, so nothing looks chosen.
  const [open, setOpen] = useState<"first" | "last" | "none" | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const list = useRef<HTMLDivElement>(null);
  // What it shows, by name, and whether a pointer is on it, choosing. Until one is, what arrives is shown at once: a
  // menu opened early would otherwise lack things, such as someone's other workspaces, until it's opened again.
  const showing = useRef<readonly string[]>([]);
  const aimed = useRef(false);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  if (open === null || given.length === 0) aimed.current = false;
  const items = aimed.current ? withoutArrivals(given, showing.current) : given;
  showing.current = items.map((item) => item.label);
  const id = useId();
  const shown = open !== null && items.length > 0;
  const setButton = useCallback(
    (el: HTMLButtonElement | null) => {
      button.current = el;
      if (typeof buttonRef === "function") buttonRef(el);
      else if (buttonRef) buttonRef.current = el;
    },
    [buttonRef],
  );
  const parts = () => [...(list.current?.querySelectorAll<HTMLElement>("[data-item]") ?? [])];
  const close = () => {
    button.current?.focus({ preventScroll: true });
    setOpen(null);
  };

  /** Closed by something other than the menu: the button takes the keyboard only if nothing else has. */
  const dismiss = () => {
    setOpen(null);
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) button.current?.focus({ preventScroll: true });
    });
  };

  useLayoutEffect(() => {
    if (!shown) return;
    const place = () => {
      const menu = list.current;
      if (button.current === null || menu === null) return;
      // Its whole height, not what an earlier place left it. Set here, not through a state: it takes the keyboard next,
      // which it can't before it's in its place and showing.
      const { left, top, maxHeight } = placeMenu(button.current.getBoundingClientRect(), { width: menu.offsetWidth, height: menu.scrollHeight + 2 }, { width: document.documentElement.clientWidth, height: window.innerHeight }, align);
      Object.assign(menu.style, { left: `${left}px`, top: `${top}px`, maxHeight: `${maxHeight}px` });
    };
    place();
    const target = open === "first" ? parts()[0] : open === "last" ? parts().at(-1) : list.current;
    target?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    // Any part of the page that scrolls moves the button.
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [shown, open, align]);

  useEffect(() => {
    if (!shown) return;
    const outside = (e: Event) => {
      if (e.target instanceof Node && (list.current?.contains(e.target) || button.current?.contains(e.target))) return;
      dismiss();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [shown]);

  // The item with the keyboard went while the menu was open, as when a role changes: the menu keeps it.
  useEffect(() => {
    if (shown && (document.activeElement === null || document.activeElement === document.body)) list.current?.focus({ preventScroll: true });
  }, [shown, items]);

  // Its button went out of reach, as when a phone's page list closes: the menu goes with it.
  useEffect(() => {
    if (shown && button.current?.closest("[inert]") != null) setOpen(null);
  });

  const choose = (item: MenuItem) => {
    close();
    item.onSelect();
  };
  const press = (e: ReactMouseEvent, item: MenuItem) => {
    if (e.detail > 0) swallowSecondClick();
    choose(item);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Tab") return close(); // From the button, so the next stop is the one after it.
    if (e.key === "Escape") {
      // Only the menu: what's under it (a phone's page list, a dialog) leaves a used Escape alone.
      e.preventDefault();
      return close();
    }
    // A shortcut, such as search's: what it opens gives the keyboard back to the button.
    if ((e.ctrlKey || e.metaKey) && e.key.length === 1) return close();
    const all = parts();
    const now = all.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      all[(n + all.length) % all.length]?.focus();
    };
    if (e.key === "ArrowDown") return go(now + 1);
    if (e.key === "ArrowUp") return go(now === -1 ? all.length - 1 : now - 1);
    if (e.key === "Home") return go(0);
    if (e.key === "End") return go(all.length - 1);
    if (e.key === " " && now !== -1) {
      // A link doesn't answer to Space by itself.
      e.preventDefault();
      return all[now]!.click();
    }
    if (e.key.length === 1 && e.key !== " " && !e.altKey) {
      const letter = e.key.toLocaleLowerCase();
      const next = [...all.slice(now + 1), ...all.slice(0, now + 1)].find((el) => el.textContent?.trim().toLocaleLowerCase().startsWith(letter));
      if (next !== undefined) go(all.indexOf(next));
    }
  };

  const draw = (item: MenuItem, n: number) => {
    const shared = {
      "data-item": "",
      role: item.checked === undefined ? "menuitem" : "menuitemradio",
      "aria-checked": item.checked,
      tabIndex: -1,
      className: [item.risky === true ? "risky" : "", item.apart === true ? "apart" : ""].join(" ").trim() || undefined,
    };
    const inside = (
      <>
        <span className="mark" aria-hidden="true">
          {item.checked === true ? <Icon name="check" /> : item.icon === undefined ? null : <Icon name={item.icon} />}
        </span>
        {item.tint === undefined ? null : <span className="dot" data-tint={item.tint} aria-hidden="true" />}
        <span className="words">{item.label}</span>
      </>
    );
    return item.href === undefined ? (
      <button key={n} type="button" {...shared} onClick={(e) => press(e, item)}>
        {inside}
      </button>
    ) : (
      <a
        key={n}
        href={item.href}
        {...shared}
        onClick={(e) => {
          // Opened in a new tab or window: the browser's to do.
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return dismiss();
          e.preventDefault();
          press(e, item);
        }}
      >
        {inside}
      </a>
    );
  };

  return (
    <>
      <button
        ref={setButton}
        type="button"
        className={className}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={shown}
        aria-controls={shown ? id : undefined}
        // Nor does its second press take the keyboard from the menu.
        onMouseDown={(e) => {
          if (shown && e.detail >= 2) e.preventDefault();
        }}
        onClick={(e) => {
          if (!shown) return setOpen(e.detail === 0 ? "first" : "none");
          // A double-click opens it: its second click doesn't close it again.
          if (e.detail < 2) close();
        }}
        onKeyDown={(e) => {
          if (shown || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
          e.preventDefault();
          setOpen(e.key === "ArrowDown" ? "first" : "last");
        }}
      >
        {children}
      </button>
      {!shown
        ? null
        : createPortal(
            <div
              ref={list}
              id={id}
              className="menu"
              role="menu"
              aria-label={label ?? button.current?.textContent ?? undefined}
              tabIndex={-1}
              onKeyDown={onKeyDown}
              onPointerEnter={() => void (aimed.current = true)}
              onPointerLeave={(e) => {
                // A finger leaves as it lifts, before its click.
                if (e.pointerType === "touch") return;
                aimed.current = false;
                if (items !== given) redraw();
              }}
            >
              {runs(items).map(([group, from, some]) =>
                group === undefined ? (
                  some.map((item, n) => draw(item, from + n))
                ) : (
                  <div key={from} role="group" aria-label={group}>
                    <p aria-hidden="true">{group}</p>
                    {some.map((item, n) => draw(item, from + n))}
                  </div>
                ),
              )}
            </div>,
            document.body,
          )}
    </>
  );
}
