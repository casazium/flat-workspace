import { MAX_COMMENT_CHARS, MAX_COMMENT_PARAGRAPHS } from "@workspace/editor";
import { describe, expect, it } from "vitest";
import type { Unsaved } from "../rows/writes.ts";
import { describeUnsaved, unsavedReason, unsavedText } from "./unsaved.ts";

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

  it("says whose words went with a page that's gone, without claiming to know why it is", () => {
    const lost = (data: Record<string, unknown>) => u({ table: "page_body", rowId: "p_gone", status: "lost", data });
    expect([{ title: "Launch plan" }, { title: " " }, {}].map((d) => describeUnsaved(lost(d), titleOf))).toEqual([
      "What you'd written offline in “Launch plan”",
      "What you'd written offline in “Untitled”",
      "What you'd written offline in a page",
    ]);
    expect(unsavedReason(lost({}))).toBe("The page went to the trash or was deleted, or you can no longer open it.");
    expect(unsavedText(lost({ title: "x" }))).toBeNull();
  });

  it("says what a change to the workspace itself was, and why it was refused", () => {
    const w = (over: Partial<Unsaved>) => u({ table: "workspace", rowId: "w_1", ...over });
    expect(["name", "links_enabled"].map((k) => describeUnsaved(w({ data: { [k]: k === "name" ? "Lab" : 0 } }), titleOf))).toEqual(["Renaming the workspace to “Lab”", "Turning links to the workspace's pages off"]);
    expect(describeUnsaved(w({ data: { links_enabled: 1 } }), titleOf)).toBe("Turning links to the workspace's pages on");
    expect(describeUnsaved(w({ data: {} }), titleOf)).toBe("A change to the workspace");
    expect(["rejected:forbidden", "rejected:not_found", "skipped:dependency", "expired"].map((status) => unsavedReason(w({ status })))).toEqual([
      "Only the workspace's owners and admins can change this.",
      "You aren't in the workspace any more.",
      "An earlier change to the workspace wasn't saved.",
      "It was made more than 30 days ago.",
    ]);
  });

  it("keeps what a refused comment said, new or edited, naming who it mentions", () => {
    const body = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "mention", attrs: { kind: "user", targetId: "u_b" } }] }, { type: "paragraph", content: [{ type: "text", text: "today" }] }] });
    const said = (op: string, nameOf?: (id: string) => string | undefined) => unsavedText(u({ table: "comment", rowId: "c_1", op, data: { thread_id: "t_1", body } }), nameOf);
    expect(said("PUT", (id) => (id === "u_b" ? "Ben" : undefined))).toBe("Ask @Ben\ntoday");
    expect(said("PATCH")).toBe("Ask @someone\ntoday");
  });

  it("keeps the text of one refused for being too long, or of too many lines", () => {
    const of = (lines: string[]) => unsavedText(u({ table: "comment", op: "PUT", data: { body: JSON.stringify({ type: "doc", content: lines.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) }) } }));
    expect(of(["x".repeat(MAX_COMMENT_CHARS + 1)])).toBe("x".repeat(MAX_COMMENT_CHARS + 1));
    expect(of(Array.from({ length: MAX_COMMENT_PARAGRAPHS + 1 }, () => "line"))?.split("\n")).toHaveLength(MAX_COMMENT_PARAGRAPHS + 1);
  });

  it("has no text for other changes, a deleted comment, or a body it can't read", () => {
    const comment = (data: Record<string, unknown>) => unsavedText(u({ table: "comment", op: "PUT", data }));
    expect(unsavedText(u({ data: { body: "x" } }))).toBeNull();
    expect([comment({}), comment({ body: "{" }), comment({ body: '{"type":"nope"}' }), comment({ body: '{"type":"doc","content":[{"type":"paragraph"}]}' })]).toEqual([null, null, null, null]);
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

  it("says what each comment change was", () => {
    const c = (table: string, op: string, data: Record<string, unknown> = {}) => describeUnsaved(u({ table, rowId: "x", op, data }), titleOf);
    expect([c("comment_thread", "PUT"), c("comment_thread", "DELETE"), c("comment_thread", "PATCH", { resolved_at: "2026-12-11" }), c("comment_thread", "PATCH", { resolved_at: null })]).toEqual([
      "Starting a comment thread",
      "Deleting a comment thread",
      "Resolving a comment thread",
      "Reopening a comment thread",
    ]);
    expect([c("comment", "PUT"), c("comment", "PATCH", { body: "{}" }), c("comment", "DELETE")]).toEqual(["Adding a comment", "Editing a comment", "Deleting a comment"]);
    expect([c("notification_setting", "PUT", { email: 0 }), c("notification_setting", "PATCH", { email: 1 })]).toEqual(["Turning email from the inbox off", "Turning email from the inbox on"]);
    expect([c("notification_setting", "PUT", { workspace_id: "w", slack: 0 }), c("notification_setting", "PATCH", { slack: 1 })]).toEqual(["Turning Slack messages from the inbox off", "Turning Slack messages from the inbox on"]);
    expect([c("notification", "PATCH", { read_at: "2026-12-12" }), c("notification", "PATCH", { read_at: null })]).toEqual(["Marking a notification read", "Marking a notification unread"]);
  });
});

