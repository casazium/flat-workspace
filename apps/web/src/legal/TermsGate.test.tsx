// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { afterEach, describe, expect, it } from "vitest";
import { TermsGate } from "./TermsGate.tsx";

/** Asking someone already in a workspace to accept the beta terms in force (decision 0107). */

afterEach(cleanup);

function gate(accept: (version: string) => Promise<unknown> = async () => ({})) {
  const events: string[] = [];
  render(
    <TermsGate
      email="ada@example.test"
      accept={(v) => (events.push(`accept ${v}`), accept(v))}
      accepted={() => events.push("accepted")}
      signOut={() => events.push("sign out")}
    />,
  );
  return events;
}
const agree = () => fireEvent.click(screen.getByLabelText(/I agree to the/));
const go = () => fireEvent.click(screen.getByRole("button", { name: "Continue" }));

describe("positive", () => {
  it("accepts the version in force once agreed to, then lets the workspace load", async () => {
    const events = gate();
    expect(screen.getByText("ada@example.test").tagName).toBe("STRONG");
    agree();
    go();
    await waitFor(() => expect(events).toEqual([`accept ${TERMS_VERSION}`, "accepted"]));
  });

  it("offers signing out instead", () => {
    const events = gate();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(events).toEqual(["sign out"]);
  });
});

describe("negative", () => {
  it("sends nothing until the box is ticked", () => {
    const events = gate();
    go();
    expect(screen.getByRole("alert").textContent).toBe("To continue, agree to the beta terms and privacy notice.");
    expect(events).toEqual([]);
  });

  it("shows the server's refusal, and lets the person try again", async () => {
    let fail = true;
    const events = gate(async () => {
      if (fail) throw new Error("the beta terms have changed since this page opened; reload to read the new version");
      return {};
    });
    agree();
    go();
    expect((await screen.findByRole("alert")).textContent).toMatch(/have changed/);
    expect(events).toEqual([`accept ${TERMS_VERSION}`]);
    fail = false;
    go();
    await waitFor(() => expect(events.at(-1)).toBe("accepted"));
  });
});

describe("edge cases", () => {
  it("can't be sent twice while the first is on its way, and unticking stops it again", async () => {
    let finish = () => {};
    const events = gate(() => new Promise<void>((r) => (finish = r)));
    agree();
    go();
    expect((screen.getByRole("button", { name: "Saving…" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement).disabled).toBe(true);
    finish();
    await waitFor(() => expect(events).toEqual([`accept ${TERMS_VERSION}`, "accepted"]));
    cleanup();
    const again = gate();
    agree();
    agree();
    go();
    expect(again).toEqual([]);
  });
});

describe("the look (decision 0126)", () => {
  it("names the product, and Continue is the one main button", () => {
    gate();
    expect(screen.getAllByText("Decklepad", { exact: true })).toHaveLength(1);
    expect([...document.querySelectorAll("button.primary")].map((b) => b.textContent)).toEqual(["Continue"]);
  });
});
