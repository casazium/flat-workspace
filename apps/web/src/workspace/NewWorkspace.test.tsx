// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { act, createRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { offered, pick, pickNow, signOut, workspaceInUse, workspacesListed } from "../ui/testing.ts";
import { ApiError, type Account, type Joined } from "./api.ts";
import { NewWorkspace, workspaceId, type NewWorkspaceProps } from "./NewWorkspace.tsx";
import { memoryLocal } from "../offline/testing.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { SETTINGS_PATH } from "./settings.ts";
import { Workspace } from "./Workspace.tsx";

/** Making a workspace, on its own and in the app (decision 0129), and renaming one in the app. */
afterEach(cleanup);

type Asked = Parameters<NewWorkspaceProps["make"]>[0];
const nameField = () => screen.getByLabelText("Workspace name") as HTMLInputElement;
const type = (value: string) => fireEvent.change(nameField(), { target: { value } });
const submit = () => screen.getByRole("button", { name: /^(Make the workspace|Making it…)$/ }) as HTMLButtonElement;
const joined = ({ id, name }: Asked): Joined => ({ workspace: { id, name }, role: "owner" });

function form(answers: Array<(asked: Asked) => Promise<Joined>> = [], more: Partial<NewWorkspaceProps> = {}) {
  const asked: Asked[] = [];
  const made: Joined[] = [];
  let terms = 0;
  const pending = more.pending ?? (createRef() as { current: string | null });
  render(
    <NewWorkspace
      make={(input) => {
        asked.push(input);
        return (answers[asked.length - 1] ?? (async (a) => joined(a)))(input);
      }}
      made={(w) => made.push(w)}
      terms={() => terms++}
      {...more}
      pending={pending}
    />,
  );
  return { asked, made, pending, terms: () => terms };
}
const fail = (status: number, message = "no") => () => Promise.reject(new ApiError(status, message));

const FEATURES = ["favorites", "rename", "workspaces"];
const as = (role: "owner" | "admin" | "member" | "guest", features: readonly string[] = FEATURES): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }], features });
function app(account: Account = as("member"), path = "/", local?: ReturnType<typeof memoryLocal>) {
  const world = fakeWorld([page({ id: "p_a", title: "Alpha" })], account);
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={world.api} connect={fakeConnector().connect} rows={world.rows} path={at} navigate={(p) => visited.push(p)} {...(local === undefined ? {} : { local })} />;
  const { rerender } = render(view(path));
  return { ...world, visited, go: (to: string) => rerender(view(to)) };
}
const dialog = () => screen.queryByRole("dialog", { name: "New workspace" });

