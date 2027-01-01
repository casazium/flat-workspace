// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { answerText } from "./answer.tsx";

/** How a chat answer's words are shown: pages by title, no proposal ids, bold as bold, and nothing else rendered. */
afterEach(cleanup);

const BOB = "p_Hl2UUkw4YXTkk-UZ";
const UNKNOWN = "p_Zz2UUkw4YXTkk-U_";
const PROPOSAL = "pr_d9f2790a-91cc-4390-b277-8da9e67549f8";
const TITLES: Record<string, string> = { [BOB]: "Bob's Page", p_1: "Plan", p_blank: " " };

/** The answer as HTML, links and bold only, with what a click opens. */
function shown(text: string, writing = false) {
  const opened: string[] = [];
  const { container } = render(<p>{answerText(text, { titleOf: (id) => TITLES[id], pageHref: (id) => `/p/${id}`, open: (id) => void opened.push(id), writing })}</p>);
  return { html: container.firstElementChild!.innerHTML, words: container.textContent, opened };
}
const words = (text: string) => shown(text).words;
const link = (id: string, title: string) => `<a href="/p/${id}">${title}</a>`;

describe("positive", () => {
  it("cleans the answer seen on staging", () => {
    expect(shown(`I proposed adding a new page titled **“What are LLMs?”** under the page you have open (${BOB}).\nReview the proposal (${PROPOSAL}) and apply it when you’re ready.`).html).toBe(
      `I proposed adding a new page titled <strong>“What are LLMs?”</strong> under the page you have open (${link(BOB, "Bob's Page")}).\nReview the proposal and apply it when you’re ready.`,
    );
    expect(words(`The change is shown as a proposal (${PROPOSAL}). Apply it.`)).toBe("The change is shown as a proposal. Apply it.");
  });

  it("opens a page from its title, whether the model wrote a link or an id", () => {
    const { opened } = shown("See [the plan](fw-page:p_1) and p_1.");
    for (const name of ["the plan", "Plan"]) expect(fireEvent.click(screen.getByRole("link", { name }))).toBe(false);
    expect(opened).toEqual(["p_1", "p_1"]);
  });

  it("shows ids however they are written", () => {
    for (const id of ["p_1", "`p_1`", "fw-page:p_1", "[p_1](fw-page:p_1)", "**p_1**"]) expect(words(`Open ${id}, please`)).toBe("Open Plan, please");
    for (const id of ["(p_1)", "(`p_1`)", "(ID: p_1)", "(page id: p_1)", "(page p_1)", "(fw-page:p_1)"]) expect(words(`Open it ${id}.`)).toBe("Open it (Plan).");
    expect(words("打开（p_1）。Page:p_1, *p_1*, [the plan](p_1)")).toBe("打开（Plan）。Page:Plan, Plan, the plan");
    for (const id of [` ${PROPOSAL}`, ` \`${PROPOSAL}\``, ` (ID: ${PROPOSAL})`, ` (proposal ${PROPOSAL})`]) expect(words(`The proposal${id} waits`)).toBe("The proposal waits");
  });

  it("says 'the proposal' where its id is all the sentence has", () => {
    expect(words(`I made ${PROPOSAL} and \`${PROPOSAL}\`.`)).toBe("I made the proposal and the proposal.");
    expect(words(`Proposal ${PROPOSAL}: a page`)).toBe("Proposal: a page");
  });

  it("shows links and ids inside bold, and bold inside a link's words as plain", () => {
    expect(shown("**[Plan](fw-page:p_1)** and **see p_1**").html).toBe(`<strong>${link("p_1", "Plan")}</strong> and <strong>see ${link("p_1", "Plan")}</strong>`);
    expect(shown("[**Plan**](fw-page:p_1)").html).toBe(link("p_1", "Plan"));
  });
});

