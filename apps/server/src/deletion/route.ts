import type { Role } from "@workspace/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { CLEAR_CACHE, type Session } from "../accounts.ts";
import type { Billing } from "../stripe/billing.ts";
import { accountPlan, deleteAccount, deleteWorkspace, FRESH_SIGN_IN_MINUTES, type WorkspaceRef } from "./deletion.ts";

/**
 * The routes for deleting a workspace and an account (M7 PR 4; decision 0092).
 *
 * - `POST /api/workspace/delete {name}`: an owner deletes the workspace the header names, after typing its name.
 * - `GET /api/account/deletion`: what deleting the account would do, and whether a fresh sign-in is needed first.
 * - `POST /api/account/delete`: deletes the signed-in account, within FRESH_SIGN_IN_MINUTES of signing in (a code, or Google);
 *   otherwise a 403 with the code `sign_in_again`.
 *
 * A deleted workspace's subscription is cancelled after the deletion commits. Stripe failing never undoes a deletion:
 * it is logged, and the nightly check cancels it.
 */
export type DeletionDeps = {
  readonly pool: pg.Pool;
  readonly session: (request: FastifyRequest) => Promise<Session & { role: Role }>;
  /** The signed-in account, with when its session began. */
  readonly signedIn: (request: FastifyRequest) => Promise<{ id: string; signedInAt: Date }>;
  readonly billing?: Billing | null;
  readonly log?: (message: string, error?: unknown) => void;
  readonly now?: () => Date;
};

export type AccountDeletionView = {
  blockers: WorkspaceRef[];
  deletes: WorkspaceRef[];
  /** Whether the person must sign in again (the app sends a code) before deleting. */
  signInNeeded: boolean;
};

const NO_BODY = { body: { type: "object", additionalProperties: false, properties: {} } } as const;

export function registerDeletion(app: FastifyInstance, deps: DeletionDeps): void {
  const { pool } = deps;
  const log = deps.log ?? ((message: string, error?: unknown) => console.error(message, error ?? ""));
  const now = deps.now ?? (() => new Date());
  const fresh = (signedInAt: Date) => now().getTime() - signedInAt.getTime() <= FRESH_SIGN_IN_MINUTES * 60_000;

  async function endBilling(workspaces: readonly string[]): Promise<void> {
    if (deps.billing == null) return;
    for (const id of workspaces) {
      try {
        await deps.billing.endWorkspace(id);
      } catch (error) {
        log(`server: deletion: ending the subscription of deleted workspace ${id} failed; the nightly check retries`, error);
      }
    }
  }

  app.post<{ Body: { name: string } }>(
    "/api/workspace/delete",
    { schema: { body: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 400 } } } } },
    async (request) => {
      const s = await deps.session(request);
      await deleteWorkspace(pool, s.workspaceId, s.userId, request.body.name);
      await endBilling([s.workspaceId]);
      return { deleted: true };
    },
  );

  app.get("/api/account/deletion", async (request): Promise<AccountDeletionView> => {
    const me = await deps.signedIn(request);
    const plan = await accountPlan(pool, me.id);
    return { ...plan, signInNeeded: !fresh(me.signedInAt) };
  });

  app.post("/api/account/delete", { schema: NO_BODY }, async (request, reply) => {
    const me = await deps.signedIn(request);
    if (!fresh(me.signedInAt)) {
      return reply.status(403).send({ error: `sign in again with a code to delete your account: it must be within ${FRESH_SIGN_IN_MINUTES} minutes`, code: "sign_in_again" });
    }
    const deleted = await deleteAccount(pool, me.id);
    await endBilling(deleted.map((w) => w.id));
    // As at sign-out (M7 PR 6d): what the browser kept of the account's answers goes with it.
    reply.header("clear-site-data", CLEAR_CACHE);
    return { deleted: true, workspaces: deleted };
  });
}
