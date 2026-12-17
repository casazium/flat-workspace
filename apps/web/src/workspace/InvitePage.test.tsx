// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, type Account } from "./api.ts";
import { InvitePage, inviteProblem, openWindow, WINDOW_CLOSED, type InvitePageProps } from "./InvitePage.tsx";
import { ACCOUNT } from "./testing.ts";

afterEach(cleanup);

const JOINED = { workspace: { id: "w_9", name: "Lab" }, role: "member" as const };
const NEW: Account = { user: { id: "u_2", email: "grace@example.test", name: null }, workspaces: [] };

/** A fake server for the invite flow: `signedIn` is the account after a code is used, `before` the one already in. */
function server({ before = null as Account | null, signedIn = NEW, start = async () => JOINED, pending = undefined as (() => Promise<typeof JOINED>) | undefined, redeem = async (_name?: string) => JOINED } = {}) {
  const calls: string[] = [];
  let current = before;
  const api: InvitePageProps["api"] = {
    startInvite: async (secret) => (calls.push(`start ${secret}`), start()),
    pendingInvite: async () => (calls.push("pending"), (pending ?? start)()),
    signInMethods: async () => ({ code: true, google: false }),
    googleUrl: async () => "https://accounts.google.com/",
    account: async () => (current === null ? Promise.reject(new ApiError(401, "sign in first")) : current),
    requestCode: async (email) => void calls.push(`code ${email}`),
    signIn: async (email, code) => {
      calls.push(`sign in ${email} ${code}`);
      current = signedIn;
    },
    signOut: async () => {
      calls.push("sign out");
      current = null;
      return "done" as const;
    },
    redeemInvite: async (name) => (calls.push(`redeem ${name ?? "-"}`), redeem(name)),
  };
  return { api, calls };
}
function show(api: InvitePageProps["api"], secret = "SECRET") {
  const joined: string[] = [];
  render(<InvitePage api={api} secret={secret} onJoined={(id) => joined.push(id)} />);
  return joined;
}
async function signInWithCode(email = "grace@example.test") {
  fireEvent.change(await screen.findByLabelText("Email"), { target: { value: email } });
  fireEvent.click(screen.getByRole("button", { name: "Send code" }));
  fireEvent.change(await screen.findByLabelText("Sign-in code"), { target: { value: "12345678" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}
const join = (name?: string) => {
  if (name !== undefined) fireEvent.change(screen.getByLabelText("Your name"), { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: "Join" }));
};

describe("positive", () => {
  it("starts the invite, signs a new address in with a code, takes a name and joins", async () => {
    const { api, calls } = server();
    const joined = show(api);
    expect((await screen.findByRole("heading")).textContent).toBe("Join Lab");
    await signInWithCode();
    await screen.findByLabelText("Your name");
    expect(screen.getByText("grace@example.test")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use a different address" })).toBeNull();
    join("  Grace  ");
    await waitFor(() => expect(joined).toEqual(["w_9"]));
    expect(calls).toEqual(["start SECRET", "pending", "code grace@example.test", "sign in grace@example.test 12345678", "redeem Grace"]);
  });

  it("joins at once after a code when the account already has a name", async () => {
    const { api, calls } = server({ signedIn: ACCOUNT });
    const joined = show(api);
    await signInWithCode("ada@example.test");
    await waitFor(() => expect(joined).toEqual(["w_9"]));
    expect(calls.at(-1)).toBe("redeem -");
  });

  it("asks someone already signed in to confirm, without a code or a name", async () => {
    const { api, calls } = server({ before: ACCOUNT });
    const joined = show(api);
    expect((await screen.findByText("ada@example.test")).tagName).toBe("STRONG");
    expect(screen.queryByLabelText("Your name")).toBeNull();
    join();
    await waitFor(() => expect(joined).toEqual(["w_9"]));
    expect(calls).toEqual(["start SECRET", "redeem -"]);
  });
});

describe("negative", () => {
  it("explains an invite that can't be used", async () => {
    show(server({ start: () => Promise.reject(new ApiError(403, "this invite link isn't valid")) }).api);
    expect((await screen.findByRole("alert")).textContent).toMatch(/expired or was already used/);
    expect(screen.queryByLabelText("Email")).toBeNull();
  });

  it("asks for a name before joining, and shows a refused join without leaving the form", async () => {
    const { api, calls } = server({ before: NEW, redeem: () => Promise.reject(new ApiError(409, "an account can be in at most 500 workspaces")) });
    const joined = show(api);
    await screen.findByLabelText("Your name");
    join("   ");
    expect((await screen.findByRole("alert")).textContent).toBe("Enter the name others will see.");
    join("Grace");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("an account can be in at most 500 workspaces"));
    expect((screen.getByRole("button", { name: "Join" }) as HTMLButtonElement).disabled).toBe(false);
    expect(joined).toEqual([]);
    expect(calls).toEqual(["start SECRET", "redeem Grace"]);
  });

  it("refuses a wrong code and stays on the code step", async () => {
    const { api } = server();
    api.signIn = async () => Promise.reject(new ApiError(400, "Invalid OTP", "INVALID_OTP"));
    show(api);
    await signInWithCode();
    expect((await screen.findByRole("alert")).textContent).toBe("That code isn't right. Check the email and try again.");
    expect(screen.getByLabelText("Sign-in code")).toBeTruthy();
  });

  it("reports a redemption that expired while signing in, and a server that can't be reached", async () => {
    const { api } = server({ signedIn: ACCOUNT, redeem: () => Promise.reject(new ApiError(403, "this invite has expired")) });
    show(api);
    await signInWithCode("ada@example.test");
    expect((await screen.findByRole("alert")).textContent).toMatch(/expired or was already used/);
    cleanup();
    show(server({ start: () => Promise.reject(new ApiError(0, "can't reach the server")) }).api);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Can't reach the server/);
  });

  it("says to open the link again, and asks for no code, when the window has closed", async () => {
    const { api, calls } = server({ pending: () => Promise.reject(new ApiError(403, "this invite has expired or was already used")) });
    show(api);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "grace@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    expect((await screen.findByRole("alert")).textContent).toBe(WINDOW_CLOSED);
    expect(calls).toEqual(["start SECRET", "pending"]);
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("refuses a new code once the window closes after the first was sent", async () => {
    let open = true;
    const { api, calls } = server({ pending: () => (open ? Promise.resolve(JOINED) : Promise.reject(new ApiError(403, "expired"))) });
    show(api);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "grace@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByLabelText("Sign-in code");
    open = false;
    fireEvent.click(screen.getByRole("button", { name: "Send a new code" }));
    expect((await screen.findByRole("alert")).textContent).toBe(WINDOW_CLOSED);
    expect(calls.filter((c) => c.startsWith("code"))).toEqual(["code grace@example.test"]);
  });
});

describe("edge cases", () => {
  it("leaves other failures of the window check to the code request", async () => {
    for (const status of [0, 401, 500]) {
      const calls: string[] = [];
      await openWindow({ pendingInvite: () => (calls.push("pending"), Promise.reject(new ApiError(status, "no"))) });
      expect(calls).toEqual(["pending"]);
    }
    await expect(openWindow({ pendingInvite: async () => JOINED })).resolves.toBeUndefined();
    await expect(openWindow({ pendingInvite: () => Promise.reject(new ApiError(403, "expired")) })).rejects.toThrow(WINDOW_CLOSED);
  });

  it("tells someone joining to look in spam, not to open the link they already opened", async () => {
    show(server().api);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "grace@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByLabelText("Sign-in code");
    expect(screen.getByText(/Look in your spam folder, then send a new code/)).toBeTruthy();
    expect(screen.queryByText(/open the invite link/)).toBeNull();
  });

  it("explains a link without its secret, and starts nothing", () => {
    const { api, calls } = server();
    show(api, "");
    expect(screen.getByRole("heading").textContent).toBe("Invite link incomplete");
    expect(calls).toEqual([]);
  });

  it("lets someone signed in as another address switch before joining", async () => {
    const { api, calls } = server({ before: ACCOUNT });
    show(api);
    fireEvent.click(await screen.findByRole("button", { name: "Use a different address" }));
    await signInWithCode();
    await screen.findByLabelText("Your name");
    expect(calls.slice(0, 4)).toEqual(["start SECRET", "sign out", "pending", "code grace@example.test"]);
  });

  it("shows a failed sign-out and stays put; ignores a start that finishes after leaving the page", async () => {
    const { api } = server({ before: ACCOUNT });
    api.signOut = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    show(api);
    fireEvent.click(await screen.findByRole("button", { name: "Use a different address" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Can't reach the server/);
    expect(screen.getByRole("button", { name: "Join" })).toBeTruthy();
    cleanup();
    let finish = () => {};
    const slow = server();
    slow.api.startInvite = () => new Promise((r) => (finish = () => r(JOINED)));
    const view = render(<InvitePage api={slow.api} secret="S" onJoined={() => {}} />);
    view.unmount();
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("words other failures with the server's message", () => {
    expect(inviteProblem(new ApiError(409, "full"))).toBe("full");
    expect(inviteProblem(new Error("boom"))).toBe("boom");
  });

  it("shows an account lookup that fails for a reason other than signing in", async () => {
    const { api } = server();
    api.account = async () => Promise.reject(new ApiError(500, "internal error"));
    show(api);
    expect((await screen.findByRole("alert")).textContent).toBe("internal error");
  });
});