describe("negative", () => {
  it("renders nothing else: other addresses, images, HTML, headings and code stay as text", () => {
    for (const text of ["[x](https://x.test)", "![x](https://x.test/a.png)", "<img src=x onerror=alert(1)>", "[x](javascript:alert(1))", "# Heading", "~~one~~", "_one_", "`**kept**`", "a `code` b", "```\nf(**x**)\np_1\n```", "```\nnever closed **x**"]) {
      const { container } = render(<p>{answerText(text, { titleOf: () => undefined, pageHref: (id) => id, open: () => {} })}</p>);
      expect(container.firstElementChild!.childElementCount).toBe(0);
      expect(container.textContent).toBe(text);
      cleanup();
    }
  });

  it("leaves a page it doesn't know as written, but not an id that says nothing in brackets", () => {
    expect(words(`Look at ${UNKNOWN}.`)).toBe(`Look at ${UNKNOWN}.`);
    expect(words(`The old one (${UNKNOWN}) is gone.`)).toBe("The old one is gone.");
    expect(words(`See [${UNKNOWN}](fw-page:${UNKNOWN}).`)).toBe("See page.");
  });

  it("leaves what only looks like an id: a word, a path, an address, a short name", () => {
    for (const text of ["step_1 and map_p_1", "https://x.test/p/p_1", "x.p_1", "(p_total)", "(p_Total2)", "get_total(p_customer_account_id) and get(p_Customer_Account_9)", "(p_customer_account_id)", "[total](p_total)", "pr_20261224 or pr_20261224_notes", `${PROPOSAL}_old`, "pr_1 (pr_2)", "PR_READY", `https://x.test/${PROPOSAL}`]) expect(shown(text).html).toBe(text);
  });

  it("leaves stars that aren't bold", () => {
    for (const text of ["2 ** 3 ** 4", "2**3**4", "2**n** ways", "**n**2 ways", "src/**/a/**/b", "**kwargs, **more", "Exclude **/node_modules/** from it", "Match **.test.ts and src/**", "(a)**(b) + (c)**(d)", "****", "** a **", "***", "**one\ntwo**", "f(**a, **b)"]) expect(shown(text).html).toBe(text);
  });
});

describe("edge cases", () => {
  it("says a title once where the model wrote both, with straight or curly quotes, bold or linked", () => {
    for (const before of ["Bob's Page", "Bob’s Page", "**Bob's Page**", "“Bob’s Page”", "**“Bob's Page”**", `[Bob's Page](fw-page:${BOB})`, `**[That one](fw-page:${BOB})**`]) {
      expect(words(`In ${before} (${BOB}).`)).toBe(`In ${before.replaceAll("**", "").replace(/\[(.*)\]\(.*\)/, "$1")}.`);
    }
    expect(words(`The Floorplan (p_1).`)).toBe("The Floorplan (Plan).");
    expect(words(`In Alice's Page (${BOB}).`)).toBe("In Alice's Page (Bob's Page).");
  });

  it("calls a page with a blank title Untitled, and takes empty text", () => {
    expect(words("See p_blank and (p_blank)")).toBe("See Untitled and (Untitled)");
    expect(answerText("", { titleOf: () => undefined, pageHref: (id) => id, open: () => {} })).toEqual([]);
    expect(words(`(${PROPOSAL})`)).toBe("");
  });

  it("shows several ids in one bracket, and bold beside letters that have no spaces between words", () => {
    expect(words("They are (p_1, p_blank).")).toBe("They are (Plan, Untitled).");
    expect(shown("这是**重点**内容").html).toBe("这是<strong>重点</strong>内容");
  });

  it("waits for the rest of an id, a link or a mark while the answer is being written, and shows it as it is once done", () => {
    for (const end of ["p_", "p_Hl2U", "`p_Hl", "pr_d9f2790a-91", "fw-page:p_H"]) expect(shown(`Under ${end}`, true).words!.trimEnd()).toBe("Under");
    for (const end of ["(p_", "(`p_Hl", "(pr_d9", "(page p_01", "(id: p_01", "(`fw-pa", "（p_01", "fw-page:"]) expect(shown(`Under ${end}`, true).words!.trimEnd()).toBe("Under");
    for (const end of ["[Plan]", "[Plan](", "[Plan](p_1", "[Plan](fw-pa", "[Plan](fw-page:p_"]) expect(shown(`See ${end}`, true).words).toBe("See ");
    expect(shown("See [x](https://x", true).words).toBe("See [x](https://x");
    expect(shown("step_", true).words).toBe("step_");
    expect(shown("Under p_Hl2U").words).toBe("Under p_Hl2U");
  });

  it("is bold from its first mark while it is being written, and never shows a mark on the way", () => {
    const whole = "A **big plan** here";
    for (let i = 0; i <= whole.length; i++) {
      const { words: so, html } = shown(whole.slice(0, i), true);
      expect(so).not.toContain("*");
      if (i > 4 && i < 15) expect(html).toContain("<strong>");
    }
    for (const text of ["2 ** 3", "Use `**` for powers of", "src/**/*.ts matches", "one **two** three"]) expect(shown(text, true).words).toBe(text.replace(/\*\*two\*\*/, "two"));
    expect(shown("Use `**` for **big", true).words).toBe("Use `**` for big");
    expect(shown("**done** and\nmore", true).html).toBe("<strong>done</strong> and\nmore");
  });

  it("stays quick with a very long answer of marks and brackets", () => {
    for (const bit of ["**a ", "*p_1 ", "**(p_1)", "p_1 ", "```", "[a",  "(p_", "`p_", "**", "[a](", "pr_d9f2790a "]) {
      const from = performance.now();
      const text = bit.repeat(40_000);
      answerText(text, { titleOf: (id) => TITLES[id], pageHref: (id) => id, open: () => {}, writing: true });
      expect(performance.now() - from).toBeLessThan(2_000);
    }
  });
});

