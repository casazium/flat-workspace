import { useEffect } from "react";

export const APP_NAME = "Decklepad";

/** What the browser's tab says (decision 0131): what is open, then the app. Null for what has no name of its own. */
export const tabTitle = (what: string | null): string => {
  const name = what?.trim() ?? "";
  return name === "" ? APP_NAME : `${name} · ${APP_NAME}`;
};

/** `useTabTitle` as an element, for a screen that is only some of what a component draws. */
export function TabTitle({ what }: { what: string | null }): null {
  useTabTitle(what);
  return null;
}

/** Titles the tab while this is drawn, and puts the app's name back once it isn't. */
export function useTabTitle(what: string | null): void {
  const title = tabTitle(what);
  useEffect(() => {
    document.title = title;
  }, [title]);
  useEffect(
    () => () => {
      document.title = APP_NAME;
    },
    [],
  );
}
