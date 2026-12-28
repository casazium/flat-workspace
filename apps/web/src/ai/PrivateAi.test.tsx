// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { AiStatus } from "../workspace/api.ts";
import { MemberAi, PrivateAi } from "./PrivateAi.tsx";

/** Each person's choice about AI and their Private pages, in Settings (decision 0177). */
afterEach(cleanup);
const OWN: AiStatus = { available: true, reason: null, where: "Answers by a model your admins chose, at llm.example.com", privateAsked: true, privateAllowed: false, mcpEnabled: false };
const box = () => screen.queryByRole<HTMLInputElement>("checkbox", { name: "Allow AI on my Private pages" });
/** The switch as Workspace has it: the status follows a yes from the server, which the test gives or refuses. */
function setup(status: AiStatus | null = OWN, Screen = PrivateAi) {
  const asked: Array<{ allowed: boolean; yes: () => Promise<void>; no: (e: Error & { status?: number }) => Promise<void> }> = [];
  let now = status;
  const view = () => (
    <Screen
      status={now}
      allow={(allowed) =>
        new Promise<void>((resolve, reject) => {
          asked.push({
            allowed,
            yes: () => act(async () => ((now = { ...now!, privateAllowed: allowed }), rerender(view()), resolve())),
            no: (e) => act(async () => reject(e)),
          });
        })
      }
    />
  );
  const { rerender, unmount } = render(view());
  return { asked, unmount };
}

describe("positive", () => {
  it("allows it and takes it back, showing the choice at once", async () => {
    const { asked } = setup();
    for (const allowed of [true, false]) {
      expect(box()!.checked).toBe(!allowed);
      fireEvent.click(box()!);
      expect(box()!.checked).toBe(allowed);
      expect(asked.at(-1)!.allowed).toBe(allowed);
      await asked.at(-1)!.yes();
      expect(box()!.checked).toBe(allowed);
    }
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("tells a member where requests go, with the choice under it", () => {
    setup(OWN, MemberAi);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("AI");
    expect(screen.getByText(/^Answers by a model your admins chose, at llm\.example\.com\. The workspace's owners/)).toBeTruthy();
    expect(box()).not.toBeNull();
  });

  it("says who could read it, what it does and what it doesn't undo, the first of it with the switch", () => {
    setup();
    const said = document.getElementById(box()!.getAttribute("aria-describedby")!)!.textContent!;
    expect(said).toMatch(/admins chose where AI requests go, so they could read what's sent\. Allowed, chat can read and make Private pages/);
    const section = screen.getByRole("region", { name: "Your Private pages" }).textContent;
    expect(section).toMatch(/tools you connected yourself aren't affected/);
    expect(section).toMatch(/still sends its earlier messages with your next question, so start a new chat/);
  });
});

describe("negative", () => {
  it("says what still holds when a change fails, and can be tried again", async () => {
    const { asked } = setup({ ...OWN, privateAllowed: true });
    fireEvent.click(box()!);
    await asked[0]!.no(Object.assign(new Error("offline"), { status: 0 }));
    expect(box()!.checked).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("The server didn't answer, so this may not have been saved. Look here again once you're online.");
    fireEvent.click(box()!);
    expect(screen.queryByRole("alert")).toBeNull();
    await asked[1]!.yes();
    fireEvent.click(box()!);
    await asked[2]!.no(new Error("the server is busy"));
    expect(box()!.checked).toBe(false);
    expect(screen.getByRole("alert").textContent).toBe("AI may not use your Private pages yet: the server is busy");
    fireEvent.click(box()!);
    await asked[3]!.yes();
    fireEvent.click(box()!);
    await asked[4]!.no(new Error("the server is busy"));
    expect(box()!.checked).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("AI may still use your Private pages: the server is busy");
  });

  it("isn't there with managed AI, where nobody is asked, nor before the server has answered", () => {
    setup({ ...OWN, privateAsked: false }, MemberAi);
    expect(box()).toBeNull();
    expect(screen.getByText(/nothing to choose/)).toBeTruthy();
    cleanup();
    setup(null, MemberAi);
    expect(box()).toBeNull();
    expect(screen.getByText(/once this device reaches the server/)).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("can be taken back while AI is off", () => {
    setup({ ...OWN, available: false, reason: "off", where: null, privateAllowed: true }, MemberAi);
    expect(screen.getByText(/isn't available in this workspace right now/)).toBeTruthy();
    expect(box()!.checked).toBe(true);
    cleanup();
    setup({ ...OWN, available: false, reason: "off", where: null, privateAsked: false }, MemberAi);
    expect(screen.queryByText(/nothing to choose/)).toBeNull();
  });

  it("asks once while the first answer is awaited, and keeps the keyboard on it", async () => {
    const { asked } = setup();
    box()!.focus();
    fireEvent.click(box()!);
    fireEvent.click(box()!);
    expect(asked).toHaveLength(1);
    expect([box()!.checked, box()!.disabled, box()!.getAttribute("aria-busy")]).toEqual([true, false, "true"]);
    expect(document.activeElement).toBe(box());
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    await asked[0]!.yes();
    expect(box()!.getAttribute("aria-busy")).toBe("false");
    expect(screen.getByRole("status").textContent).toBe("");
  });
});