describe("a proposal's id, with its card shown below", () => {
  const OTHER = PROPOSAL.replace("d9f2", "0000");
  const said = (text: string) => {
    const { container } = render(<p>{answerText(text, { titleOf: () => undefined, pageHref: (id) => id, open: () => {}, hasCard: (id) => id === PROPOSAL })}</p>);
    return container.firstElementChild!.innerHTML;
  };

  it("positive: reads as the card below, as in the two answers seen on staging", () => {
    expect(said(`The change is proposed as **${PROPOSAL}** on the page.`)).toBe("The change is proposed as <strong>the card below</strong> on the page.");
    expect(said(`The proposal is **${PROPOSAL}**; please review and accept it.`)).toBe("The proposal is <strong>the card below</strong>; please review and accept it.");
    expect(said(`I made \`${PROPOSAL.toUpperCase().replace("PR_", "pr_")}\`.`)).toBe("I made the card below.");
  });

  it("positive: isn't called an ID where the words before it do", () => {
    expect(said(`The proposal ID is ${PROPOSAL}.`)).toBe("The proposal is the card below.");
    expect(said(`Made. Proposal ID: **${PROPOSAL}**`)).toBe("Made. Proposal: <strong>the card below</strong>");
    expect(said(`Proposal id:\`${PROPOSAL}\` and proposal ID is: ${PROPOSAL}`)).toBe("Proposal:the card below and proposal is: the card below");
  });

  it("negative: a proposal with no card here stays 'the proposal', and words about other ids stay as written", () => {
    expect(said(`As I said in ${OTHER}.`)).toBe("As I said in the proposal.");
    expect(said("The proposal ID is 42, and the page ID is 7.")).toBe("The proposal ID is 42, and the page ID is 7.");
    expect(said(`The counterproposal ID is ${PROPOSAL}`)).toBe("The counterproposal ID is the card below");
    expect(said(`\`\`\`\nproposal ID: ${PROPOSAL}\n\`\`\``)).toContain(PROPOSAL);
  });

  it("edge cases: said once after the word 'proposal', bold or not, and bold with more in it stays whole", () => {
    expect(said(`The proposal **${PROPOSAL}** waits`)).toBe("The proposal waits");
    expect(said(`**proposal ${PROPOSAL}** waits`)).toBe("<strong>proposal</strong> waits");
    expect(said(`The proposal **see ${PROPOSAL}** waits`)).toBe("The proposal <strong>see the card below</strong> waits");
    expect(said(PROPOSAL)).toBe("the card below");
    expect(said(`${PROPOSAL} proposal ID: ${PROPOSAL}`)).toBe("the card below proposal: the card below");
  });
});

