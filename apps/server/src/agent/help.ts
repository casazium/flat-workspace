import type { ToolSpec } from "@workspace/ai";
import { PLAN_LIMITS, type PlanLimits } from "@workspace/schema/plans";
import { ToolError } from "./tools.ts";

const GB = 1024 ** 3;
/** From the limits themselves, so that a new price is told as soon as it holds. */
const plan = (p: PlanLimits) =>
  `${p.name}: ${p.monthlyCents === 0 ? "free" : `$${p.monthlyCents / 100} a month`}, ${p.memberCap !== null ? `up to ${p.memberCap} members` : p.fairUseMembers !== null ? `any number of members within a fair use of ${p.fairUseMembers}` : "any number of members"}, ${p.storageBytes / GB} GB of storage, ${p.historyDays} days of history, ${p.managedAi ? "AI managed for you, or your own key or AI service" : "AI with your own key or AI service only"}`;
/** On a phone, where the page list isn't beside the page. */
const PHONE = "On a phone the sidebar opens with “Pages” at the top.";

/**
 * What chat knows of the app itself (decision 0184). Asked how something is done here, a model answers from the apps it
 * was trained on, with buttons this one doesn't have. These are the facts, by topic, given when it asks for them, so
 * that every other request isn't longer for them.
 *
 * Every “label” in curly quotes is one the app shows: help.test.ts looks each up in the client's own code, so one that
 * is renamed there fails here. What people often look for and won't find is said too, or a model fills it in.
 */