describe("positive, members (M2 PR 11a)", () => {
  const people: Record<string, string> = { u_2: "Bo" };
  const nameOf = (id: string) => people[id];
  const m = (over: Partial<Unsaved> = {}) => u({ table: "workspace_member", rowId: "u_2:w_1", data: { role: "admin" }, ...over });

  it("says what each membership change was, by the person's name and the role's words", () => {
    expect(describeUnsaved(m(), titleOf, nameOf)).toBe("Making Bo an admin");
    expect(describeUnsaved(m({ data: { role: "owner" } }), titleOf, nameOf)).toBe("Making Bo an owner");
    expect(describeUnsaved(m({ data: { role: "member" } }), titleOf, nameOf)).toBe("Making Bo a member");
    expect(describeUnsaved(m({ data: { role: "guest" } }), titleOf, nameOf)).toBe("Making Bo a guest");
    expect(describeUnsaved(m({ op: "DELETE", data: {} }), titleOf, nameOf)).toBe("Removing Bo from the workspace");
  });

  it("says why, in words about a person where a page's words would be wrong", () => {
    expect(unsavedReason(m({ status: "rejected:not_found" }))).toBe("They aren't in the workspace any more.");
    expect(unsavedReason(m({ status: "skipped:dependency" }))).toBe("An earlier change to the same person wasn't saved.");
    expect(unsavedReason(m({ status: "rejected:last_owner" }))).toBe("A workspace needs an owner.");
    expect(unsavedReason(m({ status: "rejected:forbidden" }))).toBe("You can't make this change.");
    expect(unsavedReason(m({ status: "rejected:too_large" }))).toBe("The change is too large.");
    // A page's not_found keeps its own words.
    expect(unsavedReason(u({ status: "rejected:not_found" }))).toBe("The page isn't in the workspace any more.");
  });
});

describe("positive, shares (M2 PR 11b)", () => {
  const nameOf = (id: string) => ({ u_2: "Gus" })[id];
  const sh = (over: Partial<Unsaved> = {}) => u({ table: "page_share", rowId: "u_2:p_a", op: "PUT", data: { level: "view" }, ...over });

  it("says what each share change was, by the page's title and the person's name", () => {
    expect(describeUnsaved(sh(), titleOf, nameOf)).toBe("Sharing “Alpha” with Gus (can view)");
    expect(describeUnsaved(sh({ data: { level: "edit" } }), titleOf, nameOf)).toBe("Sharing “Alpha” with Gus (can edit)");
    expect(describeUnsaved(sh({ op: "PATCH", data: { level: "edit" } }), titleOf, nameOf)).toBe("Letting Gus edit “Alpha”");
    expect(describeUnsaved(sh({ op: "PATCH", data: { level: "view" } }), titleOf, nameOf)).toBe("Letting Gus only view “Alpha”");
    expect(describeUnsaved(sh({ op: "PATCH", data: { level: "comment" } }), titleOf, nameOf)).toBe("Letting Gus comment on “Alpha”");
    expect(describeUnsaved(sh({ data: { level: "comment" } }), titleOf, nameOf)).toBe("Sharing “Alpha” with Gus (can comment)");
    expect(describeUnsaved(sh({ op: "DELETE", data: {} }), titleOf, nameOf)).toBe("Stopping sharing “Alpha” with Gus");
  });

  it("says why in words about sharing where the server's refusal means something else for a share", () => {
    expect(unsavedReason(sh({ status: "rejected:invalid" }))).toBe("The page is Private, or they aren't in the workspace any more.");
    expect(unsavedReason(sh({ status: "skipped:dependency" }))).toBe("An earlier change to the same share wasn't saved.");
    expect(unsavedReason(sh({ status: "rejected:forbidden" }))).toBe("You can't make this change.");
    expect(unsavedReason(sh({ status: "rejected:not_found" }))).toBe("The page isn't in the workspace any more.");
    // A page's invalid keeps its own words.
    expect(unsavedReason(u({ status: "rejected:invalid" }))).toBe("The server couldn't accept the change.");
  });
});