describe("positive", () => {
  it("makes one with the name typed, tidied, under an id of its own", async () => {
    const { asked, made, pending } = form();
    type("  Side   project ");
    fireEvent.click(submit());
    await waitFor(() => expect(made).toHaveLength(1));
    expect(asked).toEqual([{ id: expect.stringMatching(/^w_[A-Za-z0-9_-]{22}$/), name: "Side project" }]);
    expect(pending.current).toBeNull();
  });

  it("asks someone who never chose one for the name others see", async () => {
    const { asked, made } = form([], { nameless: true });
    type("Lab");
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Your name, as others will see it"), { target: { value: " Ada " } });
    fireEvent.click(submit());
    await waitFor(() => expect(made).toHaveLength(1));
    expect(asked[0]).toMatchObject({ name: "Lab", displayName: "Ada" });
  });

  it.each(["owner", "guest"] as const)("is in the workspace's menu for an %s, and opens what it made, loading until the device has it", async (role) => {
    const { api, rows, visited } = app(as(role));
    await screen.findByRole("link", { name: "Alpha" });
    await pick("New workspace…");
    expect(document.activeElement).toBe(nameField());
    type("Side project");
    fireEvent.click(submit());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(api.calls).toContain("make workspace Side project");
    const id = api.workspace()!;
    expect(id).toMatch(/^w_[A-Za-z0-9_-]{22}$/);
    expect(visited.at(-1)).toBe("/");
    expect(await screen.findByText("Loading pages…")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Alpha" })).toBeNull();
    act(() =>
      rows.latest().batch(() => {
        rows.latest().put("workspace", { id, name: "Side project", links_enabled: 1 });
        rows.latest().put("workspace_member", { id: `u_1:${id}`, workspace_id: id, user_id: "u_1", role: "owner" });
      }),
    );
    await waitFor(() => expect(screen.queryByText("Loading pages…")).toBeNull());
    expect(workspaceInUse()).toBe("Side project");
  });

  it("is on the screen of someone in no workspace, and opens the app on what it made", async () => {
    const { api } = app({ user: { id: "u_1", email: "ada@example.test", name: null }, workspaces: [], features: FEATURES });
    await screen.findByRole("heading", { name: "No workspace yet" });
    expect(screen.getByText(/or make your own/)).toBeTruthy();
    type("First");
    fireEvent.change(screen.getByLabelText("Your name, as others will see it"), { target: { value: "Ada" } });
    fireEvent.click(submit());
    await waitFor(() => expect(document.querySelector(".workspace-menu")).not.toBeNull());
    expect(api.calls).toContain("make workspace First as Ada");
    expect(api.signedIn()!.workspaces.map((w) => w.id)).toEqual([api.workspace()]);
  });

  it("lets an admin rename the workspace: queued on the device, and shown wherever its name is", async () => {
    const { rows } = app(as("admin"), SETTINGS_PATH);
    await waitFor(() => expect(nameField().value).toBe("Studio"));
    type(" Fernway   Studio ");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(document.querySelector(".workspace-menu")!.textContent).toContain("Fernway Studio"));
    expect(rows.latest().queue).toEqual([{ op: "PATCH", id: "w_1" }]);
    await screen.findByText("Saved");
    expect(nameField().value).toBe("Fernway Studio");
  });
});

