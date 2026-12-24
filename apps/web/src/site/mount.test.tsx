// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountSite } from "./mount.tsx";
import { prerender, withPage } from "./prerender.tsx";

const HTML = readFileSync(join(import.meta.dirname, "../../site/index.html"), "utf8");
const APP = "https://app.example.com";
/** The built page's body, as a browser would have it before the script runs. */
const load = (html: string) => (document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(html)![1]!.replace(/<script[\s\S]*?<\/script>/g, ""));

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("positive", () => {
  it("writes the whole page into the HTML, prices included, so it reads without its script", () => {
    load(withPage(HTML, APP));
    expect(document.querySelector("h1")!.textContent).toBe("The whole project, with everyone in it.");
    expect(document.querySelector('[data-testid="price"]')!.textContent).toBe("$99");
    expect(document.querySelectorAll("article")).toHaveLength(4);
  });

  it("takes the written page over as it is, without a mismatch, and its slider works", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    load(withPage(HTML, APP));
    const h1 = document.querySelector("h1");
    let root!: ReturnType<typeof mountSite>;
    await act(async () => void (root = mountSite(document)));
    // The same element, not one drawn anew: React throws the page away when what it finds isn't what it expects.
    expect(document.querySelector("h1")).toBe(h1);
    expect(errors).not.toHaveBeenCalled();
    act(() => void fireEvent.change(document.querySelector('input[type="range"]')!, { target: { value: "8" } }));
    expect(document.querySelector('[data-testid="price"]')!.textContent).toBe("$39");
    act(() => root.unmount());
  });

  it("builds with the address given, or production's", () => {
    const built = (url: string | undefined) => (prerender(url).transformIndexHtml as { handler: (html: string) => string }).handler(HTML);
    expect(built(APP)).toContain(`href="${APP}/check/"`);
    expect(built(undefined)).toContain('data-app="https://app.decklepad.com"');
  });
});

describe("negative", () => {
  it("fails the build on a wrong address or a page without its root", () => {
    expect(() => prerender("https://app.example.com/pricing")).toThrow("VITE_APP_URL");
    expect(() => withPage("<body></body>", APP)).toThrow("no empty #root");
  });

  it("won't mount without a root element", () => {
    expect(() => mountSite(document)).toThrow("no #root element");
  });
});

describe("edge cases", () => {
  it("keeps a price's dollar sign as written: a replacement pattern would eat it", () => {
    // "$&" would put the empty root in its place.
    expect(withPage(HTML, "https://a.example.com/$&")).toContain('data-app="https://a.example.com/$&"');
    const html = withPage(HTML, APP);
    expect(html).toContain("$99");
    expect(html.match(/<div id="root"/g)).toHaveLength(1);
  });

  it("won't write the page twice into one already written", () => {
    expect(() => withPage(withPage(HTML, APP), APP)).toThrow("no empty #root");
  });
});
