// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, type MadeToken, type NewToken, type Tokens, type TokenView } from "../workspace/api.ts";
import { LEVEL_NAMES, TokensScreen } from "./TokensScreen.tsx";

/** The Tokens screen (M6 PR 3a): making a token shown once, the lists, revoking, and what it says when it can't. */
afterEach(cleanup);

const view = (over: Partial<TokenView> = {}): TokenView => ({
  id: "tok_1",
  name: "Laptop",
  level: "read",
  prefix: "fw_abcDEF",
  createdAt: "2026-12-01T10:00:00.000Z",
  expiresAt: null,
  lastUsedAt: null,
  expired: false,
  person: { id: "u_me", name: "Me" },
  ...over,
});
const SECRET = `fw_${"A".repeat(43)}`;

function setup(first: Tokens | Error, { makeFails, copies = true }: { makeFails?: Error; copies?: boolean } = {}) {
  let state: Tokens | Error = first;
  const made: NewToken[] = [];
  const revoked: string[] = [];
  const copied: string[] = [];
  const tokens = async () => {
    if (state instanceof Error) throw state;
    return state;
  };
  const make = async (input: NewToken): Promise<MadeToken> => {
    made.push(input);
    if (makeFails) throw makeFails;
    const v = view({ id: `tok_${made.length + 1}`, name: input.name, level: input.level, expiresAt: input.expiresInDays === null ? null : "2027-03-01T10:00:00.000Z" });
    if (!(state instanceof Error)) state = { ...state, mine: [v, ...state.mine] };
    return { token: SECRET, view: v };
  };
  const revoke = async (id: string) => {
    revoked.push(id);
    if (!(state instanceof Error)) state = { ...state, mine: state.mine.filter((t) => t.id !== id), everyone: state.everyone?.filter((t) => t.id !== id) ?? null };
  };
  const copy = async (text: string) => {
    copied.push(text);
    return copies;
  };
  render(<TokensScreen workspaceName="Studio" tokens={tokens} make={make} revoke={revoke} copy={copy} />);
  return { made, revoked, copied, set: (next: Tokens | Error) => (state = next) };
}
const form = () => screen.getByRole("form", { name: "Make an access key" });
const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A token's Revoke button, named with its first characters too. */
const revokeButton = (name: string) => screen.getByRole("button", { name: new RegExp(`^Revoke ${esc(name)} \\(fw_`) });
/** Confirms revoking a token whose Revoke button was pressed. */
const confirmRevoke = (name: string) =>
  fireEvent.click(within(screen.getByRole("group", { name: new RegExp(`^Revoke ${esc(name)} \\(fw_.*\\?$`) })).getByRole("button", { name: `Revoke ${name}` }));
const fill = (name: string) => fireEvent.change(within(form()).getByLabelText("Name"), { target: { value: name } });

