// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type AccountDeletion } from "./api.ts";
import { BACKUP_TEXT, DeleteAccount, DeleteWorkspace, listText, type DeleteAccountProps } from "./Deletion.tsx";

/** Deleting a workspace and an account (M7 PR 4; decision 0092): what each says first, and how it goes. */
afterEach(cleanup);

const typeName = (value: string) => fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value } });
const deleteButton = () => screen.getByRole("button", { name: "Delete the workspace" }) as HTMLButtonElement;

function account(over: Partial<DeleteAccountProps> & { view?: AccountDeletion } = {}) {
  const calls: string[] = [];
  const props: DeleteAccountProps = {
    plan: async () => over.view ?? { blockers: [], deletes: [], signInNeeded: false },
    remove: async () => void calls.push("remove"),
    email: async () => "ada@example.test",
    requestCode: async (email) => void calls.push(`code ${email}`),
    signIn: async (email, code) => void calls.push(`sign in ${email} ${code}`),
    done: async () => void calls.push("done"),
    ...over,
  };
  render(<DeleteAccount {...props} />);
  return calls;
}
const open = () => fireEvent.click(screen.getByRole("button", { name: "Delete your account…" }));

describe("positive", () => {
  it("deletes the workspace once its name is typed, saying what happens and what backups keep", async () => {
    const remove = vi.fn(async () => {});
    render(<DeleteWorkspace workspaceName="Studio" remove={remove} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Studio…" }));
    expect(screen.getByText(/cancelled now, with no refund/)).toBeTruthy();
    expect(screen.getByText(BACKUP_TEXT)).toBeTruthy();
    expect(deleteButton().disabled).toBe(true);
    typeName("Studio");
    fireEvent.click(deleteButton());
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Studio is deleted. Its pages are leaving everyone's devices now.");
    expect(remove).toHaveBeenCalledWith("Studio");
  });

  it("deletes an account at once when the sign-in is fresh, then clears the device", async () => {
    const calls = account({ view: { blockers: [], deletes: [{ id: "w_1", name: "Solo" }], signInNeeded: false } });
    open();
    expect(await screen.findByText(/You're the only one left in Solo, so it is deleted too: a paid plan is cancelled now, with no refund/)).toBeTruthy();
    expect(screen.getByText(/this can't be undone/)).toBeTruthy();
    expect(screen.getByText(/pass to an owner or an admin, or stop working where there's neither/)).toBeTruthy();
    expect(screen.getByText(BACKUP_TEXT)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete your account" }));
    await waitFor(() => expect(calls).toEqual(["remove", "done"]));
  });

  it("asks for a code when the server wants a fresh sign-in, signs in with it and deletes", async () => {
    let fresh = false;
    const calls = account({
      view: { blockers: [], deletes: [], signInNeeded: true },
      remove: async () => {
        calls.push("remove");
        if (!fresh) throw new ApiError(403, "sign in again", "sign_in_again");
      },
      signIn: async (email, code) => {
        calls.push(`sign in ${email} ${code}`);
        fresh = true;
      },
    });
    open();
    expect(await screen.findByText(/We'll send a code to your email/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete your account" }));
    expect(await screen.findByText("We sent a code to ada@example.test. Enter it to delete your account.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: " 12345678 " } });
    fireEvent.click(screen.getByRole("button", { name: "Delete your account" }));
    await waitFor(() => expect(calls).toEqual(["remove", "code ada@example.test", "sign in ada@example.test 12345678", "remove", "done"]));
  });
});

describe("negative", () => {
  it("won't delete the workspace for a name typed wrong, and says what failed", async () => {
    const remove = vi.fn(async () => Promise.reject(new ApiError(403, "only owners delete a workspace")));
    render(<DeleteWorkspace workspaceName="Studio" remove={remove} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Studio…" }));
    typeName("studio");
    expect(deleteButton().disabled).toBe(true);
    fireEvent.submit(deleteButton().closest("form")!);
    expect(remove).not.toHaveBeenCalled();
    typeName("Studio");
    fireEvent.click(deleteButton());
    expect((await screen.findByRole("alert")).textContent).toBe("That didn't work: only owners delete a workspace");
    expect(deleteButton().disabled).toBe(false);
  });

  it("says a deletion needs a connection when offline", async () => {
    render(<DeleteWorkspace workspaceName="Studio" remove={async () => Promise.reject(new ApiError(0, "can't reach the server"))} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Studio…" }));
    typeName("Studio");
    fireEvent.click(deleteButton());
    expect((await screen.findByRole("alert")).textContent).toBe("That needs a connection. Try again once you're online.");
  });

  it("names the workspaces that block the account's deletion, and offers no delete", async () => {
    account({ view: { blockers: [{ id: "w_1", name: "Acme" }, { id: "w_2", name: "Beta" }], deletes: [], signInNeeded: false } });
    open();
    expect(await screen.findByText(/You're the only owner of Acme and Beta, and others are in them/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete your account" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "Delete your account…" })).toBeTruthy();
  });

  it("shows a refusal and lets the person try again, and a failed code request too", async () => {
    const calls = account({ remove: async () => Promise.reject(new ApiError(409, "make someone else an owner")) });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That didn't work: make someone else an owner");
    expect((screen.getByRole("button", { name: "Delete your account" }) as HTMLButtonElement).disabled).toBe(false);
    expect(calls).toEqual([]);
    cleanup();
    account({ remove: async () => Promise.reject(new ApiError(403, "again", "sign_in_again")), requestCode: async () => Promise.reject(new ApiError(429, "too many codes")) });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That didn't work: too many codes");
    expect(screen.getByRole("button", { name: "Delete your account" })).toBeTruthy();
  });

  it("says when what deleting would do can't be read, and offers to try again or cancel", async () => {
    let online = false;
    account({ plan: async () => (online ? { blockers: [], deletes: [], signInNeeded: false } : Promise.reject(new ApiError(0, "offline"))) });
    open();
    expect((await screen.findByRole("alert")).textContent).toBe("That needs a connection. Try again once you're online.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();
    open();
    await screen.findByRole("alert");
    online = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Delete your account" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the code step after a wrong code, and sends a new code on request", async () => {
    const calls = account({
      remove: async () => {
        calls.push("remove");
        throw new ApiError(403, "sign in again", "sign_in_again");
      },
      signIn: async () => Promise.reject(new ApiError(400, "that code isn't right")),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    const code = await screen.findByLabelText("Code");
    expect(document.activeElement).toBe(code);
    fireEvent.change(code, { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete your account" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That didn't work: that code isn't right");
    expect(screen.getByLabelText("Code")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send a new code" }));
    await waitFor(() => expect(calls).toEqual(["remove", "code ada@example.test", "code ada@example.test"]));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("edge cases", () => {
  it("takes the workspace's name with spaces around it, and a name in Unicode, and cancels back to the start", async () => {
    const remove = vi.fn(async () => {});
    render(<DeleteWorkspace workspaceName="Équipe “Nord” 🚀" remove={remove} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Équipe “Nord” 🚀…" }));
    typeName("  Équipe “Nord” 🚀 ");
    expect(deleteButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Équipe “Nord” 🚀…" }));
    expect((screen.getByLabelText(/to confirm/) as HTMLInputElement).value).toBe("");
    typeName("  Équipe “Nord” 🚀 ");
    fireEvent.click(deleteButton());
    await screen.findByRole("status");
    expect(remove).toHaveBeenCalledWith("  Équipe “Nord” 🚀 ");
  });

  it("won't send an empty code, cancels from the code step, and names two workspaces deleted with the account", async () => {
    const calls = account({ view: { blockers: [], deletes: [{ id: "a", name: "A" }, { id: "b", name: "B" }], signInNeeded: true }, remove: async () => Promise.reject(new ApiError(403, "x", "sign_in_again")) });
    open();
    expect(await screen.findByText(/You're the only one left in A and B, so they are deleted too/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete your account" }));
    const code = await screen.findByLabelText("Code");
    fireEvent.change(code, { target: { value: "   " } });
    fireEvent.submit(code.closest("form")!);
    expect(calls).toEqual(["code ada@example.test"]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Delete your account…" })).toBeTruthy();
  });

  it("warns of changes still waiting to upload, and says nothing when there are none or they can't be counted", async () => {
    account({ unsent: async () => 3 });
    open();
    expect(await screen.findByText("3 changes on this device haven't uploaded yet, and they go with your account.")).toBeTruthy();
    cleanup();
    account({ unsent: async () => 1 });
    open();
    expect(await screen.findByText("1 change on this device hasn't uploaded yet, and it goes with your account.")).toBeTruthy();
    cleanup();
    account({ unsent: async () => Promise.reject(new Error("no database")) });
    open();
    await screen.findByRole("button", { name: "Delete your account" });
    expect(screen.queryByText(/uploaded yet/)).toBeNull();
  });

  it("deletes once for a double click, cancels while loading, and asks for a code again if the server still wants one", async () => {
    let release = () => {};
    const calls = account({
      remove: () => {
        calls.push("remove");
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    open();
    const button = await screen.findByRole("button", { name: "Delete your account" });
    fireEvent.click(button);
    fireEvent.click(button);
    release();
    await waitFor(() => expect(calls).toEqual(["remove", "done"]));
    cleanup();

    account({ plan: () => new Promise(() => {}) });
    open();
    expect(screen.getByText("Loading…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Delete your account…" })).toBeTruthy();
    cleanup();

    const again = account({
      remove: async () => {
        again.push("remove");
        throw new ApiError(403, "sign in again", "sign_in_again");
      },
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    fireEvent.change(await screen.findByLabelText("Code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete your account" }));
    await waitFor(() => expect(again).toEqual(["remove", "code ada@example.test", "sign in ada@example.test 123456", "remove", "code ada@example.test"]));
    expect(screen.getByLabelText("Code")).toBeTruthy();
  });

  it("lists names in a sentence", () => {
    expect(listText([])).toBe("");
    expect(listText(["A"])).toBe("A");
    expect(listText(["A", "B"])).toBe("A and B");
    expect(listText(["A", "B", "C"])).toBe("A, B and C");
  });
});

describe("the look (decision 0126)", () => {
  it("only the last step is a filled red button; the one that opens the way isn't", async () => {
    const filled = () => [...document.querySelectorAll("button.danger")].map((b) => b.textContent);
    render(<DeleteWorkspace workspaceName="Studio" remove={async () => {}} />);
    expect(screen.getByRole("button", { name: "Delete Studio…" }).className).toBe("risky");
    expect(filled()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Delete Studio…" }));
    expect(filled()).toEqual(["Delete the workspace"]);
    cleanup();
    account();
    expect(screen.getByRole("button", { name: "Delete your account…" }).className).toBe("risky");
    open();
    await screen.findByRole("button", { name: "Delete your account" });
    expect(filled()).toEqual(["Delete your account"]);
  });
});
