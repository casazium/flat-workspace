import type { ComponentType } from "react";
import { Markdown } from "../legal/markdown.tsx";
import { Chrome, type SiteProps } from "./Chrome.tsx";
import { INTERACTIVE } from "./interactive.ts";
import { text } from "./text.ts";

/**
 * Every page of the public site (decision 0150), for the build alone: the site's script doesn't hold them. Two have
 * something to use (interactive.ts); the rest are text, and ship no script.
 */
export type SitePage = {
  /** Its address; null for the page shown where there is none. */
  path: string | null;
  /** The file it's built from and into, in the site's root. */
  file: string;
  title: string;
  description: string;
  Body: ComponentType<SiteProps>;
};

/** A page of text: the Markdown forms our terms use (src/legal/markdown.tsx), so nothing in it can be HTML. */
const written = (path: string, file: string) => {
  const source = text(file);
  return function Written({ appUrl }: SiteProps) {
    return (
      <Chrome appUrl={appUrl} path={path}>
        <article className="wrap prose">
          <Markdown source={source} />
        </article>
      </Chrome>
    );
  };
};

export const PAGES: readonly SitePage[] = [
  {
    path: "/",
    file: "index.html",
    title: "Decklepad: docs, databases and AI for one flat price",
    description: "A workspace for teams and their clients. Docs, databases and AI in one place, at one flat price for the whole team. Guests are free.",
    Body: INTERACTIVE["/"],
  },
  {
    path: "/pricing",
    file: "pricing.html",
    title: "Pricing: one flat price for your whole team | Decklepad",
    description: "Compare what you pay per seat today with one flat price for the whole team. Guests are free on every plan.",
    Body: INTERACTIVE["/pricing"],
  },
  {
    path: "/security",
    file: "security.html",
    title: "Security: where your work is and who can see it | Decklepad",
    description: "Where your data is kept, who can see it, what is sent to an AI, how we check, and how to report a problem.",
    Body: written("/security", "./text/security.md"),
  },
  {
    path: "/help",
    file: "help.html",
    title: "Help: from your invite to your first week | Decklepad",
    description: "How to join, invite your team and clients, bring your work over, use chat and take everything out again.",
    Body: written("/help", "./text/help.md"),
  },
  {
    path: "/from-obsidian",
    file: "from-obsidian.html",
    title: "Moving from Obsidian to a team workspace | Decklepad",
    description: "Keep Obsidian for your own notes and bring a project to a shared workspace: what a team gets, what comes with you, and how to check first.",
    Body: written("/from-obsidian", "./text/from-obsidian.md"),
  },
  // The same files the app shows, where people accept them (decision 0107).
  { path: "/terms", file: "terms.html", title: "Beta terms | Decklepad", description: "The terms for using Decklepad during the private beta.", Body: written("/terms", "../legal/terms.md") },
  { path: "/privacy", file: "privacy.html", title: "Privacy notice | Decklepad", description: "What Decklepad collects, why, who handles it, how long it's kept, and what you can ask us to do.", Body: written("/privacy", "../legal/privacy.md") },
  { path: null, file: "404.html", title: "Page not found | Decklepad", description: "There's no page at this address.", Body: written("", "./text/not-found.md") },
];