describe("negative, shares", () => {
  const sh = (over: Partial<Unsaved> = {}) => u({ table: "page_share", rowId: "u_9:p_gone", op: "PUT", data: { level: "view" }, ...over });

  it("calls a page or person the device no longer holds \"a page\" and \"someone\", and a level it doesn't know a change to sharing", () => {
    expect(describeUnsaved(sh(), titleOf)).toBe("Sharing a page with someone (can view)");
    expect(describeUnsaved(sh({ op: "DELETE" }), titleOf, () => " ")).toBe("Stopping sharing a page with someone");
    expect(describeUnsaved(sh({ rowId: "u_9:p_a", data: { level: "admin" } }), titleOf, () => "Gus")).toBe("A change to sharing “Alpha”");
    expect(describeUnsaved(sh({ op: "PATCH", rowId: "u_9:p_a", data: {} }), titleOf, () => "Gus")).toBe("A change to sharing “Alpha”");
    expect(unsavedReason(sh({ status: "constructor" }))).toBe("The server refused it (constructor).");
    const limit = "a guest would see 1001 relations between databases, deleted ones included; at most 1000";
    expect(unsavedReason(sh({ status: "rejected:too_large", reason: limit }))).toBe("A guest would see 1001 relations between databases, deleted ones included; at most 1000.");
    for (const reason of [null, "  "]) expect(unsavedReason(sh({ status: "rejected:too_large", reason }))).toBe("The change is too large.");
    // Only a share's invalid means a Private page or someone outside the workspace.
    expect(unsavedReason(u({ table: "workspace_member", rowId: "u_9:w_1", status: "rejected:invalid" }))).toBe("The server couldn't accept the change.");
    expect(unsavedReason(u({ table: "comment", rowId: "c_1", status: "rejected:invalid" }))).toBe("The server couldn't accept the change.");
  });
});

describe("negative", () => {
  it("says a restore was refused for the page it's in, for a member and a guest, and for nothing else", () => {
    const words = "The page it's in is in the trash. That one has to be restored first, by someone who can edit it.";
    const change = { data: { trashed_at: null }, status: "rejected:invalid", reason: "restore its parent first" };
    expect([unsavedReason(u(change)), unsavedReason(g(change))]).toEqual([words, words]);
    expect(unsavedReason(u({ ...change, data: { trashed_at: "2026-12-08T00:00:00Z" } }))).toBe("The server couldn't accept the change.");
    expect(unsavedReason(u({ ...change, status: "rejected:forbidden" }))).toBe("You can't make this change.");
  });

  it("says a status it doesn't know is a refusal, rather than reading words off the object's prototype", () => {
    expect(unsavedReason(u({ status: "conflict" }))).toBe("The server refused it (conflict).");
    expect(unsavedReason(u({ status: "constructor" }))).toBe("The server refused it (constructor).");
    expect(unsavedReason(u({ status: "__proto__" }))).toBe("The server refused it (__proto__).");
  });

  it("calls a page the device no longer holds \"a page\", and a change to another table a change", () => {
    expect(describeUnsaved(u({ rowId: "p_gone", data: { title: "x" } }), titleOf)).toBe("Renaming a page to “x”");
    expect(describeUnsaved(u({ table: "attachment", rowId: "c_1" }), titleOf)).toBe("A change to a page");
    expect(describeUnsaved(u({ data: { icon: "🧪" } }), titleOf)).toBe("A change to “Alpha”");
  });
});

