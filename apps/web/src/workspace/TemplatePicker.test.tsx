// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TEMPLATE_CHOICES } from "@workspace/templates";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type TemplateCopyRequest } from "./api.ts";
import { localDay } from "./day.ts";
import { randomRequestId, TemplatePicker, type PendingRequest, type Place, type TemplatePickerProps } from "./TemplatePicker.tsx";
/** Chooses the place at `index` in a "Put it in" list, as a person picking it would. */
const choosePlace = (select: HTMLElement, index: number) => fireEvent.change(select, { target: { value: (select.querySelectorAll("option")[index] as HTMLOptionElement).value } });


/** The template picker (M1b PR 4): a blank page first and offline, then the ten templates, each copy asked for once. */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PLACES: Place[] = [
  { destination: "top", label: "The workspace" },
  { destination: "private", label: "Private (only you)" },
  { destination: "page", parentId: "p_home", label: "Inside “Home”" },
];

function setup(over: Partial<TemplatePickerProps> = {}) {
  const asked: TemplateCopyRequest[] = [];
  const blanks: Place[] = [];
  const opened: string[] = [];
  const closed = vi.fn();
  let ids = 0;
  let answer: (request: TemplateCopyRequest) => Promise<string> = async (r) => `p_${r.template}`;
  const props: TemplatePickerProps = {
    places: PLACES,
    copy: (r) => {
      asked.push(r);
      return answer(r);
    },
    blank: (p) => blanks.push(p),
    opened: (id) => opened.push(id),
    onClose: closed,
    online: true,
    today: () => "2026-12-13",
    newRequestId: () => `request-${String(++ids).padStart(8, "0")}`,
    ...over,
  };
  const view = render(<TemplatePicker {...props} />);
  return { asked, blanks, opened, closed, view, answer: (a: typeof answer) => (answer = a), props };
}
const choice = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });

describe("positive", () => {
  it("offers a blank page first, then the ten templates in order", () => {
    setup();
    const names = screen.getAllByRole("button").filter((b) => b.classList.contains("template-choice")).map((b) => b.querySelector("strong")!.textContent);
    expect(names).toEqual(["Blank page", ...TEMPLATE_CHOICES.map((c) => c.name)]);
    expect(screen.getByRole("dialog", { name: "Start a page" })).toBeTruthy();
  });

  it("makes a blank page where it's asked for, on the device, without the server", () => {
    const s = setup();
    choosePlace(screen.getByRole("combobox", { name: /Put it in/ }), 1);
    fireEvent.click(choice("Blank page"));
    expect(s.blanks).toEqual([PLACES[1]]);
    expect(s.asked).toEqual([]);
  });

  it("asks for a copy with the person's day, the place and a request id, then opens it and closes", async () => {
    const s = setup();
    choosePlace(screen.getByRole("combobox", { name: /Put it in/ }), 2);
    fireEvent.click(choice("Project tracker"));
    await waitFor(() => expect(s.opened).toEqual(["p_project-tracker"]));
    expect(s.asked).toEqual([{ requestId: "request-00000001", template: "project-tracker", destination: "page", parentId: "p_home", today: "2026-12-13" }]);
    expect(s.closed).toHaveBeenCalledTimes(1);
  });

  it("tries again with the same request id after a failure, so a copy made but not answered is the one that opens", async () => {
    const s = setup();
    // What api.ts throws when fetch fails.
    s.answer(async () => Promise.reject(new ApiError(0, "can't reach the server")));
    fireEvent.click(choice("Meeting notes"));
    expect((await screen.findByRole("alert")).textContent).toContain("Meeting notes wasn't copied. Couldn't reach the server.");
    s.answer(async () => "p_made");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(s.opened).toEqual(["p_made"]));
    expect(s.asked.map((r) => r.requestId)).toEqual(["request-00000001", "request-00000001"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("works with no dialog around it, as an empty workspace's page", () => {
    setup({ onClose: undefined, places: [PLACES[0]!] });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("heading", { name: "Start a page" })).toBeTruthy();
  });
});

describe("negative", () => {
  it("offers no template offline and says why, while a blank page still works", () => {
    const s = setup({ online: false });
    for (const c of TEMPLATE_CHOICES) expect((choice(c.name) as HTMLButtonElement).disabled).toBe(true);
    expect((choice("Blank page") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("note").textContent).toBe("Templates need a connection to the server. A blank page works offline.");
    fireEvent.click(choice("Meeting notes"));
    expect(s.asked).toEqual([]);
  });

  it("says what the server refused, and asks again with a new id: a refusal won't change", async () => {
    const s = setup();
    s.answer(async () => Promise.reject(new ApiError(403, "templates are for members")));
    fireEvent.click(choice("Decision log"));
    expect((await screen.findByRole("alert")).textContent).toContain("Decision log wasn't copied. Templates are for members.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(s.asked).toHaveLength(2));
    expect(s.asked[1]!.requestId).toBe("request-00000002");
    expect(s.opened).toEqual([]);
  });

  it("keeps a server's own trouble vague and the request id for the next try", async () => {
    const s = setup();
    s.answer(async () => Promise.reject(new ApiError(503, "database unavailable: connection refused at 10.0.0.5")));
    fireEvent.click(choice("Task board"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The server had a problem.");
    expect(alert.textContent).not.toContain("10.0.0.5");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(s.asked.map((r) => r.requestId)).toEqual(["request-00000001", "request-00000001"]));
  });

  it("says the server had a problem when a refusal comes with no words, and anything else thrown can't reach it", async () => {
    const s = setup();
    s.answer(async () => Promise.reject(new ApiError(409, "")));
    fireEvent.click(choice("Task board"));
    expect((await screen.findByRole("alert")).textContent).toContain("Task board wasn't copied. The server had a problem.");
    s.answer(async () => Promise.reject(new TypeError("Failed to fetch")));
    fireEvent.click(choice("Task board"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Couldn't reach the server."));
    // A refusal that ends its own sentence isn't given a second full stop.
    s.answer(async () => Promise.reject(new ApiError(429, "too many copies at once; try again in a minute.")));
    fireEvent.click(choice("Task board"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Too many copies at once; try again in a minute. "));
  });

  it("doesn't close with Escape while a copy is being made", async () => {
    const s = setup();
    let finish: (id: string) => void = () => {};
    s.answer(() => new Promise((resolve) => (finish = resolve)));
    fireEvent.click(choice("Meeting notes"));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(s.closed).not.toHaveBeenCalled();
    await act(async () => finish("p_made"));
    expect(s.opened).toEqual(["p_made"]);
  });

  it("hides Try again when the connection is gone", async () => {
    const s = setup();
    s.answer(async () => Promise.reject(new ApiError(0, "can't reach the server")));
    fireEvent.click(choice("Onboarding checklist"));
    await screen.findByRole("alert");
    s.view.rerender(<TemplatePicker {...s.props} online={false} />);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("edge cases", () => {
  it("asks once however often a choice is pressed while the copy is being made", async () => {
    const s = setup();
    let release = (_id: string) => {};
    s.answer(() => new Promise<string>((resolve) => (release = resolve)));
    fireEvent.click(choice("Customer list"));
    fireEvent.click(choice("Customer list"));
    fireEvent.click(choice("Content calendar"));
    expect(s.asked).toHaveLength(1);
    expect(choice("Customer list").getAttribute("aria-busy")).toBe("true");
    expect(choice("Customer list").textContent).toContain("Making a copy…");
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => release("p_one"));
    expect(s.opened).toEqual(["p_one"]);
  });

  it("uses a new request id for another template or another place, and after a copy is made", async () => {
    const s = setup();
    s.answer(async () => Promise.reject(new ApiError(0, "can't reach the server")));
    fireEvent.click(choice("Meeting notes"));
    await screen.findByRole("alert");
    fireEvent.click(choice("Weekly team plan"));
    await waitFor(() => expect(s.asked).toHaveLength(2));
    choosePlace(screen.getByRole("combobox", { name: /Put it in/ }), 1);
    fireEvent.click(choice("Weekly team plan"));
    await waitFor(() => expect(s.asked).toHaveLength(3));
    s.answer(async () => "p_done");
    fireEvent.click(choice("Weekly team plan"));
    await waitFor(() => expect(s.opened).toEqual(["p_done"]));
    fireEvent.click(choice("Weekly team plan"));
    await waitFor(() => expect(s.asked).toHaveLength(5));
    expect(s.asked.map((r) => r.requestId)).toEqual(["request-00000001", "request-00000002", "request-00000003", "request-00000003", "request-00000004"]);
  });

  it("does nothing more once it's gone, whatever the answer", async () => {
    const s = setup();
    let release = (_id: string) => {};
    s.answer(() => new Promise<string>((resolve) => (release = resolve)));
    fireEvent.click(choice("Project brief"));
    s.view.unmount();
    await act(async () => release("p_late"));
    expect(s.opened).toEqual([]);
    expect(s.closed).not.toHaveBeenCalled();
    let fail = (_e: unknown) => {};
    const t = setup();
    t.answer(() => new Promise<string>((_resolve, reject) => (fail = reject)));
    fireEvent.click(choice("Project brief"));
    t.view.unmount();
    await act(async () => fail(new TypeError("gone")));
    expect(t.opened).toEqual([]);
  });

  it("takes the focus as a dialog, says so to a screen reader, and gives the focus back when it closes", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const s = setup();
    const dialog = screen.getByRole("dialog", { name: "Start a page" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(dialog);
    let finish: (id: string) => void = () => {};
    s.answer(() => new Promise((resolve) => (finish = resolve)));
    fireEvent.click(choice("Decision log"));
    expect(screen.getByRole("status").textContent).toBe("Making a copy of Decision log…");
    await act(async () => finish("p_made"));
    s.view.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("doesn't take the focus as an empty workspace's page", () => {
    const before = document.activeElement;
    setup({ onClose: undefined });
    expect(document.activeElement).toBe(before);
  });

  it("goes back to the first place, visibly, when the chosen place goes away", () => {
    const s = setup();
    const places = () => screen.getByRole("combobox", { name: /Put it in/ }) as HTMLSelectElement;
    choosePlace(places(), 2);
    s.view.rerender(<TemplatePicker {...s.props} places={PLACES.slice(0, 2)} />);
    expect(places().selectedOptions[0]!.textContent).toBe("The workspace");
    fireEvent.click(choice("Meeting notes"));
    expect(s.asked[0]).toMatchObject({ destination: "top" });
    expect(s.asked[0]!.parentId).toBeUndefined();
  });

  it("keeps the unanswered request where it's given, so another picker retries with its id", async () => {
    const pending: { current: PendingRequest | null } = { current: null };
    const s = setup({ pending });
    s.answer(async () => Promise.reject(new ApiError(0, "can't reach the server")));
    fireEvent.click(choice("Customer list"));
    await screen.findByRole("alert");
    s.view.unmount();
    expect(pending.current).toMatchObject({ requestId: "request-00000001" });
    const again = setup({ pending, newRequestId: () => "request-new00000" });
    fireEvent.click(choice("Customer list"));
    await waitFor(() => expect(again.opened).toEqual(["p_customer-list"]));
    expect(again.asked.map((r) => r.requestId)).toEqual(["request-00000001"]);
    expect(pending.current).toBeNull();
  });

  it("closes with Escape and Cancel", () => {
    const s = setup();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(s.closed).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter" });
    expect(s.closed).toHaveBeenCalledTimes(2);
  });

  it("follows the browser's own sense of being online when not told", () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    setup({ online: undefined });
    expect((choice("Meeting notes") as HTMLButtonElement).disabled).toBe(true);
    online.mockReturnValue(true);
    act(() => void dispatchEvent(new Event("online")));
    expect((choice("Meeting notes") as HTMLButtonElement).disabled).toBe(false);
  });

  it("writes the person's own day, on the calendar where they are, padded", () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(localDay(new Date(2028, 1, 29, 0, 0))).toBe("2028-02-29");
    const day = localDay();
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("makes request ids the server takes, from random bytes", () => {
    expect(randomRequestId(() => new Uint8Array(18).fill(255))).toBe("________________________");
    expect(randomRequestId(() => new Uint8Array(18))).toBe("AAAAAAAAAAAAAAAAAAAAAAAA");
    const made = new Set(Array.from({ length: 50 }, () => randomRequestId()));
    expect(made.size).toBe(50);
    for (const id of made) expect(id).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });
});