describe("positive", () => {
  it("makes a token with a name, level and expiry, shows it once to copy, and lists it", async () => {
    const { made, copied } = setup({ mcpEnabled: true, mine: [], everyone: null });
    await screen.findByText("You have none here.");
    fill("  Claude Code  ");
    fireEvent.click(within(form()).getByLabelText(LEVEL_NAMES.write));
    fireEvent.change(within(form()).getByLabelText("Expires"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    const shown = (await screen.findByLabelText(/Your new key, “Claude Code”/)) as HTMLInputElement;
    expect(made).toEqual([{ name: "Claude Code", level: "write", expiresInDays: 30 }]);
    expect(shown.value).toBe(SECRET);
    expect(shown.readOnly).toBe(true);
    const box = screen.getByRole("group", { name: "Your new key" });
    expect(within(box).getByText(/it won't be shown again/)).toBeTruthy();
    // Where to point the tool: this origin's /mcp.
    expect(within(box).getByText(`${location.origin}/mcp`).tagName).toBe("CODE");
    // It has the keyboard, and a screen reader is told, in a region that was there before.
    expect(document.activeElement).toBe(shown);
    expect(screen.getByRole("status").textContent).toBe("Key “Claude Code” made. Copy it now: it won't be shown again.");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await within(box).findByText("Copied.");
    expect(copied).toEqual([SECRET]);
    const row = screen.getByRole("listitem", { name: /Claude Code/ });
    expect(within(row).getByText(LEVEL_NAMES.write)).toBeTruthy();
    expect(within(row).getByText("fw_abcDEF…")).toBeTruthy();
    // Done takes the token away, for good.
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByDisplayValue(SECRET)).toBeNull();
    expect([...document.querySelectorAll("input")].some((i) => i.value === SECRET)).toBe(false);
    // The keyboard goes back to the start of the form.
    expect(document.activeElement).toBe(within(form()).getByLabelText("Name"));
    // The form is ready for another, at the defaults.
    expect((within(form()).getByLabelText("Name") as HTMLInputElement).value).toBe("");
    expect((within(form()).getByLabelText(LEVEL_NAMES.read) as HTMLInputElement).checked).toBe(true);
    expect((within(form()).getByLabelText("Expires") as HTMLSelectElement).value).toBe("90");
  });

  it("revokes a token after asking, and keeps it when the person changes their mind", async () => {
    const { revoked } = setup({ mcpEnabled: true, mine: [view(), view({ id: "tok_2", name: "Desktop" })], everyone: null });
    await screen.findByRole("listitem", { name: /Laptop/ });
    fireEvent.click(revokeButton("Laptop"));
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(revoked).toEqual([]);
    fireEvent.click(revokeButton("Desktop"));
    confirmRevoke("Desktop");
    await waitFor(() => expect(screen.queryByRole("listitem", { name: /Desktop/ })).toBeNull());
    expect(revoked).toEqual(["tok_2"]);
    expect(screen.getByRole("listitem", { name: /Laptop/ })).toBeTruthy();
  });

  it("shows owners and admins everyone else's tokens, with whose they are", async () => {
    const mine = view();
    const theirs = view({ id: "tok_9", name: "Their bot", person: { id: "u_2", name: "Sam" }, level: "trash" });
    const { revoked } = setup({ mcpEnabled: true, mine: [mine], everyone: [mine, theirs] });
    await screen.findByRole("heading", { name: "Everyone else's" });
    const row = screen.getByRole("listitem", { name: /Their bot/ });
    expect(within(row).getByText("Sam")).toBeTruthy();
    expect(within(row).getByText(LEVEL_NAMES.trash)).toBeTruthy();
    // Their own token is in their list only.
    expect(screen.getAllByRole("listitem", { name: /Laptop/ })).toHaveLength(1);
    fireEvent.click(within(row).getByRole("button", { name: /^Revoke Their bot \(fw_/ }));
    confirmRevoke("Their bot");
    await screen.findByText("Nobody else has any here.");
    expect(revoked).toEqual(["tok_9"]);
  });

  it("warns not to put a token in a connector a whole team shares", async () => {
    setup({ mcpEnabled: true, mine: [], everyone: null });
    expect((await screen.findByText(/a connector a whole team shares/)).textContent).toMatch(/your Private pages included/);
  });
});

describe("negative", () => {
  it("with MCP off, says so and offers no way to make one, but still lists and revokes", async () => {
    const { revoked } = setup({ mcpEnabled: false, mine: [view()], everyone: null });
    await screen.findByText(/Studio doesn't let members connect their own AI tools/);
    expect(screen.queryByRole("form", { name: "Make an access key" })).toBeNull();
    fireEvent.click(revokeButton("Laptop"));
    confirmRevoke("Laptop");
    await waitFor(() => expect(revoked).toEqual(["tok_1"]));
  });

  it("asks for a name rather than sending an empty one", async () => {
    const { made } = setup({ mcpEnabled: true, mine: [], everyone: null });
    await screen.findByRole("form", { name: "Make an access key" });
    fill("   ");
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Give the key a name/);
    expect(made).toEqual([]);
  });

  it("says why making one failed, and shows no token", async () => {
    setup({ mcpEnabled: true, mine: [], everyone: null }, { makeFails: new ApiError(409, "you have 25 access keys and connected apps here: revoke one first") });
    await screen.findByRole("form", { name: "Make an access key" });
    fill("One more");
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Making the key didn't work: you have 25 access keys and connected apps here: revoke one first");
    expect(screen.queryByLabelText(/Your new key/)).toBeNull();
  });

  it("says when the list can't be had, offline in its own words", async () => {
    setup(new ApiError(0, "can't reach the server"));
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing your keys needs a connection. Try again once you're online.");
    cleanup();
    setup(new ApiError(403, "guests can't have access keys"));
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing your keys didn't work: guests can't have access keys");
  });

  it("when the browser won't copy, says to copy it by hand, and the token stays shown", async () => {
    setup({ mcpEnabled: true, mine: [], everyone: null }, { copies: false });
    await screen.findByRole("form", { name: "Make an access key" });
    fill("Laptop");
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
    await within(screen.getByRole("group", { name: "Your new key" })).findByText(/Couldn't copy: select the key and copy it yourself/);
    expect(screen.getByRole("status").textContent).toMatch(/Couldn't copy/);
    expect(screen.getByDisplayValue(SECRET)).toBeTruthy();
  });
});

describe("negative", () => {
  it("a token made when the list can't be refreshed is still shown, and the alert says the list is out of date, not that making failed", async () => {
    const world = setup({ mcpEnabled: true, mine: [], everyone: null });
    await screen.findByRole("form", { name: "Make an access key" });
    world.set(new ApiError(0, "can't reach the server"));
    fill("Kept");
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    expect((await screen.findByLabelText(/Your new key, “Kept”/) as HTMLInputElement).value).toBe(SECRET);
    expect((await screen.findByRole("alert")).textContent).toBe("The key was made, but the list couldn't be brought up to date: you're offline.");
  });

  it("revoking a token someone else revoked first takes it off the list, saying nothing went wrong", async () => {
    let state: Tokens = { mcpEnabled: true, mine: [view(), view({ id: "tok_2", name: "Desktop" })], everyone: null };
    render(
      <TokensScreen
        workspaceName="Studio"
        tokens={async () => state}
        make={async () => {
          throw new Error("unused");
        }}
        revoke={async (id) => {
          // An owner revoked it a moment ago.
          state = { ...state, mine: state.mine.filter((t) => t.id !== id) };
          throw new ApiError(404, "no such access key");
        }}
      />,
    );
    await screen.findByRole("listitem", { name: /Desktop/ });
    fireEvent.click(revokeButton("Desktop"));
    confirmRevoke("Desktop");
    await waitFor(() => expect(screen.queryByRole("listitem", { name: /Desktop/ })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("“Desktop” revoked.");
  });

  it("a revoke that fails for another reason says so and still shows what's true now", async () => {
    let asked = 0;
    render(
      <TokensScreen
        workspaceName="Studio"
        tokens={async () => {
          asked++;
          return { mcpEnabled: true, mine: [view()], everyone: null };
        }}
        make={async () => {
          throw new Error("unused");
        }}
        revoke={async () => {
          throw new ApiError(500, "internal error");
        }}
      />,
    );
    await screen.findByRole("listitem", { name: /Laptop/ });
    fireEvent.click(revokeButton("Laptop"));
    confirmRevoke("Laptop");
    expect((await screen.findByRole("alert")).textContent).toBe("Revoking it didn't work: internal error");
    await waitFor(() => expect(asked).toBe(2));
    expect(screen.getByRole("listitem", { name: /Laptop/ })).toBeTruthy();
    // The confirmation closed, back to the plain Revoke button.
    expect(revokeButton("Laptop")).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("moves the keyboard with each step: to the confirmation, back to Revoke on Keep it, and to the form once revoked", async () => {
    setup({ mcpEnabled: true, mine: [view(), view({ id: "tok_2", name: "Desktop" })], everyone: null });
    await screen.findByRole("listitem", { name: /Laptop/ });
    fireEvent.click(revokeButton("Laptop"));
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Revoke Laptop"));
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(document.activeElement).toBe(revokeButton("Laptop")));
    fireEvent.click(revokeButton("Desktop"));
    confirmRevoke("Desktop");
    await waitFor(() => expect(screen.queryByRole("listitem", { name: /Desktop/ })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(within(form()).getByLabelText("Name")));
  });

  it("shows a connected app by its name, where it came from and when, with no token characters (M6 PR 4a)", async () => {
    const { revoked } = setup({
      mcpEnabled: true,
      mine: [view({ id: "tok_a", name: "Agent", prefix: null, app: { kind: "metadata", host: "agent.example" } }), view({ id: "tok_b", name: "CLI", prefix: null, app: { kind: "registered" } })],
      everyone: null,
    });
    const agent = await screen.findByRole("listitem", { name: /Agent/ });
    expect(within(agent).getByText(/Connected app, from agent\.example/)).toBeTruthy();
    expect(within(agent).queryByText(/Starts with/)).toBeNull();
    expect(within(screen.getByRole("listitem", { name: /CLI/ })).getByText(/Connected app, registered itself/)).toBeTruthy();
    const day = new Date("2026-12-01T10:00:00.000Z").toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    fireEvent.click(screen.getByRole("button", { name: `Revoke Agent (connected app, ${day})` }));
    fireEvent.click(within(screen.getByRole("group", { name: `Revoke Agent (connected app, ${day})?` })).getByRole("button", { name: "Revoke Agent" }));
    await waitFor(() => expect(revoked).toEqual(["tok_a"]));
  });

  it("two tokens with the same name have Revoke buttons that tell them apart", async () => {
    setup({ mcpEnabled: true, mine: [view(), view({ id: "tok_2", prefix: "fw_zzzZZZ" })], everyone: null });
    await screen.findAllByRole("listitem", { name: /Laptop/ });
    expect(screen.getByRole("button", { name: "Revoke Laptop (fw_abcDEF…)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revoke Laptop (fw_zzzZZZ…)" })).toBeTruthy();
  });

  it("shows an expired token as expired, one never used as never, one with no expiry as never, and a person who left", async () => {
    setup({
      mcpEnabled: true,
      mine: [view({ expired: true, expiresAt: "2026-12-08T10:00:00.000Z" })],
      everyone: [view({ expired: true, expiresAt: "2026-12-08T10:00:00.000Z" }), view({ id: "tok_x", name: "Old bot", person: { id: "u_gone", name: null }, lastUsedAt: "2026-12-10T08:00:00.000Z" })],
    });
    const mine = await screen.findByRole("listitem", { name: /Laptop/ });
    expect(within(mine).getByText("Expired")).toBeTruthy();
    const theirs = screen.getByRole("listitem", { name: /Old bot/ });
    expect(within(theirs).getByText("Someone who left")).toBeTruthy();
    expect(within(theirs).getByText("Never expires")).toBeTruthy();
    expect(within(mine).getByText("Last used never")).toBeTruthy();
    expect(within(theirs).queryByText("Last used never")).toBeNull();
  });

  it("revoking the token just made takes it off the screen too", async () => {
    setup({ mcpEnabled: true, mine: [], everyone: null });
    await screen.findByRole("form", { name: "Make an access key" });
    fill("Brief");
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByDisplayValue(SECRET);
    fireEvent.click(revokeButton("Brief"));
    confirmRevoke("Brief");
    await waitFor(() => expect(screen.queryByDisplayValue(SECRET)).toBeNull());
  });

  it("keeps Unicode and long names whole, counting characters as the server does, and makes one with no expiry", async () => {
    const { made } = setup({ mcpEnabled: true, mine: [], everyone: null });
    await screen.findByRole("form", { name: "Make an access key" });
    // 100 emoji are 200 UTF-16 units, and still 100 characters: allowed.
    fill("🔑".repeat(100));
    fireEvent.change(within(form()).getByLabelText("Expires"), { target: { value: "never" } });
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByRole("listitem", { name: "🔑".repeat(100) });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fill("Ünïcödé 🔑 bot");
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByRole("listitem", { name: /Ünïcödé 🔑 bot/ });
    expect(made).toEqual([
      { name: "🔑".repeat(100), level: "read", expiresInDays: null },
      { name: "Ünïcödé 🔑 bot", level: "read", expiresInDays: 90 },
    ]);
    // 101 characters are refused before anything is sent.
    fill("é".repeat(101));
    fireEvent.click(screen.getByRole("button", { name: "Make key" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A key's name is at most 100 characters.");
    expect(made).toHaveLength(2);
  });

  it("buttons wait while a change is on its way, so a double click makes one token", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const made: NewToken[] = [];
    render(
      <TokensScreen
        workspaceName="Studio"
        tokens={async () => ({ mcpEnabled: true, mine: [], everyone: null })}
        make={async (input) => {
          made.push(input);
          await gate;
          return { token: SECRET, view: view({ name: input.name }) };
        }}
        revoke={async () => undefined}
      />,
    );
    await screen.findByRole("form", { name: "Make an access key" });
    fill("Once");
    const button = screen.getByRole("button", { name: "Make key" }) as HTMLButtonElement;
    // Both clicks before the button is drawn disabled.
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await act(async () => release());
    await screen.findByDisplayValue(SECRET);
    expect(made).toHaveLength(1);
  });
});
