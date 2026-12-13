// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type SlackStatus } from "./api.ts";
import { outcomeOf, SlackConnection, type SlackConnectionProps } from "./SlackConnection.tsx";

/** The workspace's Slack connection on the members screen (M5 PR 5; decision 0069). */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CONNECTED: SlackStatus = { available: true, connection: { team: "Acme", connectedAt: "2026-12-12T12:00:00.000Z", connectedBy: "Ada", broken: false } };
const NONE: SlackStatus = { available: true, connection: null };
function setup(status: SlackStatus | Error, over: Partial<SlackConnectionProps> = {}) {
  const calls: string[] = [];
  const props: SlackConnectionProps = {
    workspaceName: "Studio",
    status: async () => {
      if (status instanceof Error) throw status;
      return status;
    },
    connectUrl: async () => "https://slack.com/oauth/v2/authorize?state=s",
    disconnect: async () => void calls.push("disconnect"),
    go: (url) => void calls.push(`go ${url}`),
    ...over,
  };
  return { calls, ...render(<SlackConnection {...props} />) };
}
const button = (name: string) => screen.findByRole("button", { name }) as Promise<HTMLButtonElement>;

describe("positive", () => {
  it("says what connecting does before it's asked for, then goes to Slack", async () => {
    const { calls } = setup(NONE);
    const connect = await button("Connect Slack");
    expect(screen.getByText(/People in Studio can get a direct message/).textContent).toContain("up to 300 characters");
    fireEvent.click(connect);
    await waitFor(() => expect(calls).toEqual(["go https://slack.com/oauth/v2/authorize?state=s"]));
  });

  it("shows the team, when and by whom, and disconnects once it's confirmed", async () => {
    const { calls, container } = setup(CONNECTED);
    await button("Connect another Slack team instead");
    expect(container.textContent).toMatch(/Connected to Acme since .*2026, by Ada\./);
    fireEvent.click(await button("Disconnect"));
    const ask = screen.getByRole("alertdialog", { name: "Disconnect Slack" });
    expect(ask.textContent).toContain("Messages already sent stay in Slack");
    expect(calls).toEqual([]);
    fireEvent.click(within(ask).getByRole("button", { name: "Disconnect" }));
    await button("Connect Slack");
    expect(calls).toEqual(["disconnect"]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("says it's connected, just back from Slack", async () => {
    setup(CONNECTED, { outcome: "connected" });
    expect((await screen.findByRole("status")).textContent).toBe("Slack is connected.");
  });

  it("goes there itself when not told how", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    render(<SlackConnection workspaceName="Studio" status={async () => NONE} connectUrl={async () => "https://slack.com/x"} disconnect={async () => {}} />);
    fireEvent.click(await button("Connect Slack"));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://slack.com/x"));
  });
});

describe("negative", () => {
  it("shows nothing on a server with no Slack app", async () => {
    const { container } = setup({ available: false, connection: null });
    await waitFor(() => expect(container.innerHTML).toBe(""));
  });

  it("says when Slack stopped taking messages, and offers to connect again", async () => {
    const { calls } = setup({ available: true, connection: { ...CONNECTED.connection!, broken: true } }, { outcome: "connected" });
    expect((await screen.findByRole("alert")).textContent).toContain("Acme no longer lets this app send messages");
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(await button("Connect again"));
    await waitFor(() => expect(calls).toHaveLength(1));
  });

  it("says why it wasn't connected, until something else is tried", async () => {
    setup(NONE, { outcome: "failed" });
    expect((await screen.findByRole("alert")).textContent).toContain("Slack wasn't connected");
    fireEvent.click(await button("Connect Slack"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    cleanup();
    setup(NONE, { outcome: "declined" });
    expect((await screen.findByRole("status")).textContent).toContain("turned down");
  });

  it("says so when the connection can't be seen, made or ended, and stays as it was", async () => {
    setup(new ApiError(0, "can't reach the server"));
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing the Slack connection needs a connection. Try again once you're online.");
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();
    setup(NONE, { connectUrl: () => Promise.reject(new ApiError(403, "only owners and admins can connect Slack")) });
    fireEvent.click(await button("Connect Slack"));
    expect((await screen.findByRole("alert")).textContent).toBe("Connecting Slack didn't work: only owners and admins can connect Slack");
    expect((await button("Connect Slack")).disabled).toBe(false);
    cleanup();
    setup(CONNECTED, { disconnect: () => Promise.reject(new ApiError(0, "x")) });
    fireEvent.click(await button("Disconnect"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Disconnect" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Disconnecting Slack needs a connection");
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("can't be asked twice at once", async () => {
    let answer = (_: string) => {};
    const connectUrl = vi.fn(() => new Promise<string>((resolve) => (answer = resolve)));
    const { calls } = setup(NONE, { connectUrl });
    const connect = await button("Connect Slack");
    fireEvent.click(connect);
    await waitFor(() => expect(connect.disabled).toBe(true));
    fireEvent.click(connect);
    await act(async () => answer("u"));
    expect([connectUrl.mock.calls.length, calls]).toEqual([1, ["go u"]]);
  });

  it("leaves it connected when disconnecting is cancelled, and names nobody who has left", async () => {
    const { calls, container } = setup({ available: true, connection: { ...CONNECTED.connection!, connectedBy: null } });
    fireEvent.click(await button("Disconnect"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls).toEqual([]);
    expect(container.textContent).toMatch(/since [^.]*2026\. People/);
  });

  it("does nothing with an answer that comes after the screen is closed", async () => {
    for (const settle of ["resolve", "reject"] as const) {
      let done = () => {};
      const { unmount } = setup(NONE, { status: () => new Promise((resolve, reject) => (done = () => (settle === "resolve" ? resolve(NONE) : reject(new Error("late"))))) });
      unmount();
      await act(async () => done());
      expect(document.body.textContent).toBe("");
    }
  });

  it("takes only the outcomes it knows from the address", () => {
    expect(["connected", "declined", "failed", "other", "", null].map(outcomeOf)).toEqual(["connected", "declined", "failed", null, null, null]);
  });
});
