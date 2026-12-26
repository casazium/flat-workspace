// @vitest-environment happy-dom
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { PLAN_IDS, PLAN_LIMITS } from "@workspace/schema/plans";
import { afterEach, describe, expect, it } from "vitest";
import { LEGAL_TEXT } from "../legal/LegalPage.tsx";
import { HomePage, planLines } from "./HomePage.tsx";
import { PAGES } from "./pages.tsx";
import { documentOf } from "./prerender.tsx";

afterEach(cleanup);
const APP = "https://app.example.com";
const show = () => render(<HomePage appUrl={APP} />);
const hrefs = (name: string) => screen.getAllByRole("link", { name }).map((a) => a.getAttribute("href"));
const site = (path: string) => join(import.meta.dirname, "../../site/public", path);

describe("positive", () => {
  it("says what it is, and offers access by email and signing in to the app", () => {
    show();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("The whole project, with everyone in it.");
    expect(within(screen.getByRole("main")).getByRole("heading", { level: 1 })).toBeTruthy();
    expect(hrefs("Request access")).toEqual(Array(2).fill("mailto:support@decklepad.com?subject=Request%20access"));
    expect(hrefs("Sign in")).toEqual([`${APP}/`]);
  });

  it("shows every plan with the price and limits the server enforces", () => {
    show();
    const cards = screen.getAllByRole("article");
    expect(cards).toHaveLength(PLAN_IDS.length);
    expect(cards.map((c) => c.textContent)).toEqual([
      "Free$0Up to 3 members2 GB of files, 7 days of page history, and AI with your own key or model.",
      "Starter$39Up to 10 members50 GB of files, 30 days of page history, and our AI at cost plus 10%.",
      "Team$99Up to about 100 members250 GB of files, a year of page history, and our AI at cost plus 10%.",
      "Business$249Unlimited members1 TB of files, a year of page history, and our AI at cost plus 10%.",
    ]);
    expect(screen.getByText(/Past about 100 members, a team moves to Business/)).toBeTruthy();
  });

  it("leads to the calculator from the plans, and to the import check from what it says of moving", () => {
    show();
    const main = within(screen.getByRole("main"));
    expect(main.getByRole("link", { name: "Compare with what you pay now" }).getAttribute("href")).toBe("/pricing");
    expect(main.getByRole("link", { name: "The import check" }).getAttribute("href")).toBe("/check/");
  });
});

describe("positive, who makes it", () => {
  it("names Casazium at the top and in the footer, as the terms people accept do", () => {
    show();
    expect(screen.getByRole("link", { name: "Decklepad by Casazium" }).getAttribute("href")).toBe("/");
    expect(within(screen.getByRole("contentinfo")).getByRole("link", { name: "Casazium" }).getAttribute("href")).toBe("https://casazium.com/");
    expect(LEGAL_TEXT["/terms"]).toContain("**Casazium**");
  });

  it("says the beta is free beside the prices, as the terms promise", () => {
    show();
    expect(screen.getByText("The beta is free.")).toBeTruthy();
    expect(LEGAL_TEXT["/terms"]).toContain("We don't charge you for the beta.");
  });
});

describe("positive, whose AI it is", () => {
  it("says the pages stay in Decklepad, and the two ways to bring an AI", () => {
    show();
    const section = screen.getByRole("heading", { level: 2, name: "Your knowledge stays put. Bring your own AI." }).closest("section")!;
    expect(section.textContent).toContain("Connect any AI tool that supports MCP, or run the built-in chat on your own key or model.");
  });
});

describe("negative", () => {
  it("doesn't promise any AI: a tool needs MCP, and names no other product", () => {
    const { container } = show();
    expect(container.textContent).not.toMatch(/any AI(?! tool that supports MCP)|any model|every AI/i);
    expect(container.textContent).not.toMatch(/Claude|ChatGPT|OpenAI|Anthropic|Cursor|Ollama/i);
  });

  it("links to nothing but itself, the app, our address and who makes it", () => {
    show();
    for (const link of screen.getAllByRole("link")) expect(link.getAttribute("href")).toMatch(/^(\/(#try|check\/|licenses\.txt|[a-z-]*)$|#main$|mailto:support@decklepad\.com\?|https:\/\/casazium\.com\/$|https:\/\/app\.example\.com\/)/);
  });

  it("doesn't promise that everything comes back from an export: page history doesn't", () => {
    const { container } = show();
    expect(container.textContent).not.toMatch(/comes back whole|nothing (is )?lost|everything comes back/i);
  });

  it("doesn't say the price is the same for any size: it steps at 4, 11 and 101 members", () => {
    const { container } = show();
    const html = documentOf(PAGES[0]!, APP);
    for (const words of [container.textContent, html]) expect(words).not.toMatch(/however many|any size|never changes/i);
  });

  it("holds no inline style, which the page's policy would drop", () => {
    const { container } = show();
    expect(container.querySelectorAll("[style], style, script")).toHaveLength(0);
  });
});

describe("edge cases", () => {
  it("has a place on the page for each link within it, each id once", () => {
    const { container } = show();
    const ids = [...container.querySelectorAll("[id]")].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    const within = [...container.querySelectorAll('a[href*="#"]')].map((a) => a.getAttribute("href")!.split("#")[1]!);
    expect(within).toEqual(["main", "try"]);
    for (const id of within) expect(ids).toContain(id);
  });

  it("shows only pictures that exist, each described and with its real size, so nothing jumps as they load", () => {
    const { container } = show();
    const pictures = [...container.querySelectorAll("img, source")];
    expect(pictures).toHaveLength(4);
    for (const p of pictures) {
      const file = site(p.getAttribute("src") ?? p.getAttribute("srcset")!);
      expect(existsSync(file)).toBe(true);
      if (p.tagName === "IMG") expect(p.getAttribute("alt")!.length).toBeGreaterThan(15);
      // A lossy WebP's own size: two 14-bit numbers after its frame's start code.
      const bytes = readFileSync(file);
      const at = bytes.indexOf(Buffer.from([0x9d, 0x01, 0x2a])) + 3;
      expect([p.getAttribute("width"), p.getAttribute("height")]).toEqual([String(bytes.readUInt16LE(at) & 0x3fff), String(bytes.readUInt16LE(at + 2) & 0x3fff)]);
    }
  });

  it("serves the font's license beside the font (decision 0141)", () => {
    const license = readFileSync(site("/fonts/figtree/OFL.txt"), "utf8");
    expect(license).toContain("Copyright 2022 The Figtree Project Authors");
    expect(license).toContain("SIL OPEN FONT LICENSE Version 1.1");
    expect(existsSync(site("/fonts/figtree/figtree.woff2"))).toBe(true);
  });

  it("words a plan with a cap of its own, and storage past a terabyte", () => {
    expect(planLines({ ...PLAN_LIMITS.business, memberCap: 1_000, storageBytes: 2 * 1024 ** 4, historyDays: 90 })).toEqual({ who: "Up to 1000 members", what: "2 TB of files, 90 days of page history, and our AI at cost plus 10%." });
  });
});