describe("negative, members", () => {
  it("calls a person the device no longer holds, or one without a name, \"someone\", and a role it doesn't know a change to their membership", () => {
    const m = (over: Partial<Unsaved> = {}) => u({ table: "workspace_member", rowId: "u_9:w_1", data: { role: "admin" }, ...over });
    expect(describeUnsaved(m(), titleOf)).toBe("Making someone an admin");
    expect(describeUnsaved(m({ op: "DELETE" }), titleOf, () => "  ")).toBe("Removing someone from the workspace");
    expect(describeUnsaved(m({ data: { role: "superuser" } }), titleOf, () => "Bo")).toBe("A change to Bo's membership");
    expect(describeUnsaved(m({ data: { role: "constructor" } }), titleOf, () => "Bo")).toBe("A change to Bo's membership");
    expect(describeUnsaved(m({ data: {} }), titleOf, () => "Bo")).toBe("A change to Bo's membership");
    expect(unsavedReason(m({ status: "constructor" }))).toBe("The server refused it (constructor).");
  });

  it("gives the server's words for a member refused by the plan's cap, and the general words without them (M7 PR 7)", () => {
    const m = (over: Partial<Unsaved> = {}) => u({ table: "workspace_member", rowId: "u_9:w_1", data: { role: "member" }, status: "rejected:too_large", ...over });
    const reason = "this workspace is on Free, which allows 3 members, and it has 3: an owner can change the plan, or the person can join as a guest";
    expect(unsavedReason(m({ reason }))).toBe("This workspace is on Free, which allows 3 members, and it has 3: an owner can change the plan, or the person can join as a guest.");
    expect(unsavedReason(m({ reason: "  " }))).toBe("The change is too large.");
    expect(unsavedReason(m({ reason: null }))).toBe("The change is too large.");
  });
});

describe("edge cases", () => {
  it("reads the person from before a row id's first colon and the page from after it, and a row id without one names no one", () => {
    const seen: string[] = [];
    const nameOf = (id: string) => (seen.push(id), id === "u_2" ? "Gus" : undefined);
    const titles2: Record<string, string> = { "p:a": "Colon" };
    expect(describeUnsaved(u({ table: "page_share", rowId: "u_2:p:a", op: "DELETE" }), (id) => titles2[id], nameOf)).toBe("Stopping sharing “Colon” with Gus");
    expect(describeUnsaved(u({ table: "page_share", rowId: "nocolon", op: "DELETE" }), titleOf, nameOf)).toBe("Stopping sharing a page with someone");
    expect(seen).toEqual(["u_2", ""]);
    // A page change never asks for a person.
    describeUnsaved(u({ data: { title: "x" } }), titleOf, nameOf);
    expect(seen).toHaveLength(2);
  });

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

  it("names a thread change that isn't a resolve as a change", () => {
    expect(describeUnsaved(u({ table: "comment_thread", rowId: "x", op: "PATCH", data: {} }), titleOf)).toBe("A change to a comment thread");
  });
});

describe("positive, moves (M2 PR 11c)", () => {
  it("says what each move was: into Private, out of it, or within its section", () => {
    expect(describeUnsaved(u({ data: { scope: "private", sort_key: "a1" } }), titleOf)).toBe("Moving “Alpha” into Private");
    expect(describeUnsaved(u({ data: { parent_id: "p_b", scope: "workspace" } }), titleOf)).toBe("Moving “Alpha” out of Private");
    expect(describeUnsaved(u({ data: { parent_id: null } }), titleOf)).toBe("Moving “Alpha”");
    expect(describeUnsaved(u({ data: { sort_key: "a2" } }), titleOf)).toBe("Moving “Alpha”");
  });

  it("gives a refused move the server's own reason, as a sentence", () => {
    const move = (over: Partial<Unsaved>) => u({ data: { scope: "private" }, ...over });
    expect(unsavedReason(move({ status: "rejected:forbidden", reason: "only pages you made, with nothing under them made by others, move into your Private section" }))).toBe(
      "Only pages you made, with nothing under them made by others, move into your Private section.",
    );
    expect(unsavedReason(move({ status: "rejected:cycle", reason: "a page can't move under itself" }))).toBe("A page can't move under itself.");
    expect(unsavedReason(move({ status: "rejected:invalid", reason: "the parent is in the trash." }))).toBe("The parent is in the trash.");
  });
});

