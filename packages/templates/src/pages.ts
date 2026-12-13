import type { Template } from "./types.ts";

/** The five templates that are pages only. Written in-house (CLAUDE.md, "Fixtures are written in-house"). */

export const meetingNotes: Template = {
  id: "meeting-notes",
  name: "Meeting notes",
  description: "Agenda, notes, decisions and next steps for one meeting.",
  page: {
    kind: "page",
    key: "notes",
    title: "Meeting notes",
    body: [
      { type: "paragraph", text: [{ bold: "Date: " }, { day: 0 }] },
      { type: "paragraph", text: [{ bold: "Notes by: " }, { me: true }] },
      { type: "paragraph", text: [{ bold: "Attending: " }, "type @ to mention people"] },
      { type: "heading", level: 2, text: ["Agenda"] },
      { type: "numbered", items: [["Updates since last time"], ["Main topic"], ["Anything else"]] },
      { type: "heading", level: 2, text: ["Notes"] },
      { type: "bullets", items: [[""]] },
      { type: "heading", level: 2, text: ["Decisions"] },
      { type: "bullets", items: [["What was decided, and why"]] },
      { type: "heading", level: 2, text: ["Next steps"] },
      { type: "todo", text: ["Who does what, by when"] },
      { type: "todo", text: ["Share these notes with everyone who was invited"] },
    ],
  },
};

export const weeklyPlan: Template = {
  id: "weekly-plan",
  name: "Weekly team plan",
  description: "The week's priorities, who's on what, and what got done.",
  page: {
    kind: "page",
    key: "week",
    title: "Weekly team plan",
    body: [
      { type: "paragraph", text: [{ bold: "Week starting " }, { day: 0 }] },
      { type: "callout", icon: "🎯", text: [{ bold: "This week's focus: " }, "the one thing that matters most"] },
      { type: "heading", level: 2, text: ["Priorities"] },
      { type: "numbered", items: [["First priority"], ["Second priority"], ["Third priority"]] },
      { type: "heading", level: 2, text: ["Who's on what"] },
      {
        type: "table",
        rows: [
          [["Person"], ["Working on"], ["Needs help with"]],
          [[{ me: true }], [""], [""]],
          [[""], [""], [""]],
        ],
      },
      { type: "heading", level: 2, text: ["Days"] },
      { type: "toggle", text: ["Monday"], body: [{ type: "bullets", items: [[""]] }] },
      { type: "toggle", text: ["Tuesday"], body: [{ type: "bullets", items: [[""]] }] },
      { type: "toggle", text: ["Wednesday"], body: [{ type: "bullets", items: [[""]] }] },
      { type: "toggle", text: ["Thursday"], body: [{ type: "bullets", items: [[""]] }] },
      { type: "toggle", text: ["Friday"], body: [{ type: "bullets", items: [[""]] }] },
      { type: "heading", level: 2, text: ["Done this week"] },
      { type: "todo", text: ["Tick things off as they're finished"] },
      { type: "heading", level: 2, text: ["Carried over"] },
      { type: "bullets", items: [["What moves to next week, and why"]] },
    ],
  },
};

export const projectBrief: Template = {
  id: "project-brief",
  name: "Project brief",
  description: "Why a project exists, what it will do, and how you'll know it worked.",
  page: {
    kind: "page",
    key: "brief",
    title: "Project brief",
    body: [
      {
        type: "table",
        rows: [
          [["Owner"], ["Started"], ["Status"]],
          [[{ me: true }], [{ day: 0 }], ["Draft"]],
        ],
      },
      { type: "heading", level: 2, text: ["The problem"] },
      { type: "paragraph", text: ["Who has this problem, how often, and what it costs them today."] },
      { type: "heading", level: 2, text: ["The goal"] },
      { type: "paragraph", text: ["What will be true when this is done. One or two sentences."] },
      { type: "heading", level: 2, text: ["How we'll know it worked"] },
      { type: "bullets", items: [["A measure, where it is now, and where we want it"], ["A date to check it by"]] },
      { type: "heading", level: 2, text: ["In scope"] },
      { type: "bullets", items: [[""]] },
      { type: "heading", level: 2, text: ["Not in scope"] },
      { type: "bullets", items: [["Things people might expect that this won't do"]] },
      { type: "heading", level: 2, text: ["Risks and open questions"] },
      { type: "bullets", items: [[""]] },
      { type: "heading", level: 2, text: ["Milestones"] },
      { type: "todo", text: ["Brief agreed, by ", { day: 7 }] },
      { type: "todo", text: ["First version, by ", { day: 30 }] },
      { type: "todo", text: ["Review results, by ", { day: 60 }] },
    ],
  },
};

