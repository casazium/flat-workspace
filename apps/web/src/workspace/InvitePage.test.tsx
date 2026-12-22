// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, type Account } from "./api.ts";
import { InvitePage, inviteProblem, openWindow, WINDOW_CLOSED, type InvitePageProps } from "./InvitePage.tsx";
import { ACCOUNT } from "./testing.ts";
import { TERMS_VERSION } from "@workspace/schema/terms";

afterEach(cleanup);

const JOINED = { workspace: { id: "w_9", name: "Lab" }, role: "member" as const };
const NEW: Account = { user: { id: "u_2", email: "grace@example.test", name: null }, workspaces: [] };
/** A new account on a server that asks for the beta terms (decision 0107). */
const UNAGREED: Account = { ...NEW, termsAccepted: false };
const AGREE = /I agree to the/;

/** A fake server for the invite flow: `signedIn` is the account after a code is used, `before` the one already in. */
function server({ before = null as Account | null, signedIn = NEW, start = async () => JOINED, pending = undefined as (() => Promise<typeof JOINED>) | undefined, redeem = async (_name?: string, _terms?: string) => JOINED } = {}) {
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
    redeemInvite: async (name, terms) => (calls.push(`redeem ${name ?? "-"}${terms === undefined ? "" : ` terms ${terms}`}`), redeem(name, terms)),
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
  it("asks a new account to agree to the beta terms, linked, and sends their version with the join", async () => {
    const { api, calls } = server({ signedIn: UNAGREED });
    const joined = show(api);
    await signInWithCode();
    const box = (await screen.findByLabelText(AGREE)) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByRole("link", { name: "beta terms" }).getAttribute("href")).toBe("/terms");
    expect(screen.getByRole("link", { name: "privacy notice" }).getAttribute("target")).toBe("_blank");
    fireEvent.click(box);
    join("Grace");
    await waitFor(() => expect(joined).toEqual(["w_9"]));
    expect(calls.at(-1)).toBe(`redeem Grace terms ${TERMS_VERSION}`);
  });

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
  it("won't join until the terms are agreed to, and says why", async () => {
    const { api, calls } = server({ before: { ...ACCOUNT, termsAccepted: false } });
    const joined = show(api);
    await screen.findByLabelText(AGREE);
    join();
    expect((await screen.findByRole("alert")).textContent).toBe("To join, agree to the beta terms and privacy notice.");
    expect(calls.filter((c) => c.startsWith("redeem"))).toEqual([]);
    expect(joined).toEqual([]);
  });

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
  it("shows the box when the server asks for the terms after the account was read, then joins with them", async () => {
    let asked = 0;
    const { api, calls } = server({
      before: { ...ACCOUNT, termsAccepted: true },
      redeem: async (_name, terms) => {
        if (terms === undefined && asked++ === 0) throw new ApiError(428, "accept the beta terms and privacy notice to continue");
        return JOINED;
      },
    });
    const joined = show(api);
    await screen.findByText("ada@example.test");
    expect(screen.queryByLabelText(AGREE)).toBeNull();
    join();
    expect((await screen.findByRole("alert")).textContent).toBe("To join, agree to the beta terms and privacy notice.");
    fireEvent.click(screen.getByLabelText(AGREE));
    join();
    await waitFor(() => expect(joined).toEqual(["w_9"]));
    expect(calls.at(-1)).toBe(`redeem - terms ${TERMS_VERSION}`);
  });

  it("asks for the terms instead of refusing the invite when the join right after a code wants them", async () => {
    const { api, calls } = server({
      signedIn: ACCOUNT,
      redeem: async (_name, terms) => {
        if (terms === undefined) throw new ApiError(428, "accept the beta terms and privacy notice to continue");
        return JOINED;
      },
    });
    const joined = show(api);
    await signInWithCode("ada@example.test");
    fireEvent.click(await screen.findByLabelText(AGREE));
    expect(screen.queryByRole("button", { name: "Use a different address" })).toBeNull();
    join();
    await waitFor(() => expect(joined).toEqual(["w_9"]));
    expect(calls.filter((c) => c.startsWith("redeem"))).toEqual(["redeem -", `redeem - terms ${TERMS_VERSION}`]);
  });

  it("doesn't join at once after a code while the terms are unaccepted, even with a name; nor ask again once accepted", async () => {
    const { api, calls } = server({ signedIn: { ...ACCOUNT, termsAccepted: false } });
    show(api);
    await signInWithCode("ada@example.test");
    await screen.findByLabelText(AGREE);
    expect(calls.filter((c) => c.startsWith("redeem"))).toEqual([]);
    cleanup();
    const agreed = server({ before: { ...ACCOUNT, termsAccepted: true } });
    show(agreed.api);
    await screen.findByText("ada@example.test");
    expect(screen.queryByLabelText(AGREE)).toBeNull();
  });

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

describe("the look (decision 0126)", () => {
  const brand = () => screen.getAllByText("Decklepad").length;

  it("names the product once from opening the link to joining, with Join as the main button", async () => {
    show(server().api);
    expect(brand()).toBe(1);
    await screen.findByLabelText("Email");
    expect(brand()).toBe(1);
    await signInWithCode();
    await screen.findByLabelText("Your name");
    expect(brand()).toBe(1);
    expect([...document.querySelectorAll("button.primary")].map((b) => b.textContent)).toEqual(["Join"]);
  });

  it("names it on an invite that can't be used, and a link without its secret", async () => {
    show(server({ start: () => Promise.reject(new ApiError(403, "this invite link isn't valid")) }).api);
    await screen.findByRole("alert");
    expect(brand()).toBe(1);
    cleanup();
    show(server().api, "");
    expect(brand()).toBe(1);
  });
});
