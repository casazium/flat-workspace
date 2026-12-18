import { appendFile } from "node:fs/promises";
import { PRODUCT_NAME } from "./product.ts";

/**
 * The mail transport (docs/design/m2-sync.md, "Sign-in mail"; decision 0018), for sign-in codes and, on a Postmark
 * stream of its own, for email about unread notifications (M5 PR 3, notification-mail.ts). Production sends through
 * Postmark's HTTP API with `fetch`, so there is no SDK; development writes each message to a file, and tests keep them
 * in memory.
 */
export type Message = { readonly to: string; readonly subject: string; readonly text: string; readonly html?: string; readonly headers?: Readonly<Record<string, string>> };
export type Transport = { send(message: Message): Promise<void> };

export class MailError extends Error {
  override name = "MailError";
  /** Postmark's HTTP status and error code, when it answered. */
  readonly status: number | null;
  readonly code: number | null;
  constructor(message: string, status: number | null = null, code: number | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Postmark's code for an address that bounced, complained or was blocked: sending again never helps. */
export const INACTIVE_RECIPIENT = 406;
/** Postmark's code for an address it can't send to as written. Its other 422s are about the account or sender, not the address. */
export const INVALID_EMAIL = 300;
/** A send that takes longer is given up, so one that hangs can't hold up the rest. */
export const SEND_TIMEOUT_MS = 10_000;

/** Keeps messages for tests to read. */
export function memoryTransport(): Transport & { readonly sent: Message[] } {
  const sent: Message[] = [];
  return {
    sent,
    send: async (message) => {
      sent.push(message);
    },
  };
}

/** Appends each message to a file as one line of JSON, for development: `tail -f` it to read your codes. */
export function fileTransport(path: string): Transport {
  return { send: (message) => appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), ...message })}\n`, "utf8") };
}

export const POSTMARK_URL = "https://api.postmarkapp.com/email";

/**
 * Sends through one of Postmark's transactional streams, sign-in codes' unless told otherwise. Open and link tracking stay off, so mail scanners never meet a
 * rewritten link. Any answer but 2xx is an error; the caller decides what to do with it.
 */
export function postmarkTransport({ token, from, stream = "outbound", fetcher = fetch }: { token: string; from: string; stream?: string; fetcher?: typeof fetch }): Transport {
  return {
    send: async (message) => {
      const response = await fetcher(POSTMARK_URL, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "x-postmark-server-token": token },
        body: JSON.stringify({
          From: from,
          To: message.to,
          Subject: message.subject,
          TextBody: message.text,
          ...(message.html === undefined ? {} : { HtmlBody: message.html }),
          ...(message.headers === undefined ? {} : { Headers: Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value })) }),
          MessageStream: stream,
          TrackOpens: false,
          TrackLinks: "None",
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new MailError(`Postmark answered ${response.status}: ${body.slice(0, 200)}`, response.status, errorCode(body));
      }
    },
  };
}

function errorCode(body: string): number | null {
  try {
    const code = (JSON.parse(body) as { ErrorCode?: unknown } | null)?.ErrorCode;
    return typeof code === "number" ? code : null;
  } catch {
    return null;
  }
}

/** The sign-in code message. It carries no link: corporate mail scanners open links and use up single-use tokens. */
export function signInCode(to: string, code: string, minutes: number): Message {
  return {
    to,
    subject: `Your ${PRODUCT_NAME} sign-in code: ${code}`,
    text: `Your ${PRODUCT_NAME} sign-in code is ${code}\n\nIt works once, for ${minutes} ${minutes === 1 ? "minute" : "minutes"}. If you didn't ask for it, you can ignore this message: nobody can sign in without the code.\n`,
  };
}
