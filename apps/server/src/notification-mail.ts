import { MAX_EMAIL_ITEMS, notificationEmail } from "@workspace/notify";
import { INACTIVE_RECIPIENT, MailError, type Transport } from "./mail.ts";
import { deliver, DeliveryError, startDelivery, type Channel, type DeliveryOptions, type DeliveryRun } from "./notification-delivery.ts";
import { unsubscribeUrl } from "./unsubscribe.ts";

/** Email about what went unread (docs/design/m5-comments.md, "Email"; M5 PR 3; decision 0067), as a delivery channel. */
export type MailRunOptions = DeliveryOptions & {
  readonly mail: Transport;
  /** Signs the unsubscribe links. */
  readonly secret: string;
};

export function emailChannel({ mail, publicUrl, secret }: Pick<MailRunOptions, "mail" | "publicUrl" | "secret">): Channel {
  return {
    name: "notification email",
    table: "notification_email",
    setting: "email",
    limit: MAX_EMAIL_ITEMS,
    send: async ({ userId, workspaceId, email, ...due }) => {
      const stop = unsubscribeUrl(publicUrl, secret, { userId, workspaceId });
      try {
        await mail.send({
          to: email,
          ...notificationEmail({ ...due, unsubscribeUrl: stop }),
          // One-click unsubscribe (RFC 8058): a mail app's own button posts to the link.
          headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        });
      } catch (error) {
        // Postmark's answer may quote the address, so only its codes are kept.
        if (error instanceof MailError && error.status !== null) throw new DeliveryError(`Postmark answered ${error.status}, code ${error.code ?? "unknown"}`, { drop: error.code === INACTIVE_RECIPIENT });
        throw error;
      }
      return true;
    },
  };
}

/** Sends everyone's email that is due, one person at a time. */
export const sendNotificationMail = (options: MailRunOptions, stopped?: () => boolean): Promise<DeliveryRun> => deliver(options, emailChannel(options), stopped);

/** Looks every `everyMs`, never twice at once. `stop` waits for the email being sent. */
export const startNotificationMail = (options: MailRunOptions, everyMs: number): { stop: () => Promise<void> } => startDelivery(options, emailChannel(options), everyMs);
