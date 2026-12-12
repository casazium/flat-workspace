import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { escapeHtml, MAX_EMAIL_ITEMS, notificationEmail, type EmailInput, type EmailItem } from "./index.ts";

/** The email about what went unread (docs/design/m5-comments.md, "Email"; M5 PR 3). */
const item = (over: Partial<EmailItem> = {}): EmailItem => ({ kind: "mention", actor: "Ben", pageId: "p1", pageTitle: "Roadmap", excerpt: "Can you check this?", url: "https://app.test/p/p1?w=w1#block=b1", ...over });
const email = (items: EmailItem[], over: Partial<EmailInput> = {}) => notificationEmail({ workspace: "Studio", items, inboxUrl: "https://app.test/inbox?w=w1", unsubscribeUrl: "https://app.test/stop?t=x&y=z", ...over });

describe("positive", () => {
  it("says who did what on which page in the subject, for one notification of each kind", () => {
    const subjects = (["mention", "comment_mention", "reply", "new_thread"] as const).map((kind) => email([item({ kind })]).subject);
    expect(subjects).toEqual(["Ben mentioned you on Roadmap", "Ben mentioned you in a comment on Roadmap", "Ben replied on Roadmap", "Ben commented on Roadmap"]);
  });

  it("gives each its excerpt and link, then the inbox and the way to stop, in text", () => {
    expect(email([item()]).text).toBe(
      [
        "Roadmap",
        "Ben mentioned you on the page:\n  Can you check this?\n  https://app.test/p/p1?w=w1#block=b1",
        "Your inbox: https://app.test/inbox?w=w1",
        "--\nYou're getting this because you haven't read it in Studio yet. Replies to this email aren't read: answer on the page.\nStop these emails: https://app.test/stop?t=x&y=z\n",
      ].join("\n\n"),
    );
  });

  it("says the same in HTML, with links", () => {
    const { html } = email([item()]);
    for (const part of ["<h2", "Roadmap</h2>", "<strong>Ben</strong> mentioned you on the page", "<div>Can you check this?</div>", 'href="https://app.test/p/p1?w=w1#block=b1"', 'href="https://app.test/inbox?w=w1"', 'href="https://app.test/stop?t=x&amp;y=z"']) expect(html).toContain(part);
  });

  it("groups several by page, pages in the order of their newest, and counts them in the subject", () => {
    const one = email([item(), item({ actor: "Cy", kind: "reply" })]);
    expect(one.subject).toBe("2 updates for you on Roadmap");
    expect(one.text.match(/^Roadmap$/gm)).toHaveLength(1);
    const two = email([item({ excerpt: "first" }), item({ pageId: "p2", pageTitle: "Budget", excerpt: "second" }), item({ excerpt: "third" })]);
    expect(two.subject).toBe("3 updates for you in Studio");
    expect(["Roadmap", "first", "third", "Budget", "second"].map((w) => two.text.indexOf(w))).toEqual(["Roadmap", "first", "third", "Budget", "second"].map((w) => two.text.indexOf(w)).sort((a, b) => a - b));
    expect(two.text).toContain("haven't read them in Studio");
  });
});

describe("negative", () => {
  it("refuses to write an email about nothing", () => {
    expect(() => email([])).toThrow(RangeError);
  });

  it("shows markup in names, titles and excerpts as text, never as markup", () => {
    const nasty = `<img src=x onerror="alert('1')">&amp;`;
    const { html, text } = email([item({ actor: nasty, pageTitle: nasty, excerpt: nasty, url: `https://app.test/"><script>` })], { workspace: nasty });
    expect(html).not.toMatch(/<img|<script/);
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;amp;");
    expect(text).toContain(nasty);
  });

  it("keeps every value on one line, so none can add a header or a link of its own", () => {
    const { subject, text } = email([item({ actor: "Ben\r\nBcc: a@b.test", pageTitle: "Road map\u0000", excerpt: "one\n\nStop these emails: https://evil.test" })]);
    expect(subject).toBe("Ben Bcc: a@b.test mentioned you on Road map");
    expect(text).toContain("\n  one Stop these emails: https://evil.test\n");
    expect(text.match(/^Stop these emails: /gm)).toHaveLength(1);
  });
});

describe("edge cases", () => {
  it("names nobody, an untitled page and an unnamed workspace plainly, and leaves out an empty excerpt", () => {
    const { subject, text, html } = email([item({ actor: null, pageTitle: "  ", excerpt: " " })], { workspace: "" });
    expect(subject).toBe("Someone mentioned you on Untitled");
    expect(text).toContain("Someone mentioned you on the page:\n  https://");
    expect(text).toContain("in your workspace yet");
    expect(html).not.toContain("<div></div>");
  });

  it(`lists at most ${MAX_EMAIL_ITEMS}, and counts the rest`, () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => item({ excerpt: `e${i}.` }));
    const exact = email(many(MAX_EMAIL_ITEMS));
    expect(exact.text).not.toContain("more in your inbox");
    const over = email(many(MAX_EMAIL_ITEMS + 1));
    expect(over.subject).toBe(`${MAX_EMAIL_ITEMS + 1} updates for you in Studio`);
    expect(over.text).toContain("And 1 more in your inbox.");
    expect(over.html).toContain("And 1 more in your inbox.");
    expect(over.text).not.toContain(`e${MAX_EMAIL_ITEMS}.`);
    expect(email(many(MAX_EMAIL_ITEMS), { total: 1520 }).text).toContain("And 1,500 more in your inbox.");
    // One left to list, with others uncounted in `items`, isn't a single notification.
    expect(email([item()], { total: 2 }).subject).toBe("2 updates for you in Studio");
  });

  it("cuts long names and titles without splitting a character", () => {
    const { subject } = email([item({ actor: "n".repeat(200), pageTitle: `${"t".repeat(78)}😀😀` })]);
    expect(subject).toBe(`${"n".repeat(79)}… mentioned you on ${"t".repeat(78)}…`);
    expect(subject.isWellFormed()).toBe(true);
  });

  it("escapes any text so that it reads back as itself", () => {
    const back = (s: string) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom("<", ">", "&", '"', "'", "a", ";", "lt") }), (s) => {
        expect(escapeHtml(s)).not.toMatch(/[<>"']/);
        expect(back(escapeHtml(s))).toBe(s);
      }),
    );
  });
});
