import type { MouseEvent } from "react";
import { Icon } from "../ui/Icon.tsx";
import { Menu } from "../ui/Menu.tsx";
import { pageTitle } from "./tree.ts";

export type PathStep = { id: string; title: string };
/** How many pages a path shows before its middle goes in a menu. */
export const PATH_SHOWN = 3;

/**
 * Where a page is (decision 0128): its part of the sidebar, then the pages it's in, outermost first. A long path keeps
 * its ends, with the pages between them in a menu.
 */
export function PagePath({ section, steps, hrefOf, onOpen }: { section: string; steps: readonly PathStep[]; hrefOf: (id: string) => string; onOpen: (id: string) => void }) {
  const long = steps.length > PATH_SHOWN;
  const first = long ? steps.slice(0, 1) : steps;
  const middle = long ? steps.slice(1, -1) : [];
  const last = long ? steps.slice(-1) : [];
  const link = (step: PathStep) => (
    <li key={step.id}>
      <Icon name="next" />
      <a
        href={hrefOf(step.id)}
        onClick={(e: MouseEvent) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          onOpen(step.id);
        }}
      >
        {pageTitle(step)}
      </a>
    </li>
  );
  return (
    <nav className={steps.length === 0 ? "path" : "path deep"} aria-label="Where this page is">
      <ol>
        <li>{section}</li>
        {first.map(link)}
        {middle.length === 0 ? null : (
          <li className="between">
            <Icon name="next" />
            <Menu className="link" label="The pages between" items={middle.map((s) => ({ label: pageTitle(s), icon: "page", href: hrefOf(s.id), onSelect: () => onOpen(s.id) }))}>
              <Icon name="more" />
            </Menu>
          </li>
        )}
        {last.map(link)}
      </ol>
    </nav>
  );
}