export const HELP = {
  pages:
    `New page: “New” beside Pages in the sidebar, then “New page”, “New database” or “From a template”. A page inside a page: the + beside that page in the sidebar. Move one: the … at the top of the page, then “Move”; a database's rows can't be moved out of it. Favorites: the star at the top of the page. ${PHONE} Guests can't make pages at the top of the workspace. There is no drag and drop in the sidebar, no page covers, no way to choose a page's icon or to make templates of your own, and no button that duplicates a page. Chat can't move pages. Deleting pages, getting them back and older versions of them: see deleted_pages_and_older_versions.`,
  private_pages:
    "Private pages are seen only by the person who made them, not even by owners and admins. New one: the + beside “Private” in the sidebar, then “New private page” or “New private database”. To make a page Private or to bring it out: the … at the top of the page, then “Move”. Only a page they made themselves, with nothing inside made by others, can become Private, and it stops being shared then. Guests have none. Any page that isn't Private can be seen and changed by every member: a page can't be limited to some of them.",
  databases:
    "New database: “New” beside Pages in the sidebar, then “New database”, or ask chat for one with its rows. Add a row: “+ New row” under the table. Add a column: the + at the right end of the column names, then its name and type, then “Add property”. Types: Text, Number, Select, Multi-select, Date, Checkbox, Person, Web address, Relation, Rollup and Formula. Formula column: choose the type Formula, “Add property”, write it, such as [Price] * [Quantity], then “Save formula”. Delete a row: the × beside its name, or on a phone open it, then the … at its top and “Move to trash”. Rename a column: click its name and type another. Delete one: click its name, then “Delete property”. Add a choice to a Select: click the column's name, then “Add option”. A row opens as a page of its own, with text. Chat can't add or change columns.",
  views_sorting_and_totals:
    "Sort: “Sort” above the table, then “+ Add a sort”. Filter: “Filter” above it, then “+ Add a filter”; a row must meet all the filters. Both are saved for everyone who uses the view. Another view: “+ Add a view”: a Table or a Board; a board is grouped by a Select column, so the database needs one first. “View settings” renames a view, chooses its columns and deletes it. Total under a column: click the column's name, then choose under “Total”. Width: drag the column's right edge, or click its name for “Wider” and “Narrower”. There is no calendar, list, gallery, timeline, chart or form view, and tables can't be grouped. Chat can draw a month's calendar, or up to twelve, as a table on a page, with notes and the public holidays of the United States; it doesn't show a database's rows. Chat can't sort, filter or make views.",
  sharing:
    "Owners, admins and members can share; guests can't. Everyone in the workspace but guests already sees every page that isn't Private. To share with someone outside: “Share” at the top of the page. Either under “Anyone with the link” press “Make a link”, then “Copy link”: whoever has it can read the page and those inside it without signing in, and change nothing. The link is shown only when it is made: if it is lost, “Replace link” makes a new one, and the old one stops working. Or, for someone to comment or edit, an owner or admin first invites them as a guest, and then “Share” gives that guest the page, with “Can view”, “Can comment” or “Can edit”. “Revoke” ends a link. Owners and admins can turn links off for the workspace in Settings, “Shared links”, and then none can be made. A database's row and a Private page can't be shared. Chat can't do any of this for the person.",
  people_and_roles:
    "Owners and admins invite people: open “Settings” at the foot of the sidebar, then “Members”, “Invite someone”, choose the role, “Make an invite link”, copy it and send it to the person yourself: the app doesn't email it. Each link lets in one person and works for 14 days. Roles: owner, admin, member and guest. Members see and change every page but others' Private ones; guests see only the pages shared with them. On the same screen owners and admins change someone's role or remove them; only owners can do that to an owner, or make someone one. Plans limit the number of members, not of guests. Chat can't invite anyone.",
  import:
    "Open “Settings” at the foot of the sidebar, then “Import”. There: choose who the pages are for (“Just me, to try it” or “The team”), “Next: your files”, “Choose a ZIP or files” or “Choose a folder”, “Upload and read”, look over what was found and any table that needs a decision, then start the import. It reads Markdown, HTML, CSV and TSV files. Word, PDF and Excel files don't become pages: save them as one of those first. “Take this import back” undoes an import for 30 days. Guests can't import.",
  export:
    "Open “Settings” at the foot of the sidebar, then “Export”. Owners and admins: “Export workspace”; members: “Export my Private pages”; where there is one already, the button is “Make a new export”. When it is ready, “Download”, for a day, gives one ZIP, with pages as Markdown and databases as CSV and YAML. There is no export of a single page, and no PDF export or print button.",
  deleted_pages_and_older_versions:
    "Delete a page: the … at the top of the page, then “Move to trash”. Get it back: “Trash” in the sidebar, then “Restore” beside the page: anyone who can change the page can do that. “Delete for good” there is another thing: it can't be undone, and only owners and admins can do it to workspace pages, and each person to their own Private ones. An older version of a page: the … at the top of the page, “History”, pick a version, “Restore this version”, for those who can change the page; a database itself has none, its rows do. How far back it goes depends on the plan: 7 days on Free, 30 on Starter, a year on Team and Business. Undo typing: Ctrl+Z, or Cmd+Z on a Mac. Chat can't delete, restore or undo.",
  writing_images_and_files:
    "Type / on a page for everything that can go in it: headings, lists, “To-do”, “Toggle”, “Quote”, “Callout”, “Code”, “Divider”, “Table”, “Image”, “Upload”, “Link card” and “Link to page”. A photo or file from the computer: “Upload” there, or paste it or drop it on the page, up to 25 MB each. “Image” takes a picture's web address. Bold, italic, underline, strikethrough, code and links: select the text. @ names a person, a page or a date. Comment: select the text, then “Comment”. In a table, each row and column has a button at its edge once the cursor is in it: insert, move, delete, or use the first as a header; “+” at the right and bottom edges adds a column or row, and / in a cell lists the same. Cells can't be merged, and columns can't be made wider by hand. There is no text color, background color, font or alignment, and no math formulas. Chat can't add pictures or files, or comment.",
  reminders_and_notifications:
    "There are no reminders and no alerts of due dates. “Inbox” in the sidebar tells of mentions, replies, and comments on pages the person made. There, “Email me about what I haven't read after 10 minutes” sends them by email too, and where an owner or admin has connected Slack in Settings, “Members”, they can come there. Chat can't remind anyone, send a message or an email, or do something later. A task with a due date can be put in a database, but nobody is told when it is due.",
  search_and_offline:
    "Search: “Search” in the sidebar, or Ctrl+K, Cmd+K on a Mac: titles and the text of pages. Offline: pages kept on the device can be read and changed, and the changes are sent once there is a connection; search then finds titles only, and chat, import, export and history need a connection. Install it as an app: “Install” in the sidebar where the browser offers it; on an iPhone or iPad, the browser's Share button, then Add to Home Screen. It isn't in the app stores. Light and dark follow the device.",
  ai_and_this_chat:
    "This chat reads the pages and databases the person can open (their Private pages too where the AI is managed for the workspace; otherwise only if they turn on “Allow AI on my Private pages”, above the message box or in Settings, “AI”), answers from them, works out totals, and proposes new pages, databases and rows, and changes to text, titles and rows. Nothing changes until the person presses “Apply”. It can't search the web, make or add pictures, send anything, or change columns, views or how things look. You aren't told which AI model you are: who answers is written under the message box, and owners and admins choose it in Settings, “AI”. “Ask AI” on selected text improves, shortens, translates or continues it. Outside AI tools connect in Settings, “Connected AI tools”.",
  settings:
    `“Settings” is at the foot of the sidebar. Everyone: “General” and “This device” (storage, installing, signing out, deleting one's account). Members and up: “AI”, “Import”, “Export” and “Connected AI tools”. Owners and admins too: “Members”, “Billing” and “Shared links”. Only owners change the plan or delete the workspace. Rename the workspace: “General”, owners and admins. The menu on the workspace's name at the top of the sidebar switches between workspaces, and has “New workspace…” where one can be made. ${PHONE}`,
  plans_and_prices: `A price is for the whole workspace, not for each member, and guests are never counted. ${Object.values(PLAN_LIMITS).map(plan).join(". ")}. Owners change the plan in Settings, “Billing”.`,
} as const;

export type HelpTopic = keyof typeof HELP;
const TOPICS = Object.keys(HELP) as HelpTopic[];

export const HELP_TOOL: ToolSpec = {
  name: "app_help",
  description: `Tells how things are done in this app, and what it can't do: its buttons, menus, views and settings. Call it before you answer any question about the app or yourself, such as whether it has something, and when the person asks for what you have no tool for: to sort or filter a table, move, share or delete a page, add a picture, be reminded. Not for how their team does something: search the pages for that. Topics: ${TOPICS.join(", ")}.`,
  schema: { type: "object", properties: { topic: { type: "string", enum: TOPICS, description: "The topic closest to what was asked." } }, required: ["topic"], additionalProperties: false },
};

/** The facts on a topic; one it made up, or left out, gets the list of those there are. */
export function appHelp(topic: unknown): { topic: HelpTopic; facts: string; note: string } {
  const name = typeof topic === "string" ? topic.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  if (!Object.hasOwn(HELP, name)) throw new ToolError("invalid", `there is no such topic: choose one of ${TOPICS.join(", ")}`);
  return {
    topic: name as HelpTopic,
    facts: HELP[name as HelpTopic],
    note: "Answer from these facts only, in the person's language, giving the labels as written here. If what was asked isn't in them, look at another topic; if it is in none, say you don't know of a way.",
  };
}
