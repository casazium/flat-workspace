// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, SIGN_OUT_PENDING_CODE, type OAuthCheck } from "../workspace/api.ts";
import { ConsentPage, KEPT, paramsOf, SIGN_OUT_PENDING_CONSENT_TEXT, type ConsentPageProps } from "./ConsentPage.tsx";

/**
 * The OAuth consent screen (M6 PR 4a, decision 0085): it checks the app's request, asks the person to sign in, shows
 * who the app says it is and where it sends them, and only a click connects or declines. It never leaves on its own.
 */
afterEach(cleanup);

const SEARCH = "?client_id=cli_abcdefghijklmnop&redirect_uri=https%3A%2F%2Fagent.example%2Fcb&response_type=code&code_challenge=x&code_challenge_method=S256&state=s1";
type Ok = Extract<OAuthCheck, { state: "ok" }>;
const ok = (over: Partial<Ok> = {}): Ok => ({
  state: "ok",
  app: { name: "Agent", from: { kind: "metadata", host: "agent.example" }, verified: true, refreshes: true },
  redirect: { host: "agent.example", loopback: false },
  maxLevel: "write",
  account: { email: "ben@example.test", workspaces: [{ id: "w1", name: "Studio", mcpEnabled: true, full: false }] },
  ...over,
});

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k), map };
}

function setup(answers: Array<OAuthCheck | Error>, { search = SEARCH, approve, deny, storage = memoryStorage() }: { search?: string; approve?: () => Promise<{ redirect: string }>; deny?: () => Promise<{ redirect: string }>; storage?: ReturnType<typeof memoryStorage> } = {}) {
  const checked: Array<Record<string, string>> = [];
  const approved: Array<{ params: Record<string, string>; choice: unknown }> = [];
  const denied: Array<Record<string, string>> = [];
  const went: string[] = [];
  const api: ConsentPageProps["api"] = {
    oauthCheck: async (params) => {
      checked.push(params);
      const next = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (next instanceof Error) throw next;
      return next;
    },
    oauthApprove: async (params, choice) => {
      approved.push({ params, choice });
      return approve ? approve() : { redirect: "https://agent.example/cb?code=fwc_1&state=s1" };
    },
    oauthDeny: async (params) => {
      denied.push(params);
      return deny ? deny() : { redirect: "https://agent.example/cb?error=access_denied" };
    },
    requestCode: async () => undefined,
    signIn: async () => undefined,
    signInMethods: async () => ({ code: true, google: false }),
    googleUrl: async () => "https://accounts.google.com/",
  };
  render(<ConsentPage api={api} search={search} go={(url) => went.push(url)} storage={storage} />);
  return { checked, approved, denied, went, storage };
}
const connectForm = (name = "Agent") => screen.getByRole("form", { name: `Connect ${name}` });

describe("positive", () => {
  it("shows who's signed in, the app, where it sends them, and connects with the choices made", async () => {
    const s = setup([ok({ account: { email: "ben@example.test", workspaces: [{ id: "w1", name: "Studio", mcpEnabled: true, full: false }, { id: "w2", name: "Lab", mcpEnabled: true, full: false }] } })]);
    expect(await screen.findByRole("heading", { name: "Connect “Agent” from agent.example?" })).toBeTruthy();
    expect(screen.getByText("ben@example.test")).toBeTruthy();
    expect(screen.getAllByText("agent.example")).toHaveLength(2);
    expect(screen.queryByText("not verified")).toBeNull();
    const form = connectForm();
    // Two workspaces: none is chosen for the person.
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("Choose a workspace to connect it to.");
    expect(s.approved).toEqual([]);
    fireEvent.click(within(form).getByRole("radio", { name: "Lab" }));
    fireEvent.click(within(form).getByRole("radio", { name: "Read" }));
    fireEvent.change(within(form).getByRole("combobox", { name: "For" }), { target: { value: "30" } });
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(s.went).toEqual(["https://agent.example/cb?code=fwc_1&state=s1"]));
    expect(s.approved).toEqual([{ params: Object.fromEntries(new URLSearchParams(SEARCH)), choice: { workspaceId: "w2", level: "read", expiresInDays: 30, refreshes: true } }]);
    // Answered, so the kept request is gone.
    expect(s.storage.map.has(KEPT)).toBe(false);
  });

  it("chooses the only usable workspace and the defaults, and saying no goes back with nothing made", async () => {
    const s = setup([ok()]);
    const form = await screen.findByRole("form", { name: "Connect Agent" });
    expect((within(form).getByRole("radio", { name: "Studio" }) as HTMLInputElement).checked).toBe(true);
    expect((within(form).getByRole("combobox", { name: "For" }) as HTMLSelectElement).value).toBe("90");
    expect(within(form).getAllByRole("radio", { name: /./ }).filter((r) => (r as HTMLInputElement).name === "consent-level")).toHaveLength(2);
    fireEvent.click(within(form).getByRole("button", { name: "Don't connect" }));
    await waitFor(() => expect(s.went).toEqual(["https://agent.example/cb?error=access_denied"]));
    expect(s.approved).toEqual([]);
    expect(s.denied).toHaveLength(1);
  });

  it("asks someone signed out to sign in, keeping the request for Google's way back, then checks again", async () => {
    const s = setup([ok({ account: null }), ok()]);
    expect(await screen.findByRole("heading", { name: "Sign in to connect Agent" })).toBeTruthy();
    expect(s.storage.map.get(KEPT)).toBe(new URLSearchParams(SEARCH).toString());
    expect(s.checked).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "ben@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    fireEvent.change(await screen.findByLabelText("Sign-in code"), { target: { value: "12345678" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("form", { name: "Connect Agent" });
    expect(s.checked).toHaveLength(2);
  });

  it("keeps the request in the tab's own storage when none is given", async () => {
    sessionStorage.clear();
    render(
      <ConsentPage
        api={{ oauthCheck: async () => ok(), oauthApprove: async () => ({ redirect: "" }), oauthDeny: async () => ({ redirect: "" }), requestCode: async () => undefined, signIn: async () => undefined, signInMethods: async () => ({ code: true, google: false }), googleUrl: async () => "" }}
        search={SEARCH}
      />,
    );
    await screen.findByRole("form", { name: "Connect Agent" });
    expect(sessionStorage.getItem(KEPT)).toBe(new URLSearchParams(SEARCH).toString());
    sessionStorage.clear();
  });

  it("after Google sign-in, picks the request up from where it was kept", async () => {
    const storage = memoryStorage({ [KEPT]: SEARCH.slice(1) });
    const s = setup([ok()], { search: "?resume", storage });
    await screen.findByRole("form", { name: "Connect Agent" });
    expect(s.checked).toEqual([Object.fromEntries(new URLSearchParams(SEARCH))]);
  });
});

