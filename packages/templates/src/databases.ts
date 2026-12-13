import type { Template } from "./types.ts";

/**
 * The five templates that hold databases, with views. Between them they show a two-way relation (projects and their
 * tasks), a rollup (each project's count of tasks) and formulas (days left, overdue, days since contact). Written
 * in-house (CLAUDE.md, "Fixtures are written in-house").
 */

const status = [
  { key: "todo", name: "To do" },
  { key: "doing", name: "In progress" },
  { key: "done", name: "Done" },
];

export const projectTracker: Template = {
  id: "project-tracker",
  name: "Project tracker",
  description: "Projects and their tasks, linked both ways, with each project's tasks counted.",
  page: {
    kind: "page",
    key: "tracker",
    title: "Project tracker",
    body: [
      { type: "callout", icon: "🗂️", text: ["Each project lists its tasks, and each task names its project. Open a project to see its tasks; add a task from either side."] },
      { type: "pageLink", page: "projects" },
      { type: "pageLink", page: "tasks" },
      { type: "heading", level: 2, text: ["How to use it"] },
      {
        type: "bullets",
        items: [
          ["Add a project, give it a lead and a target date: ", { bold: "Days left" }, " counts down to it."],
          ["Add tasks and link each to its project: ", { bold: "Number of tasks" }, " counts them."],
          ["A task past its due date and not in ", { bold: "Done" }, " shows as ", { bold: "Overdue" }, "."],
        ],
      },
    ],
    children: [
      {
        kind: "database",
        key: "projects",
        title: "Projects",
        properties: [
          { key: "status", name: "Status", type: "select", options: [{ key: "planned", name: "Planned" }, { key: "active", name: "In progress" }, { key: "shipped", name: "Done" }] },
          { key: "lead", name: "Lead", type: "person" },
          { key: "start", name: "Start", type: "date" },
          { key: "target", name: "Target date", type: "date" },
          { key: "tasks", name: "Tasks", type: "relation", database: "tasks", backlink: "project" },
          { key: "count", name: "Number of tasks", type: "rollup", relation: "tasks", target: "title", aggregate: "count" },
          { key: "left", name: "Days left", type: "formula", formula: 'IF(ISBLANK([Target date]), "", DAYS([Target date], TODAY()))' },
        ],
        views: [
          { name: "All projects", type: "table", sorts: [{ property: "target", direction: "asc" }] },
          { name: "By status", type: "board", groupBy: "status" },
        ],
        rows: [
          { key: "site", title: "New website", cells: { status: { option: "active" }, lead: { person: "me" }, start: { day: -14 }, target: { day: 30 } } },
          { key: "survey", title: "Customer survey", cells: { status: { option: "planned" }, lead: { person: "me" }, start: { day: 7 }, target: { day: 45 } } },
        ],
      },
      {
        kind: "database",
        key: "tasks",
        title: "Tasks",
        properties: [
          { key: "status", name: "Status", type: "select", options: status },
          { key: "owner", name: "Owner", type: "person" },
          { key: "due", name: "Due", type: "date" },
          { key: "project", name: "Project", type: "relation", database: "projects", backlink: "tasks" },
          { key: "overdue", name: "Overdue", type: "formula", formula: 'AND([Status] <> "Done", NOT(ISBLANK([Due])), [Due] < TODAY())' },
        ],
        views: [
          { name: "Board", type: "board", groupBy: "status" },
          { name: "By due date", type: "table", sorts: [{ property: "due", direction: "asc" }] },
        ],
        rows: [
          { key: "pages", title: "List the pages the site needs", cells: { status: { option: "done" }, owner: { person: "me" }, due: { day: -7 } }, links: { project: ["site"] } },
          { key: "copy", title: "Write the home page", cells: { status: { option: "doing" }, owner: { person: "me" }, due: { day: 3 } }, links: { project: ["site"] } },
          { key: "launch", title: "Plan the launch", cells: { status: { option: "todo" }, due: { day: 25 } }, links: { project: ["site"] } },
          { key: "questions", title: "Draft the survey's questions", cells: { status: { option: "todo" }, owner: { person: "me" }, due: { day: 14 } }, links: { project: ["survey"] } },
        ],
      },
    ],
  },
};

export const taskBoard: Template = {
  id: "task-board",
  name: "Task board",
  description: "Cards that move from To do to Done, with owners, priorities and due dates.",
  page: {
    kind: "database",
    key: "board",
    title: "Task board",
    properties: [
      { key: "status", name: "Status", type: "select", options: status },
      { key: "priority", name: "Priority", type: "select", options: [{ key: "high", name: "High" }, { key: "medium", name: "Medium" }, { key: "low", name: "Low" }] },
      { key: "owner", name: "Owner", type: "person" },
      { key: "due", name: "Due", type: "date" },
      { key: "estimate", name: "Estimate (hours)", type: "number" },
    ],
    views: [
      { name: "Board", type: "board", groupBy: "status" },
      { name: "By priority", type: "board", groupBy: "priority" },
      { name: "All tasks", type: "table", sorts: [{ property: "due", direction: "asc" }] },
    ],
    rows: [
      {
        key: "first",
        title: "Drag me to In progress",
        cells: { status: { option: "todo" }, priority: { option: "medium" }, owner: { person: "me" }, due: { day: 1 }, estimate: 1 },
        body: [{ type: "paragraph", text: ["A card is a page: open it to write details, a checklist or notes."] }, { type: "todo", text: ["Try ticking this off"] }],
      },
      { key: "second", title: "Add a task of your own", cells: { status: { option: "todo" }, priority: { option: "high" }, due: { day: 2 }, estimate: 2 } },
      { key: "third", title: "Invite a teammate", cells: { status: { option: "doing" }, priority: { option: "low" }, owner: { person: "me" } } },
      { key: "fourth", title: "Look around the workspace", cells: { status: { option: "done" }, priority: { option: "low" }, owner: { person: "me" }, due: { day: 0 } } },
    ],
  },
};

