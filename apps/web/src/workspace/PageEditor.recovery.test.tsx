// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { memoryLocal } from "../offline/testing.ts";
import { PageEditor } from "./PageEditor.tsx";
import { fakeConnector } from "./testing.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const NAME = "fw1:u_1:s:p_1";
const body = (t: string) => Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: t }] }] }));

async function refused(withLocal = true) {
  const local = memoryLocal();
  local.stored.set(NAME, body("only on this device"));
  const { connect, made } = fakeConnector();
  render(<PageEditor pageId="p_1" connect={connect} {...(withLocal ? { local: { name: NAME, open: local.open } } : {})} />);
  await waitFor(() => expect(made).toHaveLength(1));
  if (!withLocal) Y.applyUpdate(made[0]!.doc, body("only on this device"));
  act(() => made[0]!.set("too-large"));
  await waitFor(() => expect(made).toHaveLength(2));
  return { local, made };
}

describe("positive", () => {
  it("drops the local copy, reloads from the server, and offers the text to download", async () => {
    const { local, made } = await refused();
    expect(local.log).toContain(`clear ${NAME}`);
    expect(made[1]!.doc.getXmlFragment("body").length).toBe(0);
    let saved: Blob | null = null;
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      saved = blob as Blob;
      return "blob:recovered";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clicks: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this.download);
    });
    fireEvent.click(screen.getByRole("button", { name: "Download the text" }));
    expect(clicks).toEqual(["p_1-from-this-device.txt"]);
    expect(await saved!.text()).toBe("only on this device");
  });

  it("copies the text, and dismisses the notice", async () => {
    await refused(false);
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void written.push(t) }, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Copy the text" }));
    await screen.findByRole("button", { name: "Copied" });
    expect(written).toEqual(["only on this device"]);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("negative", () => {
  it("says nothing was copied when the clipboard refuses", async () => {
    await refused(false);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => Promise.reject(new Error("denied")) }, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Copy the text" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByRole("button", { name: "Copy the text" })).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("recovers without a local copy too, keeping the text that was in memory", async () => {
    const { made } = await refused(false);
    expect(made[1]!.doc).not.toBe(made[0]!.doc);
    expect(screen.getByRole("alert").textContent).toContain("reloaded from the server");
  });
});