describe("negative", () => {
  it("can't be asked for without a name anyone can see", () => {
    const { asked } = form();
    for (const value of ["", "   ", "\u200b"]) {
      type(value);
      expect(submit().disabled).toBe(true);
      fireEvent.submit(submit().closest("form")!);
    }
    expect(asked).toEqual([]);
  });

  it("says why the server wouldn't, and starts afresh with the next try", async () => {
    const { asked, made } = form([fail(409, "you've made 2 workspaces on the Free plan")]);
    type("Lab");
    fireEvent.click(submit());
    expect((await screen.findByRole("alert")).textContent).toBe("That didn't work: you've made 2 workspaces on the Free plan");
    expect(nameField().value).toBe("Lab");
    fireEvent.click(submit());
    await waitFor(() => expect(made).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(asked[1]!.id).not.toBe(asked[0]!.id);
  });

  it("isn't offered by a server that can't, or won't", async () => {
    app(as("owner", ["favorites"]), SETTINGS_PATH);
    await screen.findByRole("heading", { level: 1, name: "General" });
    await waitFor(() => expect(document.querySelector(".workspace-menu")).not.toBeNull());
    expect(offered("New workspace…")).toBe(false);
    expect(screen.queryByLabelText("Workspace name")).toBeNull();
    cleanup();
    app({ ...ACCOUNT, workspaces: [] });
    await screen.findByRole("heading", { name: "No workspace yet" });
    expect(screen.queryByLabelText("Workspace name")).toBeNull();
  });

  it.each(["member", "guest"] as const)("gives a %s no way to rename it", async (role) => {
    app(as(role), SETTINGS_PATH);
    await screen.findByRole("heading", { level: 1, name: "General" });
    expect(screen.queryByLabelText("Workspace name")).toBeNull();
    expect(screen.getAllByText("Studio").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("leads to the terms when they changed while the app was open", async () => {
    const { terms, made } = form([fail(428)]);
    type("Lab");
    fireEvent.click(submit());
    await waitFor(() => expect(terms()).toBe(1));
    expect(made).toEqual([]);
    cleanup();

    const { api } = app();
    await screen.findByRole("link", { name: "Alpha" });
    api.makeWorkspace = async () => {
      const account = api.signedIn()!;
      api.account = async () => ({ ...account, termsAccepted: false });
      throw new ApiError(428, "accept the terms");
    };
    await pick("New workspace…");
    type("Lab");
    fireEvent.click(submit());
    await screen.findByRole("heading", { level: 1, name: "Before you continue" });
    expect(dialog()).toBeNull();
  });
});

describe("edge cases", () => {
  it("asks for the same workspace again after no answer, though the form was closed between, the name changed, or the server failed", async () => {
    const pending = createRef() as { current: string | null };
    const first = form([fail(0)], { pending });
    type("Lab");
    fireEvent.click(submit());
    expect((await screen.findByRole("alert")).textContent).toContain("needs a connection");
    expect(document.activeElement).toBe(nameField());
    cleanup();
    const second = form([fail(502), fail(401, "sign in first"), async (a) => ({ ...joined(a), workspace: { id: a.id, name: "Lab" } })], { pending });
    type("Labs");
    fireEvent.click(submit());
    expect((await screen.findByRole("alert")).textContent).toContain("needs a connection");
    fireEvent.click(submit());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("sign in first"));
    fireEvent.click(submit());
    await waitFor(() => expect(second.made).toHaveLength(1));
    expect(new Set([...first.asked, ...second.asked].map((a) => a.id)).size).toBe(1);
    expect(pending.current).toBeNull();
  });

  it("asks for another once one that got no answer has turned up on the device", async () => {
    const { api, rows } = app();
    await screen.findByRole("link", { name: "Alpha" });
    const ids: string[] = [];
    api.makeWorkspace = async ({ id }) => {
      ids.push(id);
      throw new ApiError(0, "offline");
    };
    await pick("New workspace…");
    type("Lab");
    fireEvent.click(submit());
    await screen.findByRole("alert");
    fireEvent.click(within(dialog()!).getByRole("button", { name: "Cancel" }));
    await act(async () =>
      rows.latest().batch(() => {
        rows.latest().put("workspace", { id: ids[0]!, name: "Lab", links_enabled: 1 });
        rows.latest().put("workspace_member", { id: `u_1:${ids[0]}`, workspace_id: ids[0]!, user_id: "u_1", role: "owner" });
      }),
    );
    await waitFor(() => expect(workspacesListed()).toHaveLength(2));
    pickNow("New workspace…");
    type("Other");
    fireEvent.click(submit());
    await waitFor(() => expect(ids).toHaveLength(2));
    expect(ids[1]).not.toBe(ids[0]);
  });

  it("opens nothing, and leaves nothing open, when the session ends before the answer", async () => {
    const { api } = app();
    await screen.findByRole("link", { name: "Alpha" });
    let answer = () => {};
    api.makeWorkspace = async (input) => {
      await new Promise<void>((done) => (answer = done));
      return joined(input);
    };
    await pick("New workspace…");
    type("Lab");
    fireEvent.click(submit());
    await waitFor(() => expect(submit().textContent).toBe("Making it…"));
    signOut();
    await screen.findByRole("heading", { name: "Sign in" });
    await act(async () => answer());
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(dialog()).toBeNull();
    expect(document.querySelector(".workspace-menu")).toBeNull();
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: "ada@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    fireEvent.change(await screen.findByLabelText("Sign-in code"), { target: { value: "12345678" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("link", { name: "Alpha" });
    expect(dialog()).toBeNull();
  });

  it("is online again in the one just made, when the app was opened offline", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" }, features: FEATURES });
    const world = fakeWorld([page({ id: "p_a", title: "Alpha" })], as("member"));
    const account = world.api.account;
    world.api.account = () => Promise.reject(new ApiError(0, "offline"));
    render(<Workspace api={world.api} connect={fakeConnector().connect} rows={world.rows} path="/" navigate={() => {}} local={local} />);
    await screen.findByText("Offline: showing the pages saved on this device.");
    world.api.account = account;
    await pick("New workspace…");
    type("Lab");
    fireEvent.click(submit());
    await screen.findByText("Loading pages…");
    expect(screen.queryByText(/^Offline:/)).toBeNull();
  });

  it("closes when another page opens behind it, but not while it waits", async () => {
    const { api, go } = app();
    await screen.findByRole("link", { name: "Alpha" });
    await pick("New workspace…");
    go("/p/p_a");
    await waitFor(() => expect(dialog()).toBeNull());
    api.makeWorkspace = () => new Promise(() => {});
    await pick("New workspace…");
    type("Lab");
    fireEvent.click(submit());
    await waitFor(() => expect(submit().textContent).toBe("Making it…"));
    go("/");
    expect(dialog()).not.toBeNull();
  });

  it("opens the one made, though the account is in another by then", async () => {
    const { api, go } = app({ user: { id: "u_1", email: "ada@example.test", name: "Ada" }, workspaces: [], features: FEATURES }, "/", memoryLocal());
    await screen.findByRole("heading", { name: "No workspace yet" });
    const real = api.makeWorkspace;
    api.makeWorkspace = async (input) => {
      const made = await real(input);
      const now = api.signedIn()!;
      api.account = async () => ({ ...now, workspaces: [{ id: "w_other", name: "Other", role: "member" }, ...now.workspaces] });
      return made;
    };
    go("/");
    type("Mine");
    fireEvent.click(submit());
    await waitFor(() => expect(document.querySelector(".workspace-menu")?.textContent).toContain("Mine"));
  });

  it("asks once however often it's pressed, and can't be closed until it's answered", async () => {
    const { api } = app();
    await screen.findByRole("link", { name: "Alpha" });
    let answer = () => {};
    let asked = 0;
    const real = api.makeWorkspace;
    api.makeWorkspace = async (input) => {
      asked++;
      await new Promise<void>((done) => (answer = done));
      return real(input);
    };
    await pick("New workspace…");
    type("Lab");
    fireEvent.click(submit());
    await waitFor(() => expect(submit().textContent).toBe("Making it…"));
    fireEvent.submit(submit().closest("form")!);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(dialog()).not.toBeNull();
    expect((within(dialog()!).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    answer();
    await waitFor(() => expect(dialog()).toBeNull());
    expect(asked).toBe(1);
  });

  it("closes with Cancel, making nothing", async () => {
    const { api } = app();
    await screen.findByRole("link", { name: "Alpha" });
    pickNow("New workspace…");
    fireEvent.click(within(dialog()!).getByRole("button", { name: "Cancel" }));
    expect(dialog()).toBeNull();
    expect(api.calls.filter((c) => c.startsWith("make workspace"))).toEqual([]);
  });

  it("is still theirs when a sync ends without it and the server can't be asked", async () => {
    const { api, rows } = app();
    await screen.findByRole("link", { name: "Alpha" });
    await pick("New workspace…");
    api.account = () => Promise.reject(new ApiError(0, "offline"));
    type("Lab");
    fireEvent.click(submit());
    await screen.findByText("Loading pages…");
    await act(async () => rows.latest().put("profile", { id: "u_9", name: "Someone" }));
    expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull();
    expect(screen.getByText("Loading pages…")).toBeTruthy();
  });

  it("can be made from the screen of a workspace they're no longer in", async () => {
    const { api, rows } = app();
    await screen.findByRole("link", { name: "Alpha" });
    await act(async () => rows.latest().remove("workspace_member", "m_w_1_u_1"));
    await screen.findByRole("heading", { name: "No longer in Studio" });
    fireEvent.click(screen.getByRole("button", { name: "New workspace…" }));
    type("Next");
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull());
    expect(api.calls).toContain("make workspace Next");
  });

  // Rows that reach the device late can show a workspace again just after the server said they're out of it, and take it
  // away again (decision 0136): the screen behind the dialog changes, and the dialog doesn't.
  const opened = () => document.querySelector(".workspace-menu")?.textContent;
  const out = { id: "m_w_1_u_1", workspace_id: "w_1", user_id: "u_1", role: "member" };
  const gone = (rows: ReturnType<typeof app>["rows"]) => act(async () => rows.latest().remove("workspace_member", out.id));
  const back = (rows: ReturnType<typeof app>["rows"]) => act(async () => rows.latest().put("workspace_member", out));

  it("keeps what was typed, and the keyboard, while the screen behind it changes and changes back", async () => {
    const { api, rows } = app();
    await screen.findByRole("link", { name: "Alpha" });
    await pick("New workspace…");
    type("Next");
    const field = nameField();
    expect(document.activeElement).toBe(field);
    await gone(rows);
    await screen.findByRole("heading", { name: "No longer in Studio" });
    expect([nameField() === field, field.value, document.activeElement === field]).toEqual([true, "Next", true]);
    await back(rows);
    await waitFor(() => expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull());
    expect([nameField() === field, field.value, document.activeElement === field]).toEqual([true, "Next", true]);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(submit());
    await waitFor(() => expect(opened()).toBe("Next"));
    expect(dialog()).toBeNull();
    expect(api.calls.filter((c) => c.startsWith("make workspace"))).toEqual(["make workspace Next"]);
  });

  it.each(["comes back", "goes"])("opens the one asked for when the workspace behind it %s before the answer", async (change) => {
    const { api, rows } = app();
    let answer!: () => void;
    const make = api.makeWorkspace;
    api.makeWorkspace = (input) => new Promise<void>((r) => (answer = r)).then(() => make(input));
    await screen.findByRole("link", { name: "Alpha" });
    if (change === "comes back") {
      await gone(rows);
      await screen.findByRole("heading", { name: "No longer in Studio" });
      fireEvent.click(screen.getByRole("button", { name: "New workspace…" }));
    } else await pick("New workspace…");
    type("Next");
    fireEvent.click(submit());
    await (change === "comes back" ? back(rows) : gone(rows));
    await waitFor(() => expect(screen.queryAllByRole("heading", { name: "No longer in Studio" })).toHaveLength(change === "goes" ? 1 : 0));
    expect(submit().textContent).toBe("Making it…");
    await act(async () => answer());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(opened()).toBe("Next");
  });

  it("can't be renamed before the device has it, when a new name would be lost", async () => {
    const world = fakeWorld([], as("owner"), { synced: false });
    render(<Workspace api={world.api} connect={fakeConnector().connect} rows={world.rows} path={SETTINGS_PATH} navigate={() => {}} />);
    await waitFor(() => expect(nameField().value).toBe("Studio"));
    await act(async () => world.rows.latest().remove("workspace_member", "m_w_1_u_1"));
    await waitFor(() => expect(screen.queryByLabelText("Workspace name")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "General" })).toBeTruthy();
  });

  it("shows a name changed elsewhere in the field, but not over one being typed", async () => {
    const { rows } = app(as("owner"), SETTINGS_PATH);
    await waitFor(() => expect(nameField().value).toBe("Studio"));
    const elsewhere = (name: string) => act(async () => rows.latest().put("workspace", { id: "w_1", name, links_enabled: 1 }));
    await elsewhere("Theirs");
    await waitFor(() => expect(nameField().value).toBe("Theirs"));
    type("Mine");
    await elsewhere("Theirs again");
    await waitFor(() => expect(document.querySelector(".workspace-menu")!.textContent).toContain("Theirs again"));
    expect(nameField().value).toBe("Mine");
  });

  it("makes ids safe in an address, whatever the bytes", () => {
    expect(workspaceId((b) => b.fill(255))).toBe(`w_${"_".repeat(21)}w`);
    expect(workspaceId((b) => b.fill(0))).toBe(`w_${"A".repeat(22)}`);
    expect(new Set(Array.from({ length: 50 }, () => workspaceId())).size).toBe(50);
  });
});
