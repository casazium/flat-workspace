// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ExportError, type Exports, type ExportList, type ExportView } from "./client.ts";
import { ExportScreen, leftLine, progressLine } from "./ExportScreen.tsx";

/** The export screen (decision 0120): what the export holds, its progress, and its download. */
afterEach(cleanup);

const view = (more: Partial<ExportView> = {}): ExportView => ({ id: "x_1", scope: "workspace", state: "queued", problem: null, done: 0, total: null, bytes: null, createdAt: "2026-12-21T10:00:00.000Z", expiresAt: null, ...more });
const READY = view({ state: "ready", done: 2, total: 2, bytes: 2_500_000, expiresAt: "2026-12-22T10:00:00.000Z" });

/** Answers `list` with each state in turn, staying on the last. */
function setup(lists: (ExportList | Error)[], more: Partial<Exports> = {}) {
  const calls: string[] = [];
  let at = 0;
  const exports: Exports = {
    list: async () => {
      calls.push("list");
      const now = lists[Math.min(at++, lists.length - 1)]!;
      if (now instanceof Error) throw now;
      return now;
    },
    ask: async () => (calls.push("ask"), view()),
    remove: async (id) => (calls.push(`remove ${id}`), view({ state: "deleted" })),
    href: (id) => `/api/exports/${id}/download`,
    ...more,
  };
  render(<ExportScreen exports={exports} workspaceName="Studio" pollMs={5} />);
  return { calls };
}
const list = (exports: ExportView[] = [], more: Partial<ExportList> = {}): ExportList => ({ scope: "workspace", left: 3, exports, ...more });

describe("positive", () => {
  it("asks for an export, follows it, and offers its download", async () => {
    // Each state stays until it has been seen: on a busy computer, one that passes by itself can be missed.
    let now = list();
    let reads = 0;
    const { calls } = setup([], { list: async () => (reads++, now) });
    fireEvent.click(await screen.findByRole("button", { name: "Export workspace" }));
    now = list([view()]);
    await screen.findByText("Waiting to start…");
    now = list([view({ state: "running", done: 1, total: 4 })]);
    await screen.findByText("Writing 2 of 4 pages and files");
    now = list([READY], { left: 2 });
    const link = await screen.findByRole("link", { name: /^Download \(/ });
    expect(link.getAttribute("href")).toBe("/api/exports/x_1/download");
    expect(link.hasAttribute("download")).toBe(true);
    expect(screen.getByText(/Only you can download it/)).toBeTruthy();
    // Downloading is the main step now; deleting asks nothing more, so it is red.
    expect(screen.getByRole("button", { name: "Make a new export" }).className).toBe("secondary");
    expect(screen.getByRole("link", { name: /^Download/ }).className).toBe("button");
    expect(screen.getByRole("button", { name: "Delete it now" }).className).toBe("danger");
    expect(calls).toContain("ask");
    // It stops asking once there's nothing to wait for.
    const after = reads;
    await new Promise((r) => setTimeout(r, 40));
    expect(reads).toBe(after);
  });

  it("tells a member that only their Private pages are in it", async () => {
    setup([list([], { scope: "private" })]);
    await screen.findByRole("button", { name: "Export my Private pages" });
    expect(screen.getByText(/A copy of your own Private pages in Studio/)).toBeTruthy();
  });

  it("cancels one being made, and deletes one that is ready", async () => {
    const running = setup([list([view({ state: "running" })])]);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(running.calls).toContain("remove x_1"));
    cleanup();
    const ready = setup([list([READY])]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete it now" }));
    await waitFor(() => expect(ready.calls).toContain("remove x_1"));
  });
});

describe("negative", () => {
  it("says why an export ended, and offers another", async () => {
    setup([list([view({ state: "failed", problem: "There isn't enough room." })])]);
    expect((await screen.findByTestId("export-ended")).textContent).toBe("There isn't enough room.");
    expect(screen.queryByRole("link", { name: /Download/ })).toBeNull();
    expect((screen.getByRole("button", { name: "Export workspace" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the server's refusal, and offers none when the day's are used", async () => {
    setup([list()], { ask: async () => { throw new ExportError(409, "you already have an export being made"); } });
    fireEvent.click(await screen.findByRole("button", { name: "Export workspace" }));
    expect((await screen.findByRole("alert")).textContent).toBe("you already have an export being made");
    cleanup();
    setup([list([], { left: 0 })]);
    expect(((await screen.findByRole("button", { name: "Export workspace" })) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/made all of today's exports/)).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("keeps trying when the server can't be reached at first, and drops the message once it can", async () => {
    setup([new ExportError(0, "Can't reach the server."), new ExportError(0, "Can't reach the server."), list()]);
    await screen.findByRole("alert");
    await screen.findByRole("button", { name: "Export workspace" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps offering a ready export while a newer one is made, and after that one is cancelled or fails", async () => {
    for (const newer of [view({ id: "x_2", state: "running" }), view({ id: "x_2", state: "cancelled", problem: "You cancelled this export." })]) {
      const { calls } = setup([list([newer, READY])]);
      expect((await screen.findByRole("link", { name: /^Download/ })).getAttribute("href")).toBe("/api/exports/x_1/download");
      expect(screen.queryByText("You cancelled this export.") === null).toBe(newer.state === "running");
      fireEvent.click(screen.getByRole("button", { name: "Delete it now" }));
      await waitFor(() => expect(calls).toContain("remove x_1"));
      cleanup();
    }
  });

  it("words progress and what's left at their ends", () => {
    expect(progressLine(view({ state: "running", done: 0, total: 0 }))).toBe("Reading the workspace…");
    expect(progressLine(view({ state: "running", done: 4, total: 4 }))).toBe("Writing 4 of 4 pages and files");
    expect([leftLine(0), leftLine(1)]).toEqual(["You have made all of today's exports. Try again tomorrow.", "You can make 1 more today."]);
  });
});