describe("ids written with unusual spaces", () => {
  const said = (text: string, writing = false) => {
    const { container } = render(<p>{answerText(text, { titleOf: (id) => TITLES[id], pageHref: (id) => id, open: () => {}, hasCard: (id) => id === PROPOSAL, writing })}</p>);
    return container.firstElementChild!.textContent;
  };
  const SPACES = [" ", "\t", "\u00a0", "\u202f", "\u2009", "\u3000"];

  it("positive: the answer seen on staging, with a narrow space after ID, loses the whole bracket", () => {
    expect(said(`Check the proposal (ID\u202f${PROPOSAL}) and apply it if it looks right.`)).toBe("Check the proposal and apply it if it looks right.");
    for (const s of SPACES) {
      const at = JSON.stringify(s);
      expect(said(`The change${s}(proposal${s}ID:${s}${PROPOSAL}) waits`), at).toBe("The change waits");
      expect(said(`The proposal${s}${PROPOSAL} waits`), at).toBe("The proposal waits");
      expect(said(`The proposal${s}ID${s}is${s}${PROPOSAL}`), at).toBe(`The proposal${s}is${s}the card below`.replace(/[\u202f\u2009]/g, " "));
      expect(said(`Open it (page${s}ID${s}p_1)`), at).toBe("Open it (Plan)");
    }
  });

  it("positive: with more in the brackets, only the word ID goes", () => {
    for (const label of ["ID ", "ID: ", "id:", "ID\u202f"]) expect(said(`Check it (${label}${PROPOSAL}, below).`), label).toBe("Check it (the card below, below).");
  });

  it("positive: 'proposal ID' with nothing between is said once, as 'the proposal' is", () => {
    for (const s of SPACES) {
      expect(said(`The proposal${s}ID${s}${PROPOSAL} waits`)).toBe("The proposal waits");
      expect(said(`Check it (proposal${s}ID${s}**${PROPOSAL}**, below).`)).toBe("Check it (proposal, below).");
    }
  });

  it("negative: ID stays where it isn't about a proposal, and a line's end is no space", () => {
    for (const text of [`Text\n(${PROPOSAL})`, `Text (ID\n${PROPOSAL})`]) expect(said(text), text).toContain("\n");
    expect(said("Its number (ID 42) and (ID\u202f42).")).toBe("Its number (ID 42) and (ID 42).");
    expect(said(`A grid ${PROPOSAL}`)).toBe("A grid the card below");
    expect(said(`(grid ${PROPOSAL}, x)`)).toBe("(grid the card below, x)");
    expect(said(`The proposal\n${PROPOSAL}`)).toBe("The proposal\nthe card below");
  });

  it("edge case: nothing of the bracket shows while its id is being written", () => {
    const whole = `Check the proposal (ID\u202f${PROPOSAL})`;
    for (let i = whole.indexOf("pr_") + 3; i <= whole.length; i++) expect(said(whole.slice(0, i), true)!.trimEnd(), String(i)).toBe("Check the proposal");
  });
});

describe("narrow spaces (seen on staging: the total income is5,628,000)", () => {
  const NARROW = ["\u202f", "\u2009", "\u200a", "\u2006", "\u2007", "\u2008"];

  it("positive: are as wide as any other between words, before a number and beside bold and links", () => {
    for (const s of NARROW) {
      const at = JSON.stringify(s);
      expect(words(`The total${s}income is${s}5,628,000.`), at).toBe("The total income is 5,628,000.");
      expect(shown(`It is${s}**5,628,000**${s}in **all${s}of** [the${s}plan](fw-page:p_1)`).html, at).toBe(`It is <strong>5,628,000</strong> in <strong>all of</strong> ${link("p_1", "the plan")}`);
    }
  });

  it("positive: after a number or before a mark, the line doesn't break there", () => {
    for (const s of NARROW) expect(words(`5${s}km, 25${s}%, now${s}! «${s}so${s}»`), JSON.stringify(s)).toBe("5\u00a0km, 25\u00a0%, now\u00a0! « so\u00a0»");
  });

  it("negative: stay inside a number and in code, and other spaces stay as they are", () => {
    for (const text of ["5\u202f628\u202f000", "`a\u202fb`", "```\na\u202fb\n```", "a\u00a0b\u3000c  d\n e"]) expect(words(text), JSON.stringify(text)).toBe(text);
  });

  it("edge cases: at either end, alone, in a run, across lines, while written, and in a page's title said twice", () => {
    expect(words("\u202fa\u202f")).toBe(" a ");
    expect([words("\u202f"), words(""), words("a\u202f\u2009b"), words("a\n\u202fb"), words("🏠\u202f首")]).toEqual([" ", "", "a  b", "a\n b", "🏠 首"]);
    // The next digit may still come: what is shown then is the number whole.
    expect([shown("It is\u202f5\u202f", true).words, shown("It is\u202f5\u202f6", true).words]).toEqual(["It is 5\u00a0", "It is 5\u202f6"]);
    const { container } = render(<p>{answerText("I read Q1\u202fplan (p_q)", { titleOf: () => "Q1\u202fplan", pageHref: (id) => id, open: () => {} })}</p>);
    expect(container.textContent).toBe("I read Q1\u00a0plan");
    const from = performance.now();
    for (const piece of ["\u202f", "a\u202f", "`\u202f", "```\u202f"]) words(piece.repeat(20_000));
    expect(performance.now() - from).toBeLessThan(3_000);
  });
});