describe("negative", () => {
  it("an untrusted request says why and links nowhere", async () => {
    setup([{ state: "untrusted", message: "This app isn't one we can send you back to." }]);
    expect((await screen.findByRole("alert")).textContent).toBe("This app isn't one we can send you back to.");
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("any other problem links back to the app, and never goes there by itself", async () => {
    const s = setup([{ state: "back", message: "The app asked for something this server doesn't do.", back: "https://agent.example/cb?error=invalid_request&iss=x" }]);
    const link = await screen.findByRole("link", { name: "Back to agent.example" });
    expect(link.getAttribute("href")).toBe("https://agent.example/cb?error=invalid_request&iss=x");
    expect(s.went).toEqual([]);
  });

  it("a parameter given twice is refused before asking the server", async () => {
    const s = setup([ok()], { search: `${SEARCH}&state=other` });
    expect((await screen.findByRole("alert")).textContent).toMatch(/names something more than once/);
    expect(s.checked).toEqual([]);
    expect(paramsOf("?a=1&a=2", null)).toBeNull();
  });

  it("says the person signed out on this device while the server hasn't been told, rather than the API's words (M7 PR 6d)", async () => {
    setup([new ApiError(401, "signed out on this device", SIGN_OUT_PENDING_CODE)]);
    expect((await screen.findByRole("alert")).textContent).toBe(SIGN_OUT_PENDING_CONSENT_TEXT);
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("says what went wrong when checking or connecting fails, and lets the person try again", async () => {
    setup([new ApiError(429, "too many requests just now: try again in a minute")]);
    expect((await screen.findByRole("alert")).textContent).toBe("too many requests just now: try again in a minute");
    cleanup();
    setup([new Error("network")]);
    expect((await screen.findByRole("alert")).textContent).toBe("Something went wrong. Reload the page to try again.");
    cleanup();
    let fail = true;
    const s = setup([ok()], { approve: async () => (fail ? Promise.reject(new ApiError(409, "you have 25 access keys and connected apps here; revoke one first")) : { redirect: "https://agent.example/cb?code=c" }) });
    const form = await screen.findByRole("form", { name: "Connect Agent" });
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("you have 25 access keys and connected apps here; revoke one first");
    expect(s.went).toEqual([]);
    fail = false;
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(s.went).toEqual(["https://agent.example/cb?code=c"]));
  });

  it("can't connect where MCP is off, the person is full, or they aren't a member anywhere", async () => {
    setup([ok({ account: { email: "b@x.test", workspaces: [{ id: "w1", name: "Studio", mcpEnabled: false, full: false }] } })]);
    const form = await screen.findByRole("form", { name: "Connect Agent" });
    expect(screen.getByText(/Your workspaces don't let members connect their own AI tools/)).toBeTruthy();
    expect((within(form).getByRole("radio", { name: "Studio (connecting tools is off)" }) as HTMLInputElement).disabled).toBe(true);
    expect((within(form).getByRole("button", { name: "Connect" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    setup([ok({ account: { email: "b@x.test", workspaces: [{ id: "w1", name: "Studio", mcpEnabled: true, full: true }] } })]);
    expect(await screen.findByText(/as many access keys and connected apps as a workspace allows/)).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Studio (too many already)" })).toBeTruthy();
    cleanup();
    setup([ok({ account: { email: "b@x.test", workspaces: [] } })]);
    expect(await screen.findByText(/aren't a member of a workspace that can connect apps/)).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("says an app that can't renew its access is connected for an hour, and offers no length (M7 PR 6f)", async () => {
    const s = setup([ok({ app: { name: "Agent", from: { kind: "metadata", host: "agent.example" }, verified: true, refreshes: false } })]);
    const form = await screen.findByRole("form", { name: "Connect Agent" });
    expect(within(form).queryByRole("combobox", { name: "For" })).toBeNull();
    expect(within(form).getByText(/For an hour: this app can't renew its access/)).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(s.approved).toHaveLength(1));
    // What the screen showed goes with the approval, so the server refuses if the app has changed since.
    expect((s.approved[0]!.choice as { refreshes: boolean }).refreshes).toBe(false);
  });

  it("an app sending to this computer, or that registered itself, is marked not verified with a warning", async () => {
    setup([ok({ app: { name: "CLI", from: { kind: "registered" }, verified: false, refreshes: true }, redirect: { host: "127.0.0.1:51234", loopback: true } })]);
    await screen.findByRole("form", { name: "Connect CLI" });
    // A registered app has no host to name: the heading is its own word only.
    expect(screen.getByRole("heading", { name: "Connect “CLI”?" })).toBeTruthy();
    expect(screen.getByText("not verified")).toBeTruthy();
    expect(screen.getByText(/registered here: not verified/)).toBeTruthy();
    expect(screen.getByText(/an app on this computer \(127\.0\.0\.1:51234\)/)).toBeTruthy();
    expect(screen.getByText(/Any program on this computer could have opened this page/)).toBeTruthy();
  });

  it("offers no level above what the app asked for, and all three when it asked for trash", async () => {
    setup([ok({ maxLevel: "read" })]);
    const form = await screen.findByRole("form", { name: "Connect Agent" });
    const levels = () => within(connectForm()).getAllByRole("radio").filter((r) => (r as HTMLInputElement).name === "consent-level");
    expect(levels()).toHaveLength(1);
    expect((levels()[0] as HTMLInputElement).checked).toBe(true);
    void form;
    cleanup();
    setup([ok({ maxLevel: "trash" })]);
    await screen.findByRole("form", { name: "Connect Agent" });
    expect(levels()).toHaveLength(3);
  });

  it("a failed Google sign-in comes back with the request kept and says what happened", async () => {
    const storage = memoryStorage({ [KEPT]: SEARCH.slice(1) });
    const s = setup([ok({ account: null })], { search: "?resume&error=access_denied", storage });
    expect(await screen.findByRole("heading", { name: "Sign in to connect Agent" })).toBeTruthy();
    expect(s.checked).toEqual([Object.fromEntries(new URLSearchParams(SEARCH))]);
    expect(screen.getByRole("alert").textContent).toBe("Google sign-in was cancelled.");
    // Nothing kept: a resume with nothing to resume is a request with nothing in it, which the server refuses.
    expect(paramsOf("?resume", memoryStorage())).toEqual({});
    expect(paramsOf("?resume", null)).toEqual({});
  });

  it("buttons wait while an answer is on its way, so it's sent once", async () => {
    let release!: (v: { redirect: string }) => void;
    const s = setup([ok()], { approve: () => new Promise((r) => (release = r)) });
    const form = await screen.findByRole("form", { name: "Connect Agent" });
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    await waitFor(() => expect((within(form).getByRole("button", { name: "Connect" }) as HTMLButtonElement).disabled).toBe(true));
    expect((within(form).getByRole("button", { name: "Don't connect" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    release({ redirect: "https://agent.example/cb?code=c" });
    await waitFor(() => expect(s.went).toHaveLength(1));
    expect(s.approved).toHaveLength(1);
  });
});

describe("the look (decision 0126)", () => {
  const brand = () => screen.getAllByText("Decklepad", { exact: true }).length;

  it("names the product while checking and when asking, with Connect as the one main button", async () => {
    setup([ok()]);
    expect(brand()).toBe(1);
    await screen.findByRole("form", { name: "Connect Agent" });
    expect(brand()).toBe(1);
    expect([...document.querySelectorAll("button.primary")].map((b) => b.textContent)).toEqual(["Connect"]);
  });

  it("names it when the request can't be trusted, is given twice, or needs signing in first", async () => {
    setup([{ state: "untrusted", message: "No." }]);
    await screen.findByText("No.");
    expect(brand()).toBe(1);
    cleanup();
    setup([ok()], { search: `${SEARCH}&state=other` });
    expect(brand()).toBe(1);
    cleanup();
    setup([ok({ account: null })]);
    await screen.findByLabelText("Email");
    expect(brand()).toBe(1);
  });
});
