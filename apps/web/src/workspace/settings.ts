import type { Role } from "./api.ts";

/** The workspace's own page: its name, and deleting it (decision 0128). */
export const SETTINGS_PATH = "/settings";
/** The members screen, for owners and admins (M2 PR 11a). */
export const MEMBERS_PATH = "/members";
/** The workspace's links and their switch, for owners and admins (M2 PR 12d). */
export const LINKS_PATH = "/links";
/** The AI screen (M6 PR 1): the workspace's, for owners and admins, and each member's own choice (decision 0177). */
export const AI_PATH = "/ai";
/**
 * The plan screen, for owners and admins (M7 PR 1), named "Billing": a page may well be called "Plan". Buying comes
 * back to it from Stripe (M7 PR 2).
 */
export const PLAN_PATH = "/plan";
/** A person's API tokens, and everyone's for owners and admins (M6 PR 3a). */
export const TOKENS_PATH = "/tokens";
/** The import screen, for members (M4 PR 3). */
export const IMPORT_PATH = "/import";
export const EXPORT_PATH = "/export";
/** What this device keeps, and what it hasn't sent (M1b PR 1). */
export const DEVICE_PATH = "/device";

export type SettingsScreen = { path: string; name: string; who: "everyone" | "members" | "managers"; advanced?: true };

/**
 * Every screen of Settings, in the order they're listed. The app's routes, the list and whether a screen is open all
 * come from here, so a new one can't be missing from any of them. Addresses don't change: emails, Stripe, Slack and
 * the consent page link to them.
 */
export const SETTINGS: readonly SettingsScreen[] = [
  { path: SETTINGS_PATH, name: "General", who: "everyone" },
  { path: MEMBERS_PATH, name: "Members", who: "managers" },
  { path: PLAN_PATH, name: "Billing", who: "managers" },
  { path: AI_PATH, name: "AI", who: "members" },
  { path: LINKS_PATH, name: "Shared links", who: "managers" },
  { path: IMPORT_PATH, name: "Import", who: "members" },
  { path: EXPORT_PATH, name: "Export", who: "members" },
  { path: DEVICE_PATH, name: "This device", who: "everyone" },
  { path: TOKENS_PATH, name: "Connected AI tools", who: "members", advanced: true },
];

export const isSettings = (path: string): boolean => SETTINGS.some((s) => s.path === path);

/** The screens this person can use; `device`: whether the app knows of one, which a test may not give it. */
export function settingsFor(role: Role, device: boolean): SettingsScreen[] {
  const manager = role === "owner" || role === "admin";
  return SETTINGS.filter((s) => (s.path !== DEVICE_PATH || device) && (s.who === "everyone" || manager || (s.who === "members" && role !== "guest")));
}