describe("a page that is only proposed, as the model names it (decision 0174)", () => {
  const said = (text: string, cards = 2, writing = false) => {
    const { container } = render(<p>{answerText(text, { titleOf: (id) => TITLES[id], pageHref: (id) => `/p/${id}`, open: () => {}, hasCard: (id) => Number(/^pr_(\d+)$/.exec(id)?.[1] ?? 99) <= cards, writing })}</p>);
    return container.firstElementChild!.innerHTML;
  };
  it("positive: isn't a link, by its card's id or its title, and its short id isn't said", () => {
    expect(said("I proposed [LLMs](fw-page:pr_1), [How LLMs work](fw-page:How LLMs work) and **[Uses](fw-page:LLMs)**.")).toBe("I proposed LLMs, How LLMs work and <strong>Uses</strong>.");
    expect(said("LLMs (parent id `pr_1`) and LLMs (pr_2).")).toBe("LLMs (parent id the card below) and LLMs.");
    expect(said("[pr_1](fw-page:pr_1) waits")).toBe("the card below waits");
  });
  it("negative: a page that is there still is one, and a short name with no card stays as written", () => {
    expect(said("[Plan](fw-page:p_1)")).toBe('<a href="/p/p_1">Plan</a>');
    // An imported page's id has no underscore.
    expect(said("[Notes](fw-page:pngYff8HG5bbhMm9UvXODV1)")).toBe('<a href="/p/pngYff8HG5bbhMm9UvXODV1">Notes</a>');
    expect(said("See proposal **pr_7** there")).toBe("See proposal <strong>pr_7</strong> there");
    expect(said("See pr_3 (pr_3) and `pr_1` in xpr_1", 0)).toBe("See pr_3 (pr_3) and `pr_1` in xpr_1");
  });
  it("edge case: while it is written, nothing of the link shows, and marks in a label are only text", () => {
    for (const cut of ["(", "(fw-page:", "(fw-page:How LLMs", "(fw-page:pr_"]) expect(said(`I proposed [LLMs]${cut}`, 2, true), cut).toBe("I proposed ");
    expect(said("[<b>x</b>](fw-page:javascript:alert)")).toBe("&lt;b&gt;x&lt;/b&gt;");
    expect(said("[Uses (old)](fw-page:Uses (old)), then")).toBe("Uses (old), then");
    // Never closed, it doesn't hide what follows.
    expect(said(`[a](fw-page:p_1 ${"word ".repeat(50)}`, 2, true)).toContain("word word");
  });
});