export const teamHandbook: Template = {
  id: "team-handbook",
  name: "Team handbook",
  description: "How your team works, with a page for each part.",
  page: {
    kind: "page",
    key: "handbook",
    title: "Team handbook",
    body: [
      { type: "callout", icon: "📘", text: ["Everything a new teammate needs to know about how we work. Keep it short and keep it true: change it when the way we work changes."] },
      { type: "heading", level: 2, text: ["Contents"] },
      { type: "pageLink", page: "about" },
      { type: "pageLink", page: "working" },
      { type: "pageLink", page: "tools" },
      { type: "divider" },
      { type: "paragraph", text: ["Last reviewed ", { day: 0 }, " by ", { me: true }, "."] },
    ],
    children: [
      {
        kind: "page",
        key: "about",
        title: "About the team",
        body: [
          { type: "heading", level: 2, text: ["What we do"] },
          { type: "paragraph", text: ["One paragraph on what the team is for and who it serves."] },
          { type: "heading", level: 2, text: ["Who's who"] },
          {
            type: "table",
            rows: [
              [["Name"], ["Role"], ["Ask them about"]],
              [[{ me: true }], [""], [""]],
            ],
          },
          { type: "heading", level: 2, text: ["What we value"] },
          { type: "bullets", items: [["Something we believe, and what it looks like day to day"]] },
        ],
      },
      {
        kind: "page",
        key: "working",
        title: "How we work",
        body: [
          { type: "heading", level: 2, text: ["Hours and time off"] },
          { type: "paragraph", text: ["When people are expected to be around, and how to tell the team you're away."] },
          { type: "heading", level: 2, text: ["Meetings"] },
          { type: "bullets", items: [["Which meetings we hold, how often, and who comes"], ["Every meeting has notes, kept in the workspace"]] },
          { type: "heading", level: 2, text: ["Making decisions"] },
          { type: "paragraph", text: ["Who decides what, and where decisions are written down."] },
          { type: "heading", level: 2, text: ["Asking for help"] },
          { type: "quote", text: ["There are no silly questions. Ask in the open, so the answer helps the next person too."] },
        ],
      },
      {
        kind: "page",
        key: "tools",
        title: "Tools and accounts",
        body: [
          { type: "paragraph", text: ["The tools we use and what each is for. Never write passwords here."] },
          {
            type: "table",
            rows: [
              [["Tool"], ["What it's for"], ["Who sets up an account"]],
              [["This workspace"], ["Notes, plans and projects"], [{ me: true }]],
              [[""], [""], [""]],
            ],
          },
        ],
      },
    ],
  },
};

export const onboarding: Template = {
  id: "onboarding",
  name: "Onboarding checklist",
  description: "A new teammate's first day, first week and first month.",
  page: {
    kind: "page",
    key: "onboarding",
    title: "Onboarding checklist",
    body: [
      { type: "table", rows: [[["New teammate"], ["Buddy"], ["Start date"]], [["type @ to mention them"], [{ me: true }], [{ day: 0 }]]] },
      { type: "callout", icon: "👋", text: ["Welcome! Work through this list with your buddy. Tick things off as you go."] },
      { type: "heading", level: 2, text: ["Before the first day"] },
      { type: "todo", text: ["Send the invite to this workspace"] },
      { type: "todo", text: ["Set up the accounts they'll need"] },
      { type: "todo", text: ["Plan their first week's meetings"] },
      { type: "heading", level: 2, text: ["First day"] },
      { type: "todo", text: ["Meet the team"] },
      { type: "todo", text: ["Read the team handbook"] },
      { type: "todo", text: ["Sign in to every tool on the list"] },
      { type: "heading", level: 2, text: ["First week, by ", { day: 7 }] },
      { type: "todo", text: ["Meet each teammate one to one"] },
      { type: "todo", text: ["Pick up a first small task"] },
      { type: "todo", text: ["Ask three questions about how we work"] },
      { type: "heading", level: 2, text: ["First month, by ", { day: 30 }] },
      { type: "todo", text: ["Finish a piece of work of their own"] },
      { type: "todo", text: ["Look back with their buddy: what helped, what was missing"] },
      { type: "todo", text: ["Improve this checklist for the next person"] },
    ],
  },
};
