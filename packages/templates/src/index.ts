import { contentCalendar, customerList, decisionLog, projectTracker, taskBoard } from "./databases.ts";
import { meetingNotes, onboarding, projectBrief, teamHandbook, weeklyPlan } from "./pages.ts";
import type { Template } from "./types.ts";

export { addDays, instantiate, isDay, pagesOf, TemplateError, type Copy, type CopiedPage, type DocJson, type Fill } from "./instantiate.ts";
export type { Block, Cell, Inline, Option, Template, TemplatePage, TemplateProperty, TemplateRow, TemplateView } from "./types.ts";

/** The starter templates, in the order the picker shows them (M1b plan, "Templates"). */
export const TEMPLATES: readonly Template[] = [meetingNotes, weeklyPlan, projectBrief, projectTracker, taskBoard, decisionLog, teamHandbook, onboarding, customerList, contentCalendar];

/** The template a request names, or undefined. */
export const templateById = (id: string): Template | undefined => TEMPLATES.find((t) => t.id === id);

/** What the picker shows of each template: its name, a line about it, and whether it holds a database. */
export const TEMPLATE_CHOICES: readonly { id: string; name: string; description: string; database: boolean }[] = TEMPLATES.map((t) => ({
  id: t.id,
  name: t.name,
  description: t.description,
  database: t.page.kind === "database" || (t.page.kind === "page" && (t.page.children ?? []).some((c) => c.kind === "database")),
}));