/** What only the model knows, left out of its words (decision 0188). */
describe("an answer without tool names and ids", () => {
  const PAGE = "p_69wTH7g-rhFSidKBMZ5Mbf";
  const said = (text: string, writing = false, asked?: string) => {
    const { container } = render(<p>{answerText(text, { ...(asked === undefined ? {} : { asked }), titleOf: (id) => (id === PAGE ? "Customers" : TITLES[id]), pageHref: (id) => id, open: () => {}, hasCard: (id) => id === PROPOSAL || id === "pr_1", writing })}</p>);
    return container.firstElementChild!.textContent;
  };
  const odd = (id: string, hyphen: string) => id.replaceAll("-", hyphen);

  it("positive: an id written with other hyphens is known all the same", () => {
    for (const h of ["\u2010", "\u2011", "\u2012", "\u2013", "\u2212"]) {
      expect(said(`The change is ${odd(PROPOSAL, h)}.`), h).toBe("The change is the card below.");
      expect(said(`It is in ${odd(PAGE, h)}.`), h).toBe("It is in Customers.");
    }
  });

  it("positive: a card's id isn't called one", () => {
    for (const [text, shown] of [
      ["The new page id is pr_1.", "The new page is the card below."],
      ["I proposed a page with ID pr_1.", "I proposed a page."],
      ["It is proposed under the ID pr_1.", "It is proposed."],
      ["The new page goes under database ID pr_1.", "The new page goes under the card below."],
      ["It's page ID pr_1 now.", "It's the card below now."],
      ["The proposal ID for the database is pr_1.", "The proposal for the database is the card below."],
      ["The proposed ID is pr_1.", "The proposal is the card below."],
      ["Its ID is `pr_1`.", "It is the card below."],
      ["The new row has id pr_1.", "The new row is the card below."],
      ["The change is proposed as ID pr_1.", "The change is proposed as the card below."],
      ["The change is proposed as page pr_1.", "The change is proposed as the card below."],
      ["- buy cake \u2013 id pr_1", "- buy cake"],
      ["Page ID: **pr_1**", "Page: the card below"],
      ["Look for the proposed database ID pr_1 there.", "Look for the proposed database there."],
      [`It has an ID of ${PROPOSAL}.`, "It has the card below."],
    ] as const)
      expect(said(text), text).toBe(shown);
  });

  it("positive: nor is one whose card is under another answer", () => {
    expect(said(`The page ID is ${PROPOSAL.replace("d9f2", "0000")}.`)).toBe("The page is the proposal.");
  });

  it("positive: a page named just before its id is named once, with or without the word for what it is", () => {
    for (const before of ["Customers", "the Customers database", "the Customers page"]) expect(said(`It is in ${before} (${PAGE}).`), before).toBe(`It is in ${before}.`);
    expect(said(`It is in the database (${PAGE}).`)).toBe("It is in the database (Customers).");
  });

  it("positive: a tool said in passing goes", () => {
    for (const [text, shown] of [
      ["Dana has 5 tasks (get_rows).", "Dana has 5 tasks."],
      ["Dana has 5 tasks (via `search` and `get_rows`).", "Dana has 5 tasks."],
      ["I read it using get_rows, get_page and search.", "I read it."],
      ["I drew it with add_calendar and `public_holidays`.", "I drew it."],
      ["I counted using **get_rows** here (**get_rows**).", "I counted here."],
      ["I checked using get_rows, search found nothing.", "I checked, search found nothing."],
      ["I counted with get_rows and search for Ann.", "I counted and search for Ann."],
      ["I read it using `get_rows` and `get_database`, then added.", "I read it, then added."],
      ["It adds up to 403 using the `summarize_rows` tool.", "It adds up to 403."],
      ["I read it (get_database, get_rows, and search) first.", "I read it first."],
      ["I counted them by calling get_rows, then added.", "I counted them, then added."],
    ] as const)
      expect(said(text), text).toBe(shown);
  });

  it("negative: other words, other names and ids of no card stay", () => {
    for (const text of ["I found it with search and care.", "Results (search) are below.", "Write it using get_rows_now.", "Rows (my_tool).", "The row ID is 42.", "Its ID is pr_9.", "The page id is a code.", "It was sold as page three.", "1990\u20132000", "A co\u2011op"])
      expect(said(text), text).toBe(text);
  });

  it("negative: a tool stays where the person asked about tools, as their own AI app has the same ones", () => {
    const text = "Your app can read rows using get_rows.";
    for (const asked of ["What can my AI app do over MCP?", "Which tools are there?", "What does get_rows do?"]) expect(said(text, false, asked), asked).toBe(text);
    expect(said(text, false, "How many rows are there?")).toBe("Your app can read rows.");
  });

  it("edge case: a dollar sign in the words around an id is only that", () => {
    expect(said("The proposal ID for the $3 and $& table is pr_1.")).toBe("The proposal for the $3 and $& table is the card below.");
  });

  it("negative: code stays as written", () => {
    const code = "```\nrows = get(x) using get_rows (get_rows)\nid is pr_1\n```";
    expect(said(code)).toContain("using get_rows (get_rows)\nid is pr_1");
  });

  it("negative: code in a line and a page's title stay as written, and two ids both stay said", () => {
    expect(said("Run `sync (get_rows)` first, using get_rows.")).toContain("sync (get_rows)");
    expect(said("Type `page with id pr_1` here.")).toContain("page with id");
    expect(said("See [Counting using get_rows](fw-page:p_unknown9).")).toContain("Counting using get_rows");
    expect(said("I made pages with ID pr_1 and pr_1.")).toMatch(/with .*and the card below/);
  });

  it("edge cases: nothing, an unclosed block, and an id that is cut or runs on", () => {
    expect(said("")).toBe("");
    expect(said("```\n(get_rows)")).toContain("(get_rows)");
    expect(said(`See ${odd(PAGE, "\u2011")}x.`)).not.toContain("Customers");
  });

  it("edge case: no part of an id with other hyphens shows while it is being written", () => {
    const whole = `The change is ${odd(PROPOSAL, "\u2011")}`;
    for (let i = whole.indexOf("pr_") + 4; i < whole.length; i++) expect(said(whole.slice(0, i), true), String(i)).not.toMatch(/pr_|[0-9a-f]{4}/);
  });

  it("edge case: stays quick with a very long answer", () => {
    const at = performance.now();
    said(`${"the page id for ".repeat(3_000)}${" with id".repeat(3_000)}${"(get_rows, ".repeat(3_000)}`);
    said(`${"p_a-".repeat(25_000)}!`, true);
    expect(performance.now() - at).toBeLessThan(2_000);
  });
});

