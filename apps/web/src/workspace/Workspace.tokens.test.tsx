// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settingsLink, settingsListed } from "../ui/testing.ts";
import type { Account, AiSettings, AiStatus, Tokens } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { AI_PATH, SETTINGS_PATH, TOKENS_PATH } from "./settings.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * The Tokens screen in the workspace (M6 PR 3a): reached from the sidebar by members and up while MCP is on, or while
 * AI is, for the activity list of what chat did (M6 PR 4b).
 */
afterEach(cleanup);

const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });
const status = (mcpEnabled: boolean, available = false): AiStatus => ({
  available,
  reason: available ? null : "off",
  where: available ? "Answers by Claude" : null,
  privateAsked: false,
  privateAllowed: false,
  mcpEnabled,
});

function setup(account: Account, path: string, mcp: boolean, tokens: Tokens = { mcpEnabled: mcp, mine: [], everyone: null }, ai = false) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], account);
  let statuses = 0;
  let answered: Promise<AiStatus> = Promise.resolve(status(mcp, ai));
  api.aiStatus = () => {
    statuses++;
    answered = Promise.resolve(status(mcp, ai));
    return answered;
  };
  api.tokens = async () => tokens;
  const connector = fakeConnector();
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={connector.connect} rows={rows} path={at} navigate={(p) => visited.push(p)} />;
  const rendered = render(view(path));
  /** Waits until the AI status has been asked for, answered, and the answer drawn. */
  const drawn = async () => {
    await waitFor(() => expect(statuses).toBeGreaterThan(0));
    await act(async () => {
      await answered;
      await new Promise((r) => setTimeout(r, 0));
    });
  };
  return { visited, statuses: () => statuses, drawn, go: (at: string) => rendered.rerender(view(at)) };
}
const tokensLink = () => settingsLink("Connected AI tools");

describe("positive", () => {
  it("lists the screen for members in Settings, and opens it", async () => {
    const { visited, go } = setup(as("member"), SETTINGS_PATH, true);
    await waitFor(() => expect(tokensLink()).not.toBeNull());
    fireEvent.click(tokensLink()!);
    expect(visited).toEqual([TOKENS_PATH]);
    go(TOKENS_PATH);
    await screen.findByRole("heading", { level: 1, name: "Connected AI tools" });
    expect(screen.getByRole("heading", { level: 2, name: "Your keys and connected apps" })).toBeTruthy();
    await screen.findByRole("form", { name: "Make an access key" });
    expect(tokensLink()!.getAttribute("aria-current")).toBe("page");
  });

  it("lists it whatever is on, so tokens made earlier can be revoked", async () => {
    for (const [mcp, ai] of [
      [false, true],
      [false, false],
    ] as const) {
      const { drawn } = setup(as("member"), SETTINGS_PATH, mcp, undefined, ai);
      await drawn();
      expect(tokensLink()).not.toBeNull();
      cleanup();
    }
  });

  it("opened while AI is on and MCP off, the screen says tokens can't be made and lists the activity", async () => {
    setup(as("member"), TOKENS_PATH, false, undefined, true);
    await waitFor(() => expect(tokensLink()).not.toBeNull());
    await screen.findByText(/Studio doesn't let members connect their own AI tools/);
    await screen.findByRole("heading", { name: "What AI tools did" });
    expect(screen.queryByRole("form", { name: "Make an access key" })).toBeNull();
  });

  it("owners and admins see it too", async () => {
    for (const role of ["owner", "admin"] as const) {
      setup(as(role), SETTINGS_PATH, true);
      await waitFor(() => expect(tokensLink()).not.toBeNull());
      cleanup();
    }
  });
});

describe("negative", () => {
  it("a guest gets no link and no screen, even at its address", async () => {
    setup(as("guest"), TOKENS_PATH, true);
    await screen.findByText("Guests can't connect AI tools.");
    expect(settingsListed()).toEqual(["General"]);
    expect(tokensLink()).toBeNull();
    expect(screen.queryByRole("form", { name: "Make an access key" })).toBeNull();
  });
});

describe("edge cases", () => {
  it("an owner who turns MCP on on the AI screen can make a token at once", async () => {
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], as("owner"));
    let mcp = false;
    const settings = (): AiSettings => ({
      aiEnabled: true,
      mcpEnabled: mcp,
      mode: "managed",
      model: "claude-opus-5-5",
      keyHint: null,
      endpointUrl: null,
      keyBroken: false,
      monthlyCapMicros: null,
      personCapMicros: null,
      serverCapMicros: 10_000_000,
      billed: false,
      paymentFailing: false,
      paidDefaultMicros: 50_000_000,
      paidMaxMicros: 500_000_000,
      managedAvailable: true,
      managedOnPlan: true,
      ownKeysAvailable: true,
      claudeModels: ["claude-opus-5-5"],
      month: { month: "2026-12-01", spentMicros: 0, reservedMicros: 0, requests: 0, byPerson: [], byFeature: [] },
    });
    api.aiStatus = async () => status(mcp);
    api.aiSettings = async () => settings();
    api.saveAiSettings = async (change) => {
      mcp = change.mcpEnabled ?? mcp;
      return settings();
    };
    const connector = fakeConnector();
    const view = (path: string) => <Workspace api={api} connect={connector.connect} rows={rows} path={path} navigate={() => undefined} />;
    const { rerender } = render(view(AI_PATH));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Let members connect their own AI tools" }));
    await waitFor(() => expect((screen.getByRole("checkbox", { name: "Let members connect their own AI tools" }) as HTMLInputElement).checked).toBe(true));
    api.tokens = async () => ({ mcpEnabled: mcp, mine: [], everyone: null });
    rerender(view(TOKENS_PATH));
    await screen.findByRole("form", { name: "Make an access key" });
  });

  it("opened at its address while MCP is off, the screen says so and is marked in the list", async () => {
    setup(as("member"), TOKENS_PATH, false);
    await screen.findByText(/Studio doesn't let members connect their own AI tools/);
    expect(tokensLink()!.getAttribute("aria-current")).toBe("page");
  });

  it("on a phone, the Tokens screen counts as a screen of its own, so the page list stays closed over it", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ media: query, matches: query === "(max-width: 720px)", addEventListener: () => undefined, removeEventListener: () => undefined }) as unknown as MediaQueryList,
    );
    try {
      const list = () => screen.getByRole("navigation", { name: "Pages", hidden: true });
      // At the start, with no page open, the drawer opens by itself...
      setup(as("member"), "/", true);
      await waitFor(() => expect(list().className).toBe("sidebar drawer open"));
      cleanup();
      // ...but not over the Tokens screen.
      setup(as("member"), TOKENS_PATH, true);
      await screen.findByRole("form", { name: "Make an access key", hidden: true });
      // The drawer opens by itself only after the first sync, when the page list is known: wait for it.
      await screen.findByRole("link", { name: "Alpha", hidden: true });
      expect(list().className).toBe("sidebar drawer");
    } finally {
      vi.restoreAllMocks();
    }
  });
});
