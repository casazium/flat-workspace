import { describe, expect, it } from "vitest";
import type { Unsaved } from "../rows/writes.ts";
import { describeUnsaved, unsavedReason } from "./unsaved.ts";

/** The "couldn't save" list's words (M2 PR 10b). */
const u = (over: Partial<Unsaved> = {}): Unsaved => ({ id: "o_1", table: "page", rowId: "p_a", op: "PATCH", data: {}, status: "rejected:forbidden", reason: null, at: "2026-12-08T00:00:00Z", ...over });
const titles: Record<string, string> = { p_a: "Alpha", p_blank: "   " };
const titleOf = (id: string) => titles[id];

describe("positive", () => {
  it("says what each page change was", () => {
    expect(describeUnsaved(u({ op: "PUT", data: { title: "Plan" } }), titleOf)).toBe("New page “Plan”");
    expect(describeUnsaved(u({ data: { title: "Plan" } }), titleOf)).toBe("Renaming “Alpha” to “Plan”");
    expect(describeUnsaved(u({ data: { trashed_at: "2026-12-08T00:00:00Z" } }), titleOf)).toBe("Moving “Alpha” to the trash");
    expect(describeUnsaved(u({ data: { trashed_at: null } }), titleOf)).toBe("Restoring “Alpha”");
    expect(describeUnsaved(u({ op: "DELETE" }), titleOf)).toBe("Deleting “Alpha”");
  });

  it("says why the server refused it, for every status the server sends", () => {
    const words = {
      "rejected:not_found": "The page isn't in the workspace any more.",
      "rejected:forbidden": "You can't make this change.",
      "rejected:invalid": "The server couldn't accept the change.",
      "rejected:cycle": "A page can't go inside itself.",
      "rejected:last_owner": "A workspace needs an owner.",
      "rejected:too_large": "The change is too large.",
      "rejected:clock": "This device's clock is ahead of the server's.",
      "rejected:payload_mismatch": "A different change was already saved under the same id.",
      "skipped:dependency": "An earlier change to the same page wasn't saved.",
      expired: "It was made more than 30 days ago.",
    };
    for (const [status, text] of Object.entries(words)) expect(unsavedReason(u({ status })), status).toBe(text);
  });

  it("gives a request the server refused whole in the connector's own words, as a sentence", () => {
    expect(unsavedReason(u({ status: "rejected:request", reason: "the server refused the request (400)" }))).toBe("The server refused the request (400).");
  });
});

describe("negative", () => {
  it("says a status it doesn't know is a refusal, rather than reading words off the object's prototype", () => {
    expect(unsavedReason(u({ status: "conflict" }))).toBe("The server refused it (conflict).");
    expect(unsavedReason(u({ status: "constructor" }))).toBe("The server refused it (constructor).");
    expect(unsavedReason(u({ status: "__proto__" }))).toBe("The server refused it (__proto__).");
  });

  it("calls a page the device no longer holds \"a page\", and a change to another table a change", () => {
    expect(describeUnsaved(u({ rowId: "p_gone", data: { title: "x" } }), titleOf)).toBe("Renaming a page to “x”");
    expect(describeUnsaved(u({ table: "page_share", rowId: "u_2:p_a" }), titleOf)).toBe("A change to a page");
    expect(describeUnsaved(u({ data: { icon: "🧪" } }), titleOf)).toBe("A change to “Alpha”");
  });
});

describe("edge cases", () => {
  it("names untitled pages as the sidebar does, and a new page whose title isn't text as untitled", () => {
    expect(describeUnsaved(u({ rowId: "p_blank", data: { trashed_at: "x" } }), titleOf)).toBe("Moving “Untitled” to the trash");
    expect(describeUnsaved(u({ op: "PUT", data: {} }), titleOf)).toBe("New page “Untitled”");
    expect(describeUnsaved(u({ op: "PUT", data: { title: 7 } }), titleOf)).toBe("New page “Untitled”");
    expect(describeUnsaved(u({ data: { title: "" } }), titleOf)).toBe("Renaming “Alpha” to “Untitled”");
  });

  it("keeps Unicode titles whole, and falls back when a refused request has no reason", () => {
    expect(describeUnsaved(u({ data: { title: "日本語 🧪" } }), titleOf)).toBe("Renaming “Alpha” to “日本語 🧪”");
    expect(unsavedReason(u({ status: "rejected:request", reason: null }))).toBe("The server refused the request.");
    expect(unsavedReason(u({ status: "rejected:request", reason: "  " }))).toBe("The server refused the request.");
    expect(unsavedReason(u({ status: "rejected:request", reason: "é" }))).toBe("É.");
  });
});