/** Models mark names with one star, too, and start a list's lines with one (decision 0194). */
describe("italics and lists of stars", () => {
  it("positive: shows a name between single stars in italics", () => {
    expect(shown("Added to the *Customers* database.").html).toBe("Added to the <em>Customers</em> database.");
    expect(shown("Press *Apply*, then see *Bob's Page*.").html).toBe("Press <em>Apply</em>, then see <em>Bob's Page</em>.");
    expect(shown("**Two** and *three*").html).toBe("<strong>Two</strong> and <em>three</em>");
  });

  it("positive: shows pages by title inside italics, and leaves out a proposal's id", () => {
    expect(shown("See *[Plan](fw-page:p_1)* and *p_1*.").html).toBe(`See <em>${link("p_1", "Plan")}</em> and <em>${link("p_1", "Plan")}</em>.`);
    expect(words(`The proposal *${PROPOSAL}* waits`)).toBe("The proposal waits");
    expect(shown("[*Plan*](fw-page:p_1) and [2 * 3](fw-page:p_1)").html).toBe(`${link("p_1", "Plan")} and ${link("p_1", "2 * 3")}`);
  });

  it("positive: starts a list's lines with dashes, also those inside another", () => {
    expect(shown("Two:\n* One\n   * *Inner*\n* Two").html).toBe("Two:\n- One\n   - <em>Inner</em>\n- Two");
  });

  it("negative: leaves stars that aren't italics", () => {
    for (const text of ["2 * 3 * 4", "2*3*4", "a*b* c", "*n*2 ways", "*.ts and *.js", "src/*/a/*", "*/5 * * * *", "Price* and cost*", "f(*args, *more)", "SELECT * FROM t", "*one\ntwo*", "x = *p, *q", "\\*not\\*", "* a*b", "Use COUNT(*) for rows and COUNT(*) again", "Items marked (*) are late; (*) means estimated", "Type \"*\" for any and \"*\" for all", "“*” or “*”", "Growth was 10%*, up from 8%*.", "5 €*, 6 €*", "Café*, Renée* and Zoë*", "价格*，成本*。", "*.TS, *.JS*", "* * * * *", "* * *"]) {
      expect(shown(text).html, text).toBe(text.replace(/^\* a/, "- a"));
      cleanup();
    }
  });

  it("negative: leaves stars in code, in a line or a block", () => {
    for (const text of ["Use `*` or `*a*` here", "```\n* one\n*two*\n```", "```\n* one"]) {
      expect(shown(text).html, text).toBe(text);
      cleanup();
    }
    expect(shown("*the `a*b` one*").html).toBe("<em>the `a*b` one</em>");
    expect(shown("*the rows of `a*b`*.").html).toBe("<em>the rows of `a*b`</em>.");
  });

  it("edge case: italic from its first mark while it is being written, and no star shows on the way", () => {
    const whole = "In *big plan* here\n* one";
    for (let i = 0; i <= whole.length; i++) {
      const { words: so, html } = shown(whole.slice(0, i), true);
      expect(so, String(i)).not.toContain("*");
      if (i > 4 && i < 14) expect(html, String(i)).toContain("<em>");
      cleanup();
    }
    for (const text of ["2 * 3", "Price* is", "Use `*` for all", "*.ts matches"]) {
      expect(shown(text, true).words).toBe(text);
      cleanup();
    }
  });

  it("edge case: no star shows on the way in answers of many kinds, and none is added after italics that are done", () => {
    for (const whole of ["*Done!*, next we go", "See *“Plan”*, then *Total %*; next", "这是*重点*内容，再看", "*Pages used: the rows of `Tasks`, `Costs` too.* Done", "**The *big* one** is **the *last***", "(*optional*) and *Plan*'s rows", "* **One** is *it*\n* Two"]) {
      for (let i = 0; i <= whole.length; i++) {
        expect(shown(whole.slice(0, i), true).words, JSON.stringify(whole.slice(0, i))).not.toContain("*");
        cleanup();
      }
    }
  });

  it("edge case: a star that stands for itself stays, and a block of code is as written, while it is being written", () => {
    for (const text of ["Use COUNT(*) for rows", "```\nint *p", "```\nf(**kw", "```\n* one"]) {
      expect(shown(text, true).words).toBe(text);
      cleanup();
    }
  });

  it("edge case: what follows stars that aren't italics is still read, and a third star isn't lost", () => {
    expect(shown("a*[Plan](fw-page:p_1)*").html).toBe(`a*${link("p_1", "Plan")}*`);
    expect(shown("*a** b").html).toBe("*a** b");
    expect(shown("**The *big***").html).toBe("<strong>The <em>big</em></strong>");
    // Italics hold no bold: only the bold is closed for now.
    expect(shown("*a **b", true).html).toBe("*a <strong>b</strong>");
  });

  it("edge case: ids and tools between single stars are left out as those in bold are", () => {
    const said = (text: string) => render(<p>{answerText(text, { titleOf: () => undefined, pageHref: (id) => id, open: () => {}, hasCard: () => true })}</p>).container.textContent;
    expect(said("I made a page with ID *pr_1* for you.")).toBe("I made a page for you.");
    expect(said("I counted them using *get_rows*.")).toBe("I counted them.");
  });

  it("edge case: italics inside bold, beside letters with no spaces between words, and a star alone at a line's start", () => {
    expect(shown("**The *big* one**").html).toBe("<strong>The <em>big</em> one</strong>");
    expect(shown("这是*重点*内容").html).toBe("这是<em>重点</em>内容");
    for (const text of ["*", "*\n", "* ", "a\n*"]) {
      expect(shown(text).html).toBe(text);
      cleanup();
    }
  });

  it("edge case: stays quick with a very long answer of stars", () => {
    const at = performance.now();
    for (const bit of ["*a ", "*a", "* a\n", "*`a", "*`a*` ", "* ", "\n *"]) answerText(bit.repeat(30_000), { titleOf: () => undefined, pageHref: (id) => id, open: () => {}, writing: true });
    answerText(`*${"a".repeat(100_000)}`, { titleOf: () => undefined, pageHref: (id) => id, open: () => {} });
    expect(performance.now() - at).toBeLessThan(2_000);
  });
});
