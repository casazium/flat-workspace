import type pg from "pg";
import { chargeStale, monthOf } from "../ai/meter.ts";
import type { Invoice, StripeApi } from "./api.ts";
import { withBillingLock, workspaceOfCustomer } from "./db.ts";

/**
 * Managed AI on the invoice (M7 PR 3; docs/design/m7-beta.md, "Managed AI on the invoice"; decision 0090).
 *
 * A workspace paying through Stripe is billed for the managed AI it used, at cost plus 10% as the meter charged it
 * (`app.ai_usage` rows with `payer = 'customer'`), one line per calendar month:
 *
 * - **Renewals:** at `invoice.created` for a renewal (`subscription_cycle`), while it is a draft, a line for each month
 *   that ended more than a day ago and isn't billed yet. The month in progress waits for the next one.
 * - **Final invoice:** once a workspace has no live subscription, the nightly check puts everything not yet billed, the
 *   month in progress included, on an invoice of our own, finalized and charged at once. Under Stripe's smallest charge
 *   it is waived instead.
 * - **The ledger** (`app.ai_billed`) says what went on which invoice, and each request points at its ledger row, so a
 *   request is billed once. Each step commits on its own: the ledger row and its requests first, then the line in Stripe
 *   (found again by the ledger id in its metadata before it is ever added twice), then the line's id. A run that stops
 *   anywhere is finished by the next one, which the nightly check also runs.
 * - **No pending items:** a line always goes on a named draft invoice. A renewal that was finalized before its line was
 *   added gives its ledger row back, and the requests wait for the next invoice.
 */
export type AiBillingDeps = {
  readonly pool: pg.Pool;
  readonly stripe: StripeApi;
  readonly alert: (subject: string, text: string) => Promise<void>;
  readonly log: (message: string, error?: unknown) => void;
  readonly now?: () => Date;
};

/** The smallest amount Stripe charges in dollars, in cents: a final invoice below it is waived. */
export const MIN_CHARGE_CENTS = 50;
/** A month is billed once it ended more than this long ago, so its last reservations have settled (they do in 15 minutes). */
export const SETTLE_MS = 24 * 60 * 60 * 1000;

/** Micro-dollars to cents, rounded once, half up. */
export const centsOf = (micros: number): number => Math.floor((micros + 5_000) / 10_000);

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/**
 * A line's words: "Managed AI, December 2026: $4.12 (provider list price $3.75 + 10%)". The list price is worked back
 * from the amount, so the words always describe what is charged; it can differ by a cent from the sum of each request's.
 */
export function lineWords(month: string, cents: number): string {
  const [year, m] = month.split("-");
  return `Managed AI, ${MONTHS[Number(m) - 1]} ${year}: ${usd(cents)} (provider list price ${usd(Math.round((cents * 10) / 11))} + 10%)`;
}

/** The calendar month, in seconds since 1970, from its first day to the next month's. */
export function periodOf(month: string): { start: number; end: number } {
  const [year, m] = month.split("-").map(Number) as [number, number];
  return { start: Date.UTC(year, m - 1, 1) / 1000, end: Date.UTC(year, m, 1) / 1000 };
}

type Kind = "renewal" | "final" | "waived";

export type AiBilling = {
  /** `invoice.created`: lines for the ended months on a renewal invoice. Returns how many lines it holds now. */
  renewal(invoiceId: string): Promise<number>;
  /**
   * The nightly catch-up for one customer: lines left half-done finished or given back, final invoices finalized and
   * charged, and, with no live subscription, everything unbilled put on a final invoice.
   */
  nightly(customerId: string, live: boolean): Promise<void>;
  /** Customers with ledger rows still unfinished whose workspace is gone: the nightly check finishes them too. */
  orphans(): Promise<string[]>;
};

