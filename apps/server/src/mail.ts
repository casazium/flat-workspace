import { appendFile } from "node:fs/promises";

/**
 * The sign-in mail transport (docs/design/m2-sync.md, "Sign-in mail"; decision 0018). It sends sign-in codes and
 * nothing else. Production sends through Postmark's HTTP API with `fetch`, so there is no SDK; development writes each
 * message to a file, and tests keep them in memory. M5's `packages/notify` can wrap it later.
 */
export type Message = { readonly to: string; readonly subject: string; readonly text: string };
export type Transport = { send(message: Message): Promise<void> };

export class MailError extends Error {
  override name = "MailError";
}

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
 * Sends through Postmark's transactional stream. Open and link tracking stay off, so mail scanners never meet a
 * rewritten link. Any answer but 2xx is an error; the caller decides what to do with it.
 */
export function postmarkTransport({ token, from, fetcher = fetch }: { token: string; from: string; fetcher?: typeof fetch }): Transport {
  return {
    send: async (message) => {
      const response = await fetcher(POSTMARK_URL, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "x-postmark-server-token": token },
        body: JSON.stringify({ From: from, To: message.to, Subject: message.subject, TextBody: message.text, MessageStream: "outbound", TrackOpens: false, TrackLinks: "None" }),
      });
      if (!response.ok) throw new MailError(`Postmark answered ${response.status}: ${(await response.text().catch(() => "")).slice(0, 200)}`);
    },
  };
}

/** The sign-in code message. It carries no link: corporate mail scanners open links and use up single-use tokens. */
export function signInCode(to: string, code: string, minutes: number): Message {
  return {
    to,
    subject: `Your sign-in code: ${code}`,
    text: `Your sign-in code is ${code}\n\nIt works once, for ${minutes} ${minutes === 1 ? "minute" : "minutes"}. If you didn't ask for it, you can ignore this message: nobody can sign in without the code.\n`,
  };
}
