// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { LinkRow } from "../rows/queries.ts";
import { LinkSection, type LinkSectionProps } from "./LinkSection.tsx";

/** The share dialog's links (M2 PR 12c); Workspace.links.test.tsx runs them in the workspace on synced rows. */
afterEach(cleanup);

const URL_MADE = `https://ws.example.test/s/${"A".repeat(43)}`;
const link = (id: string, over: Partial<LinkRow> = {}): LinkRow => ({
  id,
  createdBy: "u_me",
  name: "Ada",
  role: "member",
  createdAt: "2026-12-01T12:00:00.000Z",
  lastViewedAt: null,
  fromId: "p_1",
  fromTitle: "Alpha",
  depth: 0,
  ...over,
});

/** `browserCopy`: leave `copy` out, so the section uses the browser's clipboard. */
function setup(over: Partial<LinkSectionProps> = {}, browserCopy = false) {
  const calls: string[] = [];
  const copied: string[] = [];
  let make: (replacing: readonly string[]) => Promise<string | null> = async (replacing) => (calls.push(`make ${replacing.join(",")}`), URL_MADE);
  const props: LinkSectionProps = {
    links: [],
    enabled: true,
    me: "u_me",
    onMake: (replacing) => make(replacing),
    onRevoke: (id) => calls.push(`revoke ${id}`),
    day: (iso) => iso.slice(0, 10),
    copy: async (text) => void copied.push(text),
    ...over,
  };
  if (browserCopy) delete props.copy;
  const view = render(<LinkSection {...props} />);
  return { calls, copied, view, props, setMake: (m: typeof make) => (make = m) };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });

describe("positive", () => {
  it("makes a link and shows its URL once, ready to copy", async () => {
    const t = setup();
    expect(screen.getByText("No link to this page.")).toBeTruthy();
    await act(async () => fireEvent.click(button("Make a link")));
    expect(t.calls).toEqual(["make "]);
    const made = screen.getByRole("group", { name: "New link" });
    expect((within(made).getByRole("textbox", { name: "Link" }) as HTMLInputElement).value).toBe(URL_MADE);
    expect(made.textContent).toContain("It's shown only once");
    await act(async () => fireEvent.click(button("Copy link")));
    expect(t.copied).toEqual([URL_MADE]);
    expect(button("Copied")).toBeTruthy();
  });

  it("lists the page's links with who made them, when, and when last opened, and revokes one", () => {
    const t = setup({ links: [link("l_1"), link("l_2", { createdBy: "u_bo", name: "Bo", lastViewedAt: "2026-12-05T08:00:00.000Z" })] });
    const items = within(screen.getByRole("list", { name: "Links to this page" })).getAllByRole("listitem");
    expect(items.map((i) => i.querySelector(".name")!.textContent)).toEqual([
      "Link made by you, 2026-12-01 · not opened yet",
      "Link made by Bo, 2026-12-01 · last opened 2026-12-05",
    ]);
    fireEvent.click(button("Revoke the link made by Bo"));
    expect(t.calls).toEqual(["revoke l_2"]);
  });

  it("replaces the page's own links, not those of pages above", async () => {
    const t = setup({ links: [link("l_1"), link("l_2"), link("l_up", { depth: 1, fromId: "p_0", fromTitle: "Top" })] });
    expect(within(screen.getByRole("list", { name: "Links through pages above" })).getByRole("listitem").textContent).toBe("Also open to anyone with the link to “Top”, made by you");
    expect(screen.getByText("Replacing makes a new link and stops the old one working.")).toBeTruthy();
    await act(async () => fireEvent.click(button("Replace links")));
    expect(t.calls).toEqual(["make l_1,l_2"]);
  });
});

describe("negative", () => {
  it("offers no way to make a link while links are off, but still lists and revokes those there are", () => {
    const t = setup({ enabled: false, links: [link("l_1")] });
    expect(screen.getByText("Links are turned off in this workspace, so no link to its pages opens.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Make a link|Replace/ })).toBeNull();
    expect(screen.queryByText("Replacing makes a new link and stops the old one working.")).toBeNull();
    fireEvent.click(button("Revoke the link made by you"));
    expect(t.calls).toEqual(["revoke l_1"]);
  });

  it("shows no URL when the link wasn't made, and lets the person try again", async () => {
    const t = setup();
    t.setMake(async () => null);
    await act(async () => fireEvent.click(button("Make a link")));
    expect(screen.queryByRole("group", { name: "New link" })).toBeNull();
    expect((button("Make a link") as HTMLButtonElement).disabled).toBe(false);
  });

  it("says so when the link can't be copied", async () => {
    setup({ copy: () => Promise.reject(new Error("denied")) });
    await act(async () => fireEvent.click(button("Make a link")));
    await act(async () => fireEvent.click(button("Copy link")));
    expect(screen.getByText("Couldn't copy. Select the link and copy it yourself.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
  });

  it("says when a link opens nothing because its maker left or became a guest", () => {
    setup({ links: [link("l_1", { createdBy: "u_x", name: "", role: null }), link("l_2", { createdBy: "u_g", name: "Gus", role: "guest" })] });
    const names = screen.getAllByRole("listitem").map((i) => i.querySelector(".name")!.textContent);
    expect(names).toEqual([
      "Link made by a former member, 2026-12-01 · not opened yet · doesn't open: its maker left the workspace",
      "Link made by Gus, 2026-12-01 · not opened yet · doesn't open: its maker is now a guest",
    ]);
  });
});

describe("edge cases", () => {
  it("can't be pressed twice while a link is being made", async () => {
    const t = setup();
    let finish: (url: string | null) => void = () => {};
    t.setMake(() => new Promise((r) => (finish = r)));
    fireEvent.click(button("Make a link"));
    expect((button("Make a link") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish(URL_MADE));
    expect((button("Make a link") as HTMLButtonElement).disabled).toBe(false);
  });

  it("says just now for a link the server hasn't sent back, and one link replaces as 'Replace link'", () => {
    setup({ links: [link("l_new", { createdAt: null })] });
    expect(screen.getByRole("listitem").querySelector(".name")!.textContent).toBe("Link made by you, just now · not opened yet");
    expect(button("Replace link")).toBeTruthy();
  });

  it("forgets 'Copied' when another link is made, and an untitled page above reads Untitled", async () => {
    setup({ links: [link("l_up", { depth: 2, fromTitle: " " })] });
    expect(screen.getByRole("listitem").textContent).toContain("“Untitled”");
    await act(async () => fireEvent.click(button("Make a link")));
    await act(async () => fireEvent.click(button("Copy link")));
    await act(async () => fireEvent.click(button("Make a link")));
    expect(button("Copy link")).toBeTruthy();
  });

  it("copies with the browser's clipboard by default, and fails cleanly without one", async () => {
    setup({}, true);
    const clipboard = (navigator as { clipboard?: unknown }).clipboard;
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (s: string) => void written.push(s) }, configurable: true });
    await act(async () => fireEvent.click(button("Make a link")));
    await act(async () => fireEvent.click(button("Copy link")));
    expect(written).toEqual([URL_MADE]);
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    await act(async () => fireEvent.click(button("Copied")));
    expect(screen.getByText("Couldn't copy. Select the link and copy it yourself.")).toBeTruthy();
    Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
  });
});