export const decisionLog: Template = {
  id: "decision-log",
  name: "Decision log",
  description: "Each decision, who made it, when, and why, so nobody has to remember.",
  page: {
    kind: "database",
    key: "decisions",
    title: "Decision log",
    properties: [
      { key: "status", name: "Status", type: "select", options: [{ key: "proposed", name: "Proposed" }, { key: "decided", name: "Decided" }, { key: "replaced", name: "Replaced" }] },
      { key: "decided", name: "Decided on", type: "date" },
      { key: "owner", name: "Decided by", type: "person" },
      { key: "area", name: "Area", type: "multiSelect", options: [{ key: "product", name: "Product" }, { key: "process", name: "Process" }, { key: "people", name: "People" }, { key: "tools", name: "Tools" }] },
      { key: "summary", name: "In one line", type: "text" },
    ],
    views: [
      { name: "Newest first", type: "table", sorts: [{ property: "decided", direction: "desc" }] },
      { name: "By status", type: "board", groupBy: "status" },
    ],
    rows: [
      {
        key: "example",
        title: "Keep meeting notes in the workspace",
        cells: { status: { option: "decided" }, decided: { day: 0 }, owner: { person: "me" }, area: { options: ["process", "tools"] }, summary: "One place to find what was said and decided." },
        body: [
          { type: "heading", level: 2, text: ["Context"] },
          { type: "paragraph", text: ["What was happening that made a decision necessary."] },
          { type: "heading", level: 2, text: ["Options considered"] },
          { type: "bullets", items: [["Each option, with what it would cost and give"]] },
          { type: "heading", level: 2, text: ["Decision"] },
          { type: "paragraph", text: ["What was chosen and why."] },
          { type: "heading", level: 2, text: ["Consequences"] },
          { type: "paragraph", text: ["What changes now, and what to watch for."] },
        ],
      },
    ],
  },
};

export const customerList: Template = {
  id: "customer-list",
  name: "Customer list",
  description: "Customers, where each one stands, and how long since you last spoke.",
  page: {
    kind: "database",
    key: "customers",
    title: "Customer list",
    properties: [
      { key: "stage", name: "Stage", type: "select", options: [{ key: "lead", name: "Lead" }, { key: "talking", name: "Talking" }, { key: "customer", name: "Customer" }, { key: "lost", name: "Lost" }] },
      { key: "contact", name: "Contact", type: "text" },
      { key: "site", name: "Website", type: "url" },
      { key: "owner", name: "Account owner", type: "person" },
      { key: "value", name: "Yearly value", type: "number", format: "currency" },
      { key: "last", name: "Last contact", type: "date" },
      { key: "since", name: "Days since contact", type: "formula", formula: 'IF(ISBLANK([Last contact]), "", DAYS(TODAY(), [Last contact]))' },
    ],
    views: [
      { name: "All customers", type: "table", sorts: [{ property: "title", direction: "asc" }] },
      { name: "Pipeline", type: "board", groupBy: "stage" },
    ],
    rows: [
      { key: "a", title: "Example Company", cells: { stage: { option: "customer" }, contact: "Sam, head of operations", site: "https://example.com", owner: { person: "me" }, value: 1200, last: { day: -10 } } },
      { key: "b", title: "Sample Studio", cells: { stage: { option: "talking" }, contact: "Alex, founder", site: "https://example.org", owner: { person: "me" }, last: { day: -3 } } },
      { key: "c", title: "Demo Partners", cells: { stage: { option: "lead" }, site: "https://example.net" } },
    ],
  },
};

export const contentCalendar: Template = {
  id: "content-calendar",
  name: "Content calendar",
  description: "Posts, articles and newsletters, from idea to published, with dates and channels.",
  page: {
    kind: "database",
    key: "content",
    title: "Content calendar",
    properties: [
      { key: "status", name: "Status", type: "select", options: [{ key: "idea", name: "Idea" }, { key: "writing", name: "Writing" }, { key: "review", name: "In review" }, { key: "published", name: "Published" }] },
      { key: "publish", name: "Publish on", type: "date" },
      { key: "channels", name: "Channels", type: "multiSelect", options: [{ key: "blog", name: "Blog" }, { key: "newsletter", name: "Newsletter" }, { key: "social", name: "Social" }, { key: "video", name: "Video" }] },
      { key: "writer", name: "Writer", type: "person" },
      { key: "link", name: "Link", type: "url" },
    ],
    views: [
      { name: "By status", type: "board", groupBy: "status" },
      { name: "By date", type: "table", sorts: [{ property: "publish", direction: "asc" }] },
    ],
    rows: [
      {
        key: "intro",
        title: "Introducing our team",
        cells: { status: { option: "writing" }, publish: { day: 7 }, channels: { options: ["blog", "social"] }, writer: { person: "me" } },
        body: [
          { type: "heading", level: 2, text: ["Outline"] },
          { type: "bullets", items: [["Who we are"], ["What we're working on"], ["How to reach us"]] },
          { type: "heading", level: 2, text: ["Draft"] },
          { type: "paragraph", text: [""] },
        ],
      },
      { key: "monthly", title: "Monthly newsletter", cells: { status: { option: "idea" }, publish: { day: 21 }, channels: { options: ["newsletter"] } } },
      { key: "howto", title: "How we plan our week", cells: { status: { option: "review" }, publish: { day: 3 }, channels: { options: ["blog"] }, writer: { person: "me" } } },
    ],
  },
};
