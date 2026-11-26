// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "./api.ts";
import { InvitePage } from "./InvitePage.tsx";
import { ME } from "./testing.ts";

afterEach(cleanup);
const join = (name: string) => {
  fireEvent.change(screen.getByLabelText("Your name"), { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: "Join" }));
};

describe("positive", () => {
  it("posts the secret with the trimmed name, then signs in", async () => {
    const sent: string[][] = [];
    let signedIn = 0;
    render(<InvitePage api={{ acceptInvite: async (s, n) => (sent.push([s, n]), ME) }} secret="SECRET" onSignedIn={() => signedIn++} />);
    join("  Ada  ");
    await waitFor(() => expect(signedIn).toBe(1));
    expect(sent).toEqual([["SECRET", "Ada"]]);
  });
});

describe("negative", () => {
  it("explains an expired or used invite", async () => {
    render(<InvitePage api={{ acceptInvite: async () => Promise.reject(new ApiError(403, "this invite link isn't valid")) }} secret="S" onSignedIn={() => {}} />);
    join("Ada");
    expect((await screen.findByRole("alert")).textContent).toMatch(/expired or was already used/);
    expect((screen.getByRole("button", { name: "Join" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows other errors as they are, and asks for a name before posting", async () => {
    let calls = 0;
    render(<InvitePage api={{ acceptInvite: async () => (calls++, Promise.reject(new ApiError(0, "can't reach the server"))) }} secret="S" onSignedIn={() => {}} />);
    join("   ");
    expect(screen.getByRole("alert").textContent).toBe("Enter the name others will see.");
    expect(calls).toBe(0);
    join("Ada");
    expect((await screen.findByText("can't reach the server")).getAttribute("role")).toBe("alert");
  });
});

describe("edge cases", () => {
  it("says the link is incomplete when it has no secret", () => {
    render(<InvitePage api={{ acceptInvite: async () => ME }} secret="" onSignedIn={() => {}} />);
    expect(screen.getByRole("heading").textContent).toBe("Invite link incomplete");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("disables the button while joining", async () => {
    let release = () => {};
    render(<InvitePage api={{ acceptInvite: () => new Promise((r) => (release = () => r(ME))) }} secret="S" onSignedIn={() => {}} />);
    join("Ada");
    const button = await screen.findByRole("button", { name: "Joining…" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    release();
  });
});
