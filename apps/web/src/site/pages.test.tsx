// @vitest-environment happy-dom
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { LEGAL_TEXT } from "../legal/LegalPage.tsx";
import { Markdown } from "../legal/markdown.tsx";
import { Chrome } from "./Chrome.tsx";
import { INTERACTIVE, isInteractive } from "./interactive.ts";
import { PAGES } from "./pages.tsx";

afterEach(cleanup);
const APP = "https://app.example.com";
const root = (path: string) => join(import.meta.dirname, "../../../..", path);
const page = (path: string | null) => PAGES.find((p) => p.path === path)!;
const show = (path: string | null, appUrl: string | null = APP) => {
  const { Body } = page(path);
  return render(<Body appUrl={appUrl} />).container;
};
const main = () => screen.getByRole("main").textContent;
const paths = PAGES.map((p) => p.path);

describe("positive", () => {
  it("has the pages the plan names, each built from a file of its own", () => {
    expect(paths).toEqual(["/", "/pricing", "/security", "/help", "/from-obsidian", "/terms", "/privacy", null]);
    const files = readdirSync(root("apps/web/site")).filter((f) => f.endsWith(".html"));
    expect(PAGES.map((p) => p.file).sort()).toEqual(files.sort());
    for (const p of PAGES.slice(1, -1)) expect(p.file).toBe(`${p.path!.slice(1)}.html`);
  });

  it.each(["/terms", "/privacy"] as const)("shows the %s people accept in the app, word for word", (path) => {
    show(path);
    const said = main();
    cleanup();
    expect(said).toBe(render(<Markdown source={LEGAL_TEXT[path]} />).container.textContent);
    expect(said!.length).toBeGreaterThan(5_000);
  });

  it("marks the page being shown in the lists of pages, and no other", () => {
    show("/security");
    expect(screen.getAllByRole("link", { current: "page" }).map((a) => a.getAttribute("href"))).toEqual(["/security", "/security"]);
  });

  it("leads to every page, the import check, the app and our address from the top and the foot of each", () => {
    show("/help");
    const hrefs = (name: string) => within(screen.getByRole(name)).getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs("banner")).toEqual(["/", "/#try", "/pricing", "/security", "/help", `${APP}/`, "mailto:support@decklepad.com?subject=Request%20access"]);
    expect(hrefs("contentinfo")).toEqual(["mailto:support@decklepad.com?subject=Request%20access", "https://casazium.com/", "/pricing", "/check/", "/from-obsidian", "/security", "/help", "/terms", "/privacy", "/licenses.txt"]);
  });

  it("says on the calculator that the beta is free, as the home page and the terms do", () => {
    show("/pricing");
    expect(main()).toContain("The beta is free. These are the prices we plan for after it");
    expect(main()).not.toContain("proposals");
  });
});

describe("negative", () => {
  it("offers no way to sign in while the app isn't open", () => {
    for (const path of paths) {
      const container = show(path, null);
      expect(within(screen.getByRole("banner")).queryByRole("link", { name: "Sign in" }), String(path)).toBeNull();
      for (const a of container.querySelectorAll("a")) expect(a.getAttribute("href")).not.toMatch(/null|app\./);
      cleanup();
    }
  });

  it("links only to pages that are there, each page's own places, our addresses and the few sites it names", () => {
    const known = new Set([...paths.filter((p) => p !== null), "/check/", "/licenses.txt", "#main", "/#try"]);
    const outside = ["https://casazium.com/", "https://github.com/casazium/flat-workspace", `${APP}/`, ...["help/sync/collaborate", "help/sync/security", "pricing"].map((at) => `https://obsidian.md/${at}`)];
    for (const path of paths) {
      for (const a of show(path).querySelectorAll("a")) {
        const href = a.getAttribute("href")!;
        expect(known.has(href) || outside.includes(href) || /^mailto:(support|security)@decklepad\.com(\?subject=[\w%]+)?$/.test(href), `${path}: ${href}`).toBe(true);
      }
      cleanup();
    }
  });

  it("holds no inline style or script, which the page's policy would drop, and no Markdown left as written", () => {
    for (const path of paths) {
      const container = show(path);
      expect(container.querySelectorAll("[style], style, script")).toHaveLength(0);
      expect(container.querySelector("main")!.textContent, String(path)).not.toMatch(/\*\*|\]\(|^#/m);
      cleanup();
    }
  });

  it("doesn't promise on Security what the overview for reviewers doesn't: no audit, no guarantee, no fixed restore", () => {
    show("/security");
    expect(main()).toContain("It isn't an outside audit or a penetration test");
    expect(main()).toContain("Our targets, not promises");
    expect(main()).toContain("It isn't a warranty");
    // What each of those sources says in the same breath.
    for (const limit of ["not how long a full restore takes", "It doesn't clear what the device already kept", "up to 15 minutes", "Anyone with a read-only link", "can stay until the person signs out", "No scanner catches malware it doesn't know yet"]) expect(main(), limit).toContain(limit);
    expect(main()).not.toMatch(/\b(guarantee|certified|compliant|bank-grade|military|unhackable|100% secure)\b/i);
  });
});

describe("edge cases", () => {
  it("each page has one heading of its own at the top, a title and a description no other has", () => {
    for (const path of paths) {
      show(path);
      expect(within(screen.getByRole("main")).getAllByRole("heading", { level: 1 }), String(path)).toHaveLength(1);
      cleanup();
    }
    for (const key of ["title", "description"] as const) expect(new Set(PAGES.map((p) => p[key])).size).toBe(PAGES.length);
    // What a search shows before cutting it off.
    for (const p of PAGES) expect([p.title.length <= 65, p.description.length <= 160], p.file).toEqual([true, true]);
  });

  it("gives the same figures on Security as the overview for reviewers", () => {
    const overview = readFileSync(root("docs/partners/security-overview.md"), "utf8");
    show("/security");
    for (const figure of ["117 requirements", "93 are met", "8 partly", "none not met", "16 don't apply", "within 2 business days", "within 2 hours of starting a restore", "at most about 15 minutes of work", "the last 14 days"]) {
      expect(overview, figure).toContain(figure);
      expect(main(), figure).toContain(figure === "117 requirements" ? "the 117 requirements" : figure);
    }
  });

  it("only the pages with something to use need the script", () => {
    expect(paths.filter((p) => isInteractive(p ?? undefined))).toEqual(Object.keys(INTERACTIVE));
    expect([undefined, "", "/nope", "toString", "/pricing/"].map(isInteractive)).toEqual(Array(5).fill(false));
  });

  it("the page for an address that isn't there marks no page as shown, and leads on", () => {
    show(null);
    expect(screen.queryAllByRole("link", { current: "page" })).toEqual([]);
    expect(within(screen.getByRole("main")).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/", "/pricing", "/help"]);
    cleanup();
    render(<Chrome appUrl={null} path="/check/">x</Chrome>);
    expect(screen.getAllByRole("link", { current: "page" })).toHaveLength(1);
    expect(existsSync(root("apps/web/check/index.html"))).toBe(true);
  });
});