describe("negative, moves", () => {
  it("falls back to the status's words for a move refused without a reason, a skipped one, and a refused request", () => {
    const move = (over: Partial<Unsaved>) => u({ data: { parent_id: "p_b" }, ...over });
    expect(unsavedReason(move({ status: "rejected:cycle", reason: null }))).toBe("A page can't go inside itself.");
    expect(unsavedReason(move({ status: "rejected:forbidden", reason: "  " }))).toBe("You can't make this change.");
    expect(unsavedReason(move({ status: "skipped:dependency", reason: "earlier op" }))).toBe("An earlier change to the same page wasn't saved.");
    expect(unsavedReason(move({ status: "expired", reason: "old" }))).toBe("It was made more than 30 days ago.");
    expect(unsavedReason(move({ status: "rejected:request", reason: "the server refused the request (500)" }))).toBe("The server refused the request (500).");
  });

  it("keeps other changes' words: a rename's reason, a new page's, and a share's aren't the server's", () => {
    expect(unsavedReason(u({ data: { title: "x" }, status: "rejected:forbidden", reason: "no" }))).toBe("You can't make this change.");
    expect(unsavedReason(u({ op: "PUT", data: { parent_id: "p_b" }, status: "rejected:forbidden", reason: "no" }))).toBe("You can't make this change.");
    expect(unsavedReason(u({ table: "page_share", rowId: "u_2:p_a", data: { parent_id: "x" }, status: "rejected:forbidden", reason: "no" }))).toBe("You can't make this change.");
    expect(describeUnsaved(u({ op: "PUT", data: { title: "Plan", scope: "private" } }), titleOf)).toBe("New page “Plan”");
  });
});

describe("edge cases, moves", () => {
  it("names a moved page the device no longer holds \"a page\", and a rename moved with it as a rename", () => {
    expect(describeUnsaved(u({ rowId: "p_gone", data: { scope: "private" } }), titleOf)).toBe("Moving a page into Private");
    expect(describeUnsaved(u({ data: { title: "New", parent_id: "p_b" } }), titleOf)).toBe("Renaming “Alpha” to “New”");
    expect(describeUnsaved(u({ data: { scope: "elsewhere" } }), titleOf)).toBe("Moving “Alpha”");
    expect(unsavedReason(u({ data: { scope: "x" }, status: "rejected:invalid", reason: "é" }))).toBe("É.");
  });
});

/** A guest's changes are to their own rows, `user:page` (M2 PR 11d), and read as changes to the page. */
const g = (over: Partial<Unsaved> = {}) => u({ table: "guest_page", rowId: "u_g:p_a", ...over });
describe("positive, guests", () => {
  it("says what a guest's change was, naming the page their row stands for", () => {
    expect(describeUnsaved(g({ op: "PUT", rowId: "u_g:p_new", data: { user_id: "u_g", page_id: "p_new", level: "edit", title: "Notes", parent_id: "p_a" } }), titleOf)).toBe("New page “Notes”");
    expect(describeUnsaved(g({ data: { title: "Plan" } }), titleOf)).toBe("Renaming “Alpha” to “Plan”");
    expect(describeUnsaved(g({ data: { trashed_at: "2026-12-08T00:00:00Z" } }), titleOf)).toBe("Moving “Alpha” to the trash");
    expect(describeUnsaved(g({ data: { trashed_at: null } }), titleOf)).toBe("Restoring “Alpha”");
    expect(describeUnsaved(g({ data: { parent_id: "p_b", sort_key: "a1" } }), titleOf)).toBe("Moving “Alpha”");
  });

  it("gives the server's own reason for a guest's refused move, and the page's words otherwise", () => {
    expect(unsavedReason(g({ data: { parent_id: null }, reason: "guests can't make top-level pages" }))).toBe("Guests can't make top-level pages.");
    expect(unsavedReason(g({ data: { title: "x" }, status: "rejected:forbidden", reason: "you can view this page but not edit it" }))).toBe("You can't make this change.");
    expect(unsavedReason(g({ status: "rejected:not_found" }))).toBe("The page isn't in the workspace any more.");
  });
});

describe("negative, guests", () => {
  it("names a page the device no longer holds as “a page”, and a change with only derived columns as a change", () => {
    expect(describeUnsaved(g({ rowId: "u_g:p_gone", data: { title: "x" } }), titleOf)).toBe("Renaming a page to “x”");
    expect(describeUnsaved(g({ data: { level: "edit", user_id: "u_g" } }), titleOf)).toBe("A change to “Alpha”");
    expect(unsavedReason(g({ status: "rejected:something_new" }))).toBe("The server refused it (rejected:something_new).");
  });
});

describe("edge cases, guests", () => {
  it("reads a guest row id with more colons by its first, and one with none as the page itself", () => {
    titles["p:odd"] = "Odd";
    expect(describeUnsaved(g({ rowId: "u_g:p:odd", data: { title: "y" } }), titleOf)).toBe("Renaming “Odd” to “y”");
    expect(describeUnsaved(g({ rowId: "p_a", data: { title: "z" } }), titleOf)).toBe("Renaming “Alpha” to “z”");
    expect(describeUnsaved(g({ op: "DELETE" }), titleOf)).toBe("Deleting “Alpha”");
  });
});
