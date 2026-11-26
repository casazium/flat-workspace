import { jsonToYDoc } from "@workspace/editor";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { recoverText } from "./local.ts";

const para = (id: string, ...content: object[]) => ({ type: "paragraph", attrs: { id }, content });
const text = (t: string) => ({ type: "text", text: t });

describe("positive", () => {
  it("gives the page's text with blank lines between blocks and line breaks kept", () => {
    const doc = jsonToYDoc({ type: "doc", content: [{ type: "heading", attrs: { id: "b_h", level: 1 }, content: [text("Plan")] }, para("b_1", text("one"), { type: "hardBreak" }, text("two"))] });
    expect(recoverText(doc)).toBe("Plan\n\none\ntwo");
  });
});

describe("negative", () => {
  it("still gives the text of a body that fails validation", () => {
    const doc = jsonToYDoc({ type: "doc", content: [para("b_x", text("kept anyway"))] });
    const body = doc.getXmlFragment("body");
    body.insert(1, [(body.get(0) as Y.XmlElement).clone()]);
    expect(recoverText(doc)).toBe("kept anyway\n\nkept anyway");
  });
});

describe("edge cases", () => {
  it("gives an empty string for an empty page, and keeps Unicode and long text whole", () => {
    expect(recoverText(new Y.Doc())).toBe("");
    const long = "é🙂".repeat(50_000);
    expect(recoverText(jsonToYDoc({ type: "doc", content: [para("b_l", text(long))] }))).toBe(long);
  });
});
