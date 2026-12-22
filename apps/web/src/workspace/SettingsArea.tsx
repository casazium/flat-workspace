import { useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";
import type { Role } from "./api.ts";
import { SETTINGS_PATH, type SettingsScreen } from "./settings.ts";
import { Icon } from "../ui/Icon.tsx";

export type SettingsAreaProps = { screens: readonly SettingsScreen[]; path: string; narrow: boolean; navigate: (path: string) => void; children: ReactNode };

/**
 * Settings (decision 0128): the list of screens beside the one open. On a phone the list is at its own address, over
 * General, and each other screen has a link back to it.
 */
export function SettingsArea({ screens, path, narrow, navigate, children }: SettingsAreaProps) {
  const list = useRef<HTMLElement>(null);
  const back = useRef<HTMLAnchorElement>(null);
  const was = useRef(path);
  const listed = !narrow || path === SETTINGS_PATH;
  // On a phone the link followed goes as its screen comes: the keyboard moves on to what stands in its place.
  useLayoutEffect(() => {
    const from = was.current;
    was.current = path;
    if (from === path || (document.activeElement !== null && document.activeElement !== document.body)) return;
    (back.current ?? list.current?.querySelector<HTMLElement>(`a[href="${from}"]`))?.focus({ preventScroll: true });
  }, [path]);
  const go = (to: string) => (e: MouseEvent) => {
    // A new tab is the browser's to open.
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  const links = (some: readonly SettingsScreen[]) => (
    <ul>
      {some.map((s) => (
        <li key={s.path}>
          <a href={s.path} aria-current={s.path === path ? "page" : undefined} onClick={go(s.path)}>
            {s.name}
          </a>
        </li>
      ))}
    </ul>
  );
  const advanced = screens.filter((s) => s.advanced === true);
  return (
    <div className="settings">
      {listed ? (
        <nav ref={list} aria-label="Settings">
          <h2>Settings</h2>
          {links(screens.filter((s) => s.advanced !== true))}
          {advanced.length === 0 ? null : (
            <>
              <h3>Advanced</h3>
              {links(advanced)}
            </>
          )}
        </nav>
      ) : (
        <a ref={back} className="settings-back" href={SETTINGS_PATH} onClick={go(SETTINGS_PATH)}>
          <Icon name="back" /> Settings
        </a>
      )}
      <div className="settings-screen">{children}</div>
    </div>
  );
}

const ROLE_TEXT: Record<Role, string> = {
  owner: "You're an owner: you manage its members, billing and AI, and can delete it.",
  admin: "You're an admin: you manage its members, billing and AI.",
  member: "You're a member: you can see and change its pages.",
  guest: "You're a guest: you see the pages shared with you.",
};

/** The workspace itself: what it's called, and what the reader is in it. */
export function General({ workspaceName, role, children }: { workspaceName: string; role: Role; children?: ReactNode }) {
  return (
    <>
      <section className="members general" aria-labelledby="general-heading">
        <h1 id="general-heading">General</h1>
        <dl>
          <dt>Workspace</dt>
          <dd>{workspaceName}</dd>
          <dt>Your part in it</dt>
          <dd>{ROLE_TEXT[role]}</dd>
        </dl>
      </section>
      {children}
    </>
  );
}
