import { describe, expect, it } from "vitest";
import { MAX_WORKSPACE_NAME, sameWorkspaceName, workspaceNameOf } from "./workspace-name.ts";

describe("positive", () => {
  it("keeps a name as it is, in any script, emoji included", () => {
    for (const name of ["Fernway Studio", "東京デザイン", "عمل", "Q3 – plans & notes", "🌱", "👩‍💻 Dev", "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f} team", "می\u200cخواهم", "7"]) expect(workspaceNameOf(name)).toBe(name);
  });

  it("knows the name someone typed, whatever spaces or accents either was made with", () => {
    expect(sameWorkspaceName(" Cafe\u0301  Lab ", "Caf\u00e9 Lab")).toBe(true);
    expect(sameWorkspaceName("Two spaces", "Two  spaces")).toBe(true);
  });
});

describe("negative", () => {
  it("refuses what isn't text, or has nothing to see in it", () => {
    for (const value of [undefined, null, 5, {}, "", "   ", "\n\t", "\u200b\u200d", "\u00a0", "\u0301", "\u2800", "\u3164", "\u115f\u1160", "\uffa0"]) expect(workspaceNameOf(value), JSON.stringify(value)).toBeNull();
  });

  it("refuses what the database can't store and what reorders the text around it", () => {
    for (const value of ["a\u0000b", "a\u0007b", "a\u007fb", "a\ud800", "\udc00a", "a\u202eb", "a\u2066b"]) expect(workspaceNameOf(value), JSON.stringify(value)).toBeNull();
  });

  it("tells names apart by case, by letters, and by nothing at all", () => {
    expect(sameWorkspaceName("lab", "Lab")).toBe(false);
    expect(sameWorkspaceName("Lab", "Labs")).toBe(false);
    expect(sameWorkspaceName("", "Lab")).toBe(false);
  });
});

describe("edge cases", () => {
  it("takes the longest name and no longer one, counted once its spaces are made one", () => {
    const longest = "x".repeat(MAX_WORKSPACE_NAME);
    expect(workspaceNameOf(longest)).toBe(longest);
    expect(workspaceNameOf(`  ${longest}\n`)).toBe(longest);
    expect(workspaceNameOf(`${longest}x`)).toBeNull();
    expect(workspaceNameOf(`a${" ".repeat(500)}b`)).toBe("a b");
  });

  it("leaves out what nobody sees, so the name can be typed to confirm deleting it", () => {
    for (const unseen of ["\u200b", "\u200e", "\u200f", "\u061c", "\u00ad", "\u2060", "\ufeff"]) {
      expect(workspaceNameOf(`La${unseen}b${unseen}`), JSON.stringify(unseen)).toBe("Lab");
      expect(sameWorkspaceName("Lab", `La${unseen}b`), JSON.stringify(unseen)).toBe(true);
    }
    expect(workspaceNameOf("a \u200b b")).toBe("a b");
    expect(sameWorkspaceName("Lab", "Lab\u200d")).toBe(true);
    expect(workspaceNameOf(`${"x".repeat(MAX_WORKSPACE_NAME)}\u200b`)).toHaveLength(MAX_WORKSPACE_NAME);
  });

  it("composes accents and makes line breaks, tabs and wide spaces one space", () => {
    expect(workspaceNameOf("Cafe\u0301")).toBe("Caf\u00e9");
    expect(workspaceNameOf("a\r\n\tb\u3000\u00a0c")).toBe("a b c");
  });

  it("still matches an old name that couldn't be given now", () => {
    expect(sameWorkspaceName("a\u202eb", "a\u202eb ")).toBe(true);
  });
});
