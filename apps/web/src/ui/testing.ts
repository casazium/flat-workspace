import { fireEvent, screen, waitFor, within } from "@testing-library/react";

/** For tests: pressing what is in a menu, by its own name (decision 0128). */
const MENU_OF: Record<string, string> = {
  "New page": "New",
  "New database": "New",
  "From a template": "New",
  "New private page": "New in Private",
  "New private database": "New in Private",
  History: "Page actions",
  "Close history": "Page actions",
  Move: "Page actions",
  "Move to trash": "Page actions",
};

/** The button of the menu that would hold `item`, if it's there. Anything not named above is in the workspace's own. */
export const menuOf = (item: string): HTMLElement | null => {
  const name = MENU_OF[item];
  return name === undefined ? document.querySelector<HTMLElement>(".workspace-menu") : screen.queryByRole("button", { name });
};
const items = (): HTMLElement[] => {
  const menu = screen.queryByRole("menu");
  return menu === null ? [] : [...within(menu).queryAllByRole("menuitem"), ...within(menu).queryAllByRole("menuitemradio")];
};

/** What the menu that would hold `item` offers now, then closed as it was. */
export function offeredBeside(item: string): string[] {
  const button = menuOf(item);
  if (button === null) return [];
  fireEvent.click(button);
  const found = items().map((i) => i.querySelector(".words")?.textContent ?? "");
  if (found.length > 0) fireEvent.click(button);
  return found;
}
export const offered = (item: string): boolean => offeredBeside(item).includes(item);

/** Opens the menu that holds `item` and presses it. */
export function pickNow(item: string): void {
  const button = menuOf(item);
  if (button === null) throw new Error(`no menu for ${item}`);
  fireEvent.click(button);
  const found = items().find((i) => i.querySelector(".words")?.textContent === item);
  if (found === undefined) throw new Error(`the menu has no ${item}: ${items().map((i) => i.textContent).join(", ")}`);
  fireEvent.click(found);
}
/** The same, once the item is offered. */
export async function pick(item: string): Promise<void> {
  await waitFor(() => {
    if (!offered(item)) throw new Error(`${item} isn't offered`);
  });
  pickNow(item);
}
/** The workspaces the menu lists, the one in use marked. */
export function workspacesListed(): string[] {
  const button = menuOf("Settings");
  if (button === null) return [];
  fireEvent.click(button);
  const found = screen.queryAllByRole("menuitemradio").map((i) => `${i.textContent}${i.getAttribute("aria-checked") === "true" ? " *" : ""}`);
  fireEvent.click(button);
  return found;
}
/** Presses Sign out: in the workspace's menu, or on a screen shown without one. */
export function signOut(): void {
  if (menuOf("Sign out") !== null) return pickNow("Sign out");
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
}
/** The same, once either is there. */
export async function signOutOnceShown(): Promise<void> {
  await waitFor(() => {
    if (menuOf("Sign out") === null) screen.getByRole("button", { name: "Sign out" });
  });
  signOut();
}
/** The workspace the menu marks as in use; null when it lists none. */
export const workspaceInUse = (): string | null => workspacesListed().find((w) => w.endsWith(" *"))?.slice(0, -2) ?? null;

/** A screen's link in the list of Settings, which is there while one of them is open. */
export function settingsLink(name: string): HTMLElement | null {
  const list = screen.queryByRole("navigation", { name: "Settings" });
  return list === null ? null : within(list).queryByRole("link", { name });
}
/** The names in the list of Settings, in order; null while Settings isn't open. */
export function settingsListed(): string[] | null {
  const list = screen.queryByRole("navigation", { name: "Settings" });
  return list === null ? null : within(list).getAllByRole("link").map((a) => a.textContent ?? "");
}
/** The pages the open page says it's in, as links. */
export const pathLink = (name: string): Promise<HTMLElement> => waitFor(() => within(screen.getByRole("navigation", { name: "Where this page is" })).getByRole("link", { name }));
/** The same, once it's there. */
export const findSettingsLink = (name: string): Promise<HTMLElement> =>
  waitFor(() => {
    const link = settingsLink(name);
    if (link === null) throw new Error(`Settings doesn't list ${name}: ${settingsListed()?.join(", ") ?? "it isn't open"}`);
    return link;
  });
