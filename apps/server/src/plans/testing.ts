import type { PlanId } from "@workspace/schema/plans";
import type pg from "pg";
import { ensureWorkspace } from "../invites.ts";
import { setPlan } from "./plans.ts";

/**
 * For tests about something other than plans: a workspace on a plan, comped as the operator would, so the test isn't
 * held to Free's three members and lack of managed AI (M7 PR 1). Team by default.
 */
export async function ensureWorkspaceOn(pool: pg.Pool, id: string, name: string, plan: PlanId = "team"): Promise<string> {
  const made = await ensureWorkspace(pool, id, name);
  await setPlan(pool, id, plan);
  return made;
}