export function createAiBilling(deps: AiBillingDeps): AiBilling {
  const { pool, stripe, log, alert } = deps;
  const now = deps.now ?? (() => new Date());

  // One run at a time for a customer in this server: a webhook and the nightly check never add lines side by side.
  const chains = new Map<string, Promise<unknown>>();
  function serial<T>(customerId: string, work: () => Promise<T>): Promise<T> {
    const run = (chains.get(customerId) ?? Promise.resolve()).then(
      () => work(),
      () => work(),
    );
    const tail = run.catch(() => {});
    chains.set(customerId, tail);
    void tail.then(() => {
      if (chains.get(customerId) === tail) chains.delete(customerId);
    });
    return run;
  }

  /**
   * Ledger rows for the workspace's unbilled requests, one per month before `before` (all months when null), on
   * `invoiceId`. The requests are marked by the same statement that sums them, so what is marked is what is counted.
   * A month whose row for this invoice already has its line keeps its newer requests for the next invoice.
   */
  async function record(workspaceId: string, customerId: string, invoiceId: string | null, kind: Kind, before: string | null): Promise<void> {
    await withBillingLock(pool, workspaceId, async (client) => {
      const { rows: months } = await client.query<{ month: string }>(
        `SELECT DISTINCT to_char(month, 'YYYY-MM-DD') AS month FROM app.ai_usage
          WHERE workspace_id = $1 AND payer = 'customer' AND billed_id IS NULL AND state <> 'reserved' AND ($2::date IS NULL OR month < $2::date)
          ORDER BY 1`,
        [workspaceId, before],
      );
      for (const { month } of months) {
        const existing =
          invoiceId === null
            ? []
            : (await client.query<{ id: string; item_id: string | null }>("SELECT id::text, item_id FROM app.ai_billed WHERE workspace_id = $1 AND month = $2 AND invoice_id = $3", [workspaceId, month, invoiceId])).rows;
        if (existing[0]?.item_id != null) continue;
        const id =
          existing[0]?.id ??
          (
            await client.query<{ id: string }>("INSERT INTO app.ai_billed (workspace_id, customer_id, month, kind, micros, cents, invoice_id) VALUES ($1, $2, $3, $4, 0, 0, $5) RETURNING id::text", [
              workspaceId,
              customerId,
              month,
              kind,
              invoiceId,
            ])
          ).rows[0]!.id;
        const { rows } = await client.query<{ micros: string }>(
          `WITH marked AS (
             UPDATE app.ai_usage SET billed_id = $1
              WHERE workspace_id = $2 AND month = $3 AND payer = 'customer' AND billed_id IS NULL AND state <> 'reserved'
             RETURNING charged_micros)
           SELECT coalesce(sum(charged_micros), 0)::text AS micros FROM marked`,
          [id, workspaceId, month],
        );
        await client.query("UPDATE app.ai_billed SET micros = micros + $2, cents = ((micros + $2 + 5000) / 10000)::int WHERE id = $1", [id, Number(rows[0]!.micros)]);
      }
    });
  }

  /** Gives a ledger row back: its requests wait for the next invoice. Only while it has no line. */
  async function giveBack(workspaceId: string | null, id: string): Promise<void> {
    const work = async (db: Pick<pg.ClientBase, "query">) => {
      await db.query("UPDATE app.ai_usage SET billed_id = NULL WHERE billed_id = $1 AND EXISTS (SELECT 1 FROM app.ai_billed WHERE id = $1 AND item_id IS NULL)", [id]);
      await db.query("DELETE FROM app.ai_billed WHERE id = $1 AND item_id IS NULL", [id]);
    };
    if (workspaceId === null) {
      // The workspace was deleted: its requests went with it, and there is nothing left to bill.
      await work(pool);
      return;
    }
    await withBillingLock(pool, workspaceId, work);
  }

  /**
   * Puts the invoice's unfinished ledger rows on it in Stripe. A line already there (found by its ledger id) is
   * recorded, not added again; on an invoice no longer a draft, a row without a line is given back.
   */
  async function addLines(invoice: Invoice): Promise<number> {
    const { rows } = await pool.query<{ id: string; workspace_id: string | null; month: string; cents: number }>(
      "SELECT id::text, workspace_id, to_char(month, 'YYYY-MM-DD') AS month, cents FROM app.ai_billed WHERE invoice_id = $1 AND item_id IS NULL AND cents > 0 ORDER BY month",
      [invoice.id],
    );
    if (rows.length === 0) return 0;
    const there = new Map<string, string>();
    for (const item of await stripe.invoiceItems(invoice.id)) {
      const ledger = item.metadata["flat_ai_billed"];
      if (ledger !== undefined) there.set(ledger, item.id);
    }
    let draft = invoice.status === "draft";
    let added = 0;
    for (const row of rows) {
      let item = there.get(row.id) ?? null;
      if (item === null && draft) {
        try {
          item = await stripe.addInvoiceItem({
            customer: invoice.customer,
            invoice: invoice.id,
            cents: row.cents,
            currency: invoice.currency,
            description: lineWords(row.month, row.cents),
            period: periodOf(row.month),
            metadata: { flat_ai_billed: row.id, workspace_id: row.workspace_id ?? "" },
            idempotencyKey: `ai-billed:${row.id}:${invoice.id}`,
          });
        } catch (error) {
          // Finalized meanwhile: the line can't go on it. Anything else is tried again.
          const fresh = await stripe.invoice(invoice.id);
          if (fresh !== null && fresh.status === "draft") throw error;
          draft = false;
        }
      }
      if (item === null) {
        log(`server: billing: invoice ${invoice.id} was finalized before managed AI's line for ${row.month} went on it; it goes on the next invoice`);
        await giveBack(row.workspace_id, row.id);
        continue;
      }
      const mark = async (db: Pick<pg.ClientBase, "query">) => db.query("UPDATE app.ai_billed SET item_id = $2, billed_at = $3 WHERE id = $1 AND item_id IS NULL", [row.id, item, now()]);
      if (row.workspace_id === null) await mark(pool);
      else await withBillingLock(pool, row.workspace_id, mark);
      added++;
    }
    return added;
  }

  async function linesOn(invoiceId: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.ai_billed WHERE invoice_id = $1 AND item_id IS NOT NULL", [invoiceId]);
    return rows[0]!.n;
  }

  /** Our final invoices whose lines are all on them: finalized and charged. */
  async function finalizeFinals(customerId: string): Promise<void> {
    const { rows } = await pool.query<{ invoice_id: string; workspace_id: string | null; waiting: boolean }>(
      `SELECT invoice_id, min(workspace_id) AS workspace_id, bool_or(item_id IS NULL AND cents > 0) AS waiting FROM app.ai_billed
        WHERE customer_id = $1 AND kind = 'final' AND finalized_at IS NULL GROUP BY invoice_id ORDER BY invoice_id`,
      [customerId],
    );
    for (const row of rows) {
      if (row.waiting) continue;
      const charged = await stripe.finalizeAndCharge(row.invoice_id);
      await pool.query("UPDATE app.ai_billed SET finalized_at = $2 WHERE invoice_id = $1 AND finalized_at IS NULL", [row.invoice_id, now()]);
      if (charged === "declined") {
        await alert(
          `a final invoice for managed AI was declined`,
          `Invoice ${row.invoice_id} (workspace ${row.workspace_id ?? "deleted"}, customer ${customerId}) for managed AI used before its subscription ended was declined. Stripe's reminders and retries continue as for any invoice.`,
        );
      }
    }
  }

  /** Everything the workspace hasn't been billed for, on a final invoice of ours, once no reservation is still open. */
  async function finalInvoice(customerId: string, workspaceId: string): Promise<void> {
    await chargeStale(pool, now(), workspaceId);
    const { rows } = await pool.query<{ open: number; micros: string; first: string | null }>(
      `SELECT count(*) FILTER (WHERE state = 'reserved')::int AS open, coalesce(sum(charged_micros), 0)::text AS micros, min(id)::text AS first
         FROM app.ai_usage WHERE workspace_id = $1 AND payer = 'customer' AND billed_id IS NULL`,
      [workspaceId],
    );
    const { open, micros, first } = rows[0]!;
    if (first === null) return;
    // A request still running settles within fifteen minutes: the final invoice waits for the next night.
    if (open > 0) return;
    if (centsOf(Number(micros)) < MIN_CHARGE_CENTS) {
      await record(workspaceId, customerId, null, "waived", null);
      log(`server: billing: managed AI of ${workspaceId} not yet billed when its subscription ended came to less than ${usd(MIN_CHARGE_CENTS)}, and was waived`);
      return;
    }
    const mark = { flat_ai_final: workspaceId };
    // The card the last subscription charged: the customer has none of its own, since Checkout saves it on the subscription.
    const card = (await stripe.subscriptions(customerId)).find((s) => s.paymentMethod !== null)?.paymentMethod ?? null;
    const invoice =
      (await stripe.draftInvoices(customerId)).find((i) => i.metadata["flat_ai_final"] === workspaceId) ??
      (await stripe.createInvoice(customerId, mark, "Managed AI used before the subscription ended", card, `ai-final:${workspaceId}:${first}`));
    await record(workspaceId, customerId, invoice.id, "final", null);
    await addLines(invoice);
  }

  return {
    async renewal(invoiceId) {
      const invoice = await stripe.invoice(invoiceId);
      // Only renewals: not the first invoice, a change's proration, or an invoice of ours.
      if (invoice === null || invoice.billingReason !== "subscription_cycle") return 0;
      const workspaceId = await workspaceOfCustomer(pool, invoice.customer);
      if (workspaceId === null) return 0;
      return serial(invoice.customer, async () => {
        // Rows left from an earlier try first: their lines may be in Stripe already, so they must not grow.
        await addLines(invoice);
        if (invoice.status === "draft") await record(workspaceId, invoice.customer, invoice.id, "renewal", monthOf(new Date(now().getTime() - SETTLE_MS)));
        await addLines(invoice);
        return linesOn(invoice.id);
      });
    },
    async nightly(customerId, live) {
      const workspaceId = await workspaceOfCustomer(pool, customerId);
      await serial(customerId, async () => {
        const { rows } = await pool.query<{ invoice_id: string }>(
          "SELECT DISTINCT invoice_id FROM app.ai_billed WHERE customer_id = $1 AND kind <> 'waived' AND item_id IS NULL AND cents > 0 ORDER BY invoice_id",
          [customerId],
        );
        for (const { invoice_id } of rows) {
          const invoice = await stripe.invoice(invoice_id);
          if (invoice !== null) {
            await addLines(invoice);
            continue;
          }
          // Gone from Stripe (deleted as a draft): its rows wait for the next invoice.
          const lost = await pool.query<{ id: string; workspace_id: string | null }>("SELECT id::text, workspace_id FROM app.ai_billed WHERE invoice_id = $1 AND item_id IS NULL", [invoice_id]);
          for (const row of lost.rows) await giveBack(row.workspace_id, row.id);
        }
        if (!live && workspaceId !== null) await finalInvoice(customerId, workspaceId);
        await finalizeFinals(customerId);
      });
    },
    async orphans() {
      const { rows } = await pool.query<{ customer_id: string }>(
        `SELECT DISTINCT customer_id FROM app.ai_billed b
          WHERE ((item_id IS NULL AND cents > 0 AND kind <> 'waived') OR (kind = 'final' AND finalized_at IS NULL))
            AND NOT EXISTS (SELECT 1 FROM app.billing_customer c WHERE c.customer_id = b.customer_id)
          ORDER BY customer_id`,
      );
      return rows.map((r) => r.customer_id);
    },
  };
}
