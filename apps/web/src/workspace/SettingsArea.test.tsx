// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Role } from "./api.ts";
import { AI_PATH, DEVICE_PATH, isSettings, MEMBERS_PATH, SETTINGS, SETTINGS_PATH, settingsFor, TOKENS_PATH } from "./settings.ts";
import { General, SettingsArea } from "./SettingsArea.tsx";

/** Settings: its screens, who sees them, and the list beside them (decision 0128). */
afterEach(cleanup);

const names = (role: Role, device = true) => settingsFor(role, device).map((s) => s.name);
const list = () => screen.queryByRole("navigation", { name: "Settings" });
const back = () => screen.queryByRole("link", { name: "Settings" });
function setup(path: string, narrow = false, role: Role = "owner") {
  const visited: string[] = [];
  const view = (at: string) => (
    <SettingsArea screens={settingsFor(role, true)} path={at} narrow={narrow} navigate={(p) => visited.push(p)}>
      <p>The screen at {at}</p>
    </SettingsArea>
  );
  const { rerender } = render(view(path));
  return { visited, go: (at: string) => rerender(view(at)) };
}

describe("positive", () => {
  it("has each screen for those who can use it, in one order", () => {
    const all = ["General", "Members", "Billing", "AI", "Shared links", "Import", "Export", "This device", "Connected AI tools"];
    expect(names("owner")).toEqual(all);
    expect(names("admin")).toEqual(all);
    expect(names("member")).toEqual(["General", "AI", "Import", "Export", "This device", "Connected AI tools"]);
    expect(names("guest")).toEqual(["General", "This device"]);
  });

  it("keeps the addresses that emails, Stripe, Slack and the consent page link to", () => {
    expect(SETTINGS.map((s) => s.path)).toEqual(["/settings", "/members", "/plan", "/ai", "/links", "/import", "/export", "/device", "/tokens"]);
    expect(SETTINGS.every((s) => isSettings(s.path))).toBe(true);
  });

  it("lists the screens beside the one open, marked, with the advanced ones apart", () => {
    const { visited } = setup(MEMBERS_PATH);
    const links = within(list()!).getAllByRole("link");
    expect(links.map((a) => a.textContent).at(-1)).toBe("Connected AI tools");
    expect(links.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent)).toEqual(["Members"]);
    expect(within(list()!).getByRole("heading", { name: "Advanced" })).toBeTruthy();
    expect(screen.getByText("The screen at /members")).toBeTruthy();
    expect(back()).toBeNull();
    fireEvent.click(within(list()!).getByRole("link", { name: "AI" }));
    expect(visited).toEqual([AI_PATH]);
  });

  it("on a phone shows the list over General, and a way back to it over the others", () => {
    const { visited, go } = setup(SETTINGS_PATH, true);
    expect(list()).not.toBeNull();
    go(MEMBERS_PATH);
    expect(list()).toBeNull();
    fireEvent.click(back()!);
    expect(visited).toEqual([SETTINGS_PATH]);
  });

  it("says what the workspace is called and what the reader is in it", () => {
    for (const [role, said] of [
      ["owner", /You're an owner/],
      ["admin", /You're an admin/],
      ["member", /You're a member/],
      ["guest", /You're a guest/],
    ] as const) {
      render(<General workspaceName="Studio" role={role} />);
      expect(screen.getByText("Studio")).toBeTruthy();
      expect(screen.getByText(said)).toBeTruthy();
      cleanup();
    }
  });
});

describe("negative", () => {
  it("won't save a name that's empty or the one it has, and says when this device couldn't write it", async () => {
    const asked: string[] = [];
    const view = (name: string) => <General workspaceName={name} role="owner" rename={(to) => (asked.push(to), Promise.reject(new Error("full")))} />;
    const { rerender } = render(view("Studio"));
    const field = screen.getByLabelText("Workspace name");
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    for (const value of ["", "  ", "Studio", " Studio "]) {
      fireEvent.change(field, { target: { value } });
      expect(save.disabled).toBe(true);
      fireEvent.submit(field.closest("form")!);
    }
    expect(asked).toEqual([]);
    fireEvent.change(field, { target: { value: "Lab" } });
    fireEvent.click(save);
    expect((await screen.findByRole("alert")).textContent).toContain("couldn't be saved");
    expect(asked).toEqual(["Lab"]);
    expect(screen.queryByText("Saved")).toBeNull();
    expect(save.disabled).toBe(false);
    // What they typed is still theirs to save, though another name comes meanwhile.
    rerender(view("Theirs"));
    expect((field as HTMLInputElement).value).toBe("Lab");
  });

  it("counts nothing else as Settings", () => {
    for (const path of ["/", "/inbox", "/p/p_a", "/settings/", "/member", "", "/Settings"]) expect(isSettings(path)).toBe(false);
  });

  it("has no Advanced heading with nothing under it", () => {
    setup(SETTINGS_PATH, false, "guest");
    expect(within(list()!).getAllByRole("link").map((a) => a.textContent)).toEqual(["General", "This device"]);
    expect(screen.queryByRole("heading", { name: "Advanced" })).toBeNull();
  });

  it("leaves a click for a new tab to the browser", () => {
    const { visited } = setup(MEMBERS_PATH);
    for (const held of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) expect(fireEvent.click(within(list()!).getByRole("link", { name: "AI" }), { [held]: true })).toBe(true);
    expect(visited).toEqual([]);
  });
});

describe("edge cases", () => {
  it("says Saved only while the workspace has the name saved, and never puts back one typed since", async () => {
    const view = (name: string) => <General workspaceName={name} role="owner" rename={async () => {}} />;
    const { rerender } = render(view("Studio"));
    const field = () => screen.getByLabelText("Workspace name") as HTMLInputElement;
    const save = async (name: string) => {
      fireEvent.change(field(), { target: { value: name } });
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Save" })));
    };
    await save("Lab");
    expect(screen.queryByText("Saved")).toBeNull();
    rerender(view("Lab"));
    expect(screen.getByText("Saved")).toBeTruthy();
    // Refused: the server's name comes back.
    rerender(view("Studio"));
    expect(field().value).toBe("Studio");
    expect(screen.queryByText("Saved")).toBeNull();
    // The same name typed again, and one from elsewhere before it's saved.
    fireEvent.change(field(), { target: { value: "Lab" } });
    rerender(view("Theirs"));
    expect(field().value).toBe("Lab");
    // Typed on after saving, before the saved name is back.
    await save("Next");
    fireEvent.change(field(), { target: { value: "Next one" } });
    rerender(view("Next"));
    expect(field().value).toBe("Next one");
  });

  it("shows a workspace with a blank name as untitled, in the field only as a hint", () => {
    const { rerender } = render(<General workspaceName=" " role="member" />);
    expect(screen.getByText("Untitled workspace")).toBeTruthy();
    rerender(<General workspaceName="" role="owner" rename={async () => {}} />);
    const field = screen.getByLabelText("Workspace name") as HTMLInputElement;
    expect([field.value, field.placeholder]).toEqual(["", "Untitled workspace"]);
  });

  it("lists no This device where the app knows of none", () => {
    expect(settingsFor("guest", false).map((s) => s.path)).toEqual([SETTINGS_PATH]);
    expect(settingsFor("owner", false).some((s) => s.path === DEVICE_PATH)).toBe(false);
  });

  it("keeps the keyboard on the link followed, beside the list", () => {
    const { go } = setup(SETTINGS_PATH);
    const link = within(list()!).getByRole("link", { name: "Members" });
    link.focus();
    fireEvent.click(link);
    go(MEMBERS_PATH);
    expect(document.activeElement).toBe(link);
  });

  it("on a phone moves the keyboard to the way back, and then to the link it came from", () => {
    const { go } = setup(SETTINGS_PATH, true);
    within(list()!).getByRole("link", { name: "Connected AI tools" }).focus();
    go(TOKENS_PATH);
    expect(document.activeElement).toBe(back());
    go(SETTINGS_PATH);
    expect(document.activeElement).toBe(within(list()!).getByRole("link", { name: "Connected AI tools" }));
  });

  it("takes the keyboard from nothing: not on arriving, nor from a field that has it", () => {
    const { go } = setup(MEMBERS_PATH, true);
    expect(document.activeElement).toBe(document.body);
    const field = document.body.appendChild(document.createElement("input"));
    field.focus();
    go(SETTINGS_PATH);
    expect(document.activeElement).toBe(field);
    field.remove();
  });

  it("shows a workspace's very long name whole", () => {
    render(<General workspaceName={"Ünïcode ".repeat(40).trim()} role="member" />);
    expect(screen.getByText("Ünïcode ".repeat(40).trim())).toBeTruthy();
  });
});
