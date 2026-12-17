// @vitest-environment happy-dom
import { fakeOpenRows } from "../rows/testing.ts";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import { ApiError, type Account, type GoogleNext, type SignInMethods } from "./api.ts";
import { InvitePage, type InvitePageProps } from "./InvitePage.tsx";
import { googleProblem, SignIn, type SignInProps } from "./SignIn.tsx";
import { fakeApi, fakeConnector } from "./testing.ts";

/**
 * Google sign-in in the app (M2 PR 7): the button appears only when the server offers Google, leaves for Google's
 * address, and a failed return explains itself. Joining by invite carries on after the round trip.
 */

afterEach(cleanup);

const JOINED = { workspace: { id: "w_9", name: "Lab" }, role: "member" as const };
const NAMED: Account = { user: { id: "u_1", email: "ada@example.test", name: "Ada" }, workspaces: [] };
const NEW: Account = { user: { id: "u_2", email: "grace@example.test", name: null }, workspaces: [] };

function signIn(methods: SignInMethods, props: Partial<SignInProps> = {}, googleUrl: (next: GoogleNext) => Promise<string> = async (next) => `https://accounts.google.com/?next=${next}`) {
  const went: string[] = [];
  const asked: string[] = [];
  const api: SignInProps["api"] = {
    requestCode: async () => {},
    signIn: async () => {},
    signInMethods: async () => methods,
    googleUrl: (next) => (asked.push(next), googleUrl(next)),
  };
  render(<SignIn api={api} title="Sign in" onSignedIn={() => {}} next="workspace" go={(url) => went.push(url)} {...props} />);
  return { went, asked };
}

/** An invite page back from Google: `account` is who is signed in now, or null if nobody. */
function resumed(account: Account | null, { returned = null as string | null, pending = async () => JOINED } = {}) {
  const calls: string[] = [];
  const joined: string[] = [];
  const api: InvitePageProps["api"] = {
    startInvite: async (secret) => (calls.push(`start ${secret}`), JOINED),
    pendingInvite: async () => (calls.push("pending"), pending()),
    account: async () => (account === null ? Promise.reject(new ApiError(401, "sign in first")) : account),
    requestCode: async () => {},
    signIn: async () => {},
    signOut: async () => "done" as const,
    redeemInvite: async (name) => (calls.push(`redeem ${name ?? "-"}`), JOINED),
    signInMethods: async () => ({ code: true, google: true }),
    googleUrl: async (next) => (calls.push(`google ${next}`), "https://accounts.google.com/"),
  };
  render(<InvitePage api={api} secret="" resume returned={returned} onJoined={(id) => joined.push(id)} go={(url) => calls.push(`go ${url}`)} />);
  return { calls, joined };
}

describe("positive", () => {
  it("offers Google when the server does, and leaves for Google's address to come back to the workspace", async () => {
    const { went, asked } = signIn({ code: true, google: true });
    fireEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(went).toEqual(["https://accounts.google.com/?next=workspace"]));
    expect(asked).toEqual(["workspace"]);
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("joins without a step when back from Google with an account that has a name", async () => {
    const { calls, joined } = resumed(NAMED);
    await waitFor(() => expect(joined).toEqual(["w_9"]));
    expect(calls).toEqual(["pending", "redeem -"]);
  });

  it("asks a new account for its name after Google, then joins", async () => {
    const { calls, joined } = resumed(NEW);
    fireEvent.change(await screen.findByLabelText("Your name"), { target: { value: "Grace" } });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    await waitFor(() => expect(joined).toEqual(["w_9"]));
    expect(calls).toEqual(["pending", "redeem Grace"]);
    // Just signed in: no offer to switch address.
    expect(screen.queryByRole("button", { name: "Use a different address" })).toBeNull();
  });
});

describe("negative", () => {
  it("doesn't offer Google when the server doesn't, or can't be asked", async () => {
    // A server that offers Google shows the button within this wait, so its absence below means something.
    signIn({ code: true, google: true });
    await screen.findByRole("button", { name: "Continue with Google" });
    cleanup();
    signIn({ code: true, google: false });
    await screen.findByLabelText("Email");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    cleanup();
    const api: SignInProps["api"] = { requestCode: async () => {}, signIn: async () => {}, signInMethods: () => Promise.reject(new ApiError(0, "offline")), googleUrl: async () => "" };
    render(<SignIn api={api} title="Sign in" onSignedIn={() => {}} next="workspace" />);
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("explains a Google sign-in that came back refused, and stays put when Google can't be reached", async () => {
    const { went } = signIn({ code: true, google: true }, { returned: "invite_required" }, () => Promise.reject(new ApiError(503, "Google sign-in isn't set up on this server")));
    expect(screen.getByRole("alert").textContent).toBe(googleProblem("invite_required"));
    fireEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Google sign-in isn't set up on this server"));
    expect(went).toEqual([]);
  });

  it("goes back to signing in on the invite page when Google came back refused, and to an expired invite's message when none is pending", async () => {
    const back = resumed(null, { returned: "access_denied" });
    expect((await screen.findByRole("alert")).textContent).toBe(googleProblem("access_denied"));
    fireEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(back.calls).toContain("google invite"));
    expect(back.calls).toContain("go https://accounts.google.com/");
    cleanup();
    resumed(NAMED, { pending: () => Promise.reject(new ApiError(403, "this invite has expired or was already used")) });
    expect((await screen.findByRole("alert")).textContent).toContain("expired");
  });
});

describe("edge cases", () => {
  it("has words for every refusal the server sends back, and general words for the rest", () => {
    const codes = ["invite_required", "account_not_linked", "access_denied", "state_mismatch", "state_not_found", "something_new", ""];
    const words = codes.map(googleProblem);
    expect(new Set(words.slice(0, 4)).size).toBe(4);
    expect(words[3]).toBe(words[4]);
    expect(words[5]).toBe(words[6]);
    expect(words[5]).toContain("emailed code");
  });

  it("offers only Google when the server can't mail codes", async () => {
    signIn({ code: false, google: true }, { returned: "state_mismatch" });
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(googleProblem("state_mismatch"));
  });

  it("routes /invite?resume and a refused return to /, and leaves the other routes as they were", async () => {
    const api = fakeApi([], null);
    const services = () => ({ api, connect: fakeConnector().connect, rows: fakeOpenRows() });
    render(<App path="/" search="?error=invite_required" services={services} />);
    expect((await screen.findByRole("alert")).textContent).toBe(googleProblem("invite_required"));
    cleanup();
    render(<App path="/invite" search="?resume" services={services} />);
    await screen.findByRole("heading", { name: "Join Studio" });
    cleanup();
    render(<App path="/invite" search="" services={services} />);
    await screen.findByRole("heading", { name: "Invite link incomplete" });
  });
});
