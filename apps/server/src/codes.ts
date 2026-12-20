import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type pg from "pg";
import { storedIdentifier } from "./verification.ts";

/**
 * Sign-in codes (M7 PR 6e; docs/design/m7-6e-codes.md; decision 0095): how they are stored, so a live one can be sent
 * again rather than replaced, and how requests, wrong codes and mails are counted per address and client, so one
 * computer can't keep someone from signing in.
 */

export const REQUESTS_PER_CLIENT = 5;
export const REQUESTS_PER_ADDRESS = 30;
/**
 * Addresses one client may have codes mailed to in an hour while redeeming an invite. Enough for an office joining
 * together behind one address; past it, holding an invite doesn't let a client have codes mailed to any address it
 * likes. Every address takes a place, an account's too, so which ones do says nothing about accounts; but only an
 * address without an account is ever refused, so no one can use it to keep a member from signing in.
 */
export const INVITEES_PER_CLIENT = 30;
export const GUESSES_PER_CLIENT = 6;
export const GUESSES_PER_ADDRESS = 30;
/** Mails an hour per address; over it, a request that would only send the live code again mails nothing. */
export const MAILS_PER_ADDRESS = 5;
/**
 * Mails an hour per address, new codes included. Someone signing in normally gets a new code at most every 10 minutes
 * (and one more after 30 wrong codes); this caps new codes made by racing a request against a wrong code, which can
 * catch Better Auth between taking a code's row to check it and putting it back.
 */
export const MAILS_PER_ADDRESS_IN_ALL = 12;
/** The longest a code works after it was first made, however often it is sent again. */
export const CODE_LIFE_MINUTES = 10;

const keyFor = (secret: string, label: string): Buffer => Buffer.from(hkdfSync("sha256", secret, "", label, 32));
const STORED = /^v1\.[A-Za-z0-9_-]+$/;
const NONCE = 12;
const TAG = 16;

/**
 * Better Auth's `storeOTP` for codes kept encrypted: AES-256-GCM under a key derived from AUTH_SECRET, stored as `v1.`
 * and base64url of nonce, tag and ciphertext (no colon, which Better Auth uses to append the count of tries).
 * `decrypt` never throws: Better Auth deletes a code's row before decrypting it during sign-in, so a throw would lose
 * the code with a 500. Anything it can't read, such as a code stored hashed before this or one made under a secret since
 * rotated, comes back as an empty string, which Better Auth takes as no code to send again and as a wrong code to sign in.
 */
export function codeCipher(secret: string): { encrypt: (code: string) => Promise<string>; decrypt: (stored: string) => Promise<string> } {
  const key = keyFor(secret, "sign-in codes");
  return {
    encrypt: async (code) => {
      const nonce = randomBytes(NONCE);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const sealed = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
      return `v1.${Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64url")}`;
    },
    decrypt: async (stored) => {
      try {
        if (typeof stored !== "string" || !STORED.test(stored)) return "";
        const raw = Buffer.from(stored.slice(3), "base64url");
        if (raw.length <= NONCE + TAG) return "";
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, NONCE));
        decipher.setAuthTag(raw.subarray(NONCE, NONCE + TAG));
        return Buffer.concat([decipher.update(raw.subarray(NONCE + TAG)), decipher.final()]).toString("utf8");
      } catch {
        return "";
      }
    },
  };
}

/** An IPv6 address as its eight 16-bit groups, or null. */
function groupsOf(address: string): number[] | null {
  let text = address;
  const tail: number[] = [];
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted !== null) {
    const bytes = dotted[2]!.split(".").map(Number);
    tail.push((bytes[0]! << 8) | bytes[1]!, (bytes[2]! << 8) | bytes[3]!);
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - rest.length - tail.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
  const groups = [...head, ...Array<number>(halves.length === 2 ? missing : 0).fill(0), ...rest, ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * Who is asking, for counting: an IPv4 address, or an IPv6 address's /48. A /64 costs an attacker nothing (a server or a
 * tunnel commonly comes with a /56 or a /48). Grouping coarsely has a cost: someone behind the same /48 or carrier NAT
 * address as the person signing in shares their per-client counts, and so can use them up from one device. An IPv4 address written as IPv6 is the IPv4 address. "local" is
 * development's one client. Anything else, a zone id included, is a RangeError.
 */
export function clientKey(address: string): string {
  if (address === "local") return "local";
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6 || address.includes("%")) throw new RangeError("not a client address");
  const groups = groupsOf(address.toLowerCase());
  if (groups === null) throw new RangeError("not a client address");
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join(".");
  }
  return `${groups
    .slice(0, 3)
    .map((g) => g.toString(16))
    .join(":")}::/48`;
}

/** Why a request or a sign-in was refused, with the minutes until it may be tried again. */
export type Refusal = { readonly message: string; readonly minutes: number };

type Kind = "request" | "guess" | "mail" | "invitee";

/** Something counted that may be given back. */
export type Held = { release: () => Promise<void> };

/**
 * Ends the address's code CODE_LIFE_MINUTES after it was made, if Better Auth gave it longer. The send hook does this as
 * the code goes out; app.ts does it again after every request and sign-in, since Better Auth can put a row back with
 * the end it had moved (when a request lands while a try of the code holds its row) or the hook can fail first. The
 * row is found as Better Auth stores it: a SHA-256 of its identifier, in base64url (`verification.storeIdentifier`).
 */
export async function clampCode(pool: pg.Pool, email: string): Promise<void> {
  const identifier = storedIdentifier(`sign-in-otp-${email.toLowerCase()}`);
  await pool.query(
    `UPDATE auth.verification SET "expiresAt" = "createdAt" + make_interval(mins => $2) WHERE identifier = $1 AND "expiresAt" > "createdAt" + make_interval(mins => $2)`,
    [identifier, CODE_LIFE_MINUTES],
  );
}

export type CodeLimits = {
  /** Counts a code request, or says why not; `release` gives it back when Better Auth refused it. */
  request: (email: string, client: string) => Promise<Refusal | Held>;
  /** Holds a try of a code before it is checked; `release` gives it back when the code turned out not to be wrong. */
  guess: (email: string, client: string) => Promise<Refusal | Held>;
  /**
   * Whether to mail `code`: always when it's new, and when it was mailed already this hour, only within the hourly
   * mails. A code is known by a keyed hash of it, kept with the mail's row for the hour.
   */
  mail: (email: string, code: string) => Promise<boolean>;
  /**
   * Counts `email`, asked for from `client` while an invite is redeemed, once an hour, and says whether a code may be
   * mailed to it: yes if it was counted already this hour or there was a place for it, and always for an account
   * (`account`), which is counted the same way, so the writes and the time taken don't tell the two apart.
   */
  invitee: (email: string, client: string, account: boolean) => Promise<boolean>;
};

export function codeLimits(pool: pg.Pool, secret: string): CodeLimits {
  const key = keyFor(secret, "sign-in code limits");
  const mac = (text: string) => createHmac("sha256", key).update(text).digest("hex");
  const addressHash = (email: string) => mac(`address:${email.trim().toLowerCase()}`);
  const clientHash = (client: string) => mac(`client:${client}`);

  /** Runs `work` holding the address's lock, after forgetting its rows over an hour old. */
  async function locked<T>(hash: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.code:' || $1))", [hash]);
      // Not 'invitee' rows, which `invitee` deletes under a client's lock: the two never touch the same rows.
      await client.query("DELETE FROM app.code_request WHERE email_hash = $1 AND kind <> 'invitee' AND requested_at <= now() - interval '1 hour'", [hash]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** How many of `kind` the address has had this hour, in all and from `client`, and the minutes until each frees one. */
  async function count(db: pg.PoolClient, hash: string, kind: Kind, client: string | null) {
    const { rows } = await db.query<{ all: number; mine: number; all_wait: number | null; mine_wait: number | null }>(
      `SELECT count(*)::int AS all, count(*) FILTER (WHERE client_hash = $3)::int AS mine,
              ceil(extract(epoch FROM min(requested_at) + interval '1 hour' - now()) / 60)::int AS all_wait,
              ceil(extract(epoch FROM min(requested_at) FILTER (WHERE client_hash = $3) + interval '1 hour' - now()) / 60)::int AS mine_wait
         FROM app.code_request WHERE email_hash = $1 AND kind = $2`,
      [hash, kind, client],
    );
    return rows[0]!;
  }
  /** Counts one, by a row that `release` deletes: its own address, as its time can't name it (Postgres keeps microseconds). */
  async function hold(db: pg.PoolClient, hash: string, from: string, kind: Kind): Promise<Held> {
    const held = await db.query<{ row: string }>("INSERT INTO app.code_request (email_hash, client_hash, kind) VALUES ($1, $2, $3) RETURNING ctid::text AS row", [hash, from, kind]);
    const at = held.rows[0]!.row;
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        await pool.query("DELETE FROM app.code_request WHERE ctid = $3::tid AND email_hash = $1 AND client_hash = $2 AND kind = $4", [hash, from, at, kind]);
      },
    };
  }
  const wait = (minutes: number | null) => Math.max(1, minutes ?? 60);
  const refusal = (what: string, minutes: number): Refusal => ({ message: `${what}; try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`, minutes });

  return {
    request: (email, client) => {
      const hash = addressHash(email);
      const from = clientHash(client);
      return locked(hash, async (db) => {
        const n = await count(db, hash, "request", from);
        if (n.mine >= REQUESTS_PER_CLIENT) return refusal("too many codes asked for this address", wait(n.mine_wait));
        if (n.all >= REQUESTS_PER_ADDRESS) return refusal("too many codes asked for this address", wait(n.all_wait));
        return hold(db, hash, from, "request");
      });
    },
    guess: (email, client) => {
      const hash = addressHash(email);
      const from = clientHash(client);
      return locked(hash, async (db) => {
        const n = await count(db, hash, "guess", from);
        if (n.mine >= GUESSES_PER_CLIENT) return refusal("too many wrong codes for this address", wait(n.mine_wait));
        if (n.all >= GUESSES_PER_ADDRESS) return refusal("too many wrong codes for this address", wait(n.all_wait));
        return hold(db, hash, from, "guess");
      });
    },
    invitee: async (email, client, account) => {
      const hash = addressHash(email);
      const from = clientHash(client);
      // Only the client's lock: it's never taken with an address's, so the two can't wait on each other.
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.code-client:' || $1))", [from]);
        const { rows } = await db.query<{ addresses: number; already: boolean }>(
          `SELECT count(DISTINCT email_hash)::int AS addresses, coalesce(bool_or(email_hash = $2), false) AS already
             FROM app.code_request WHERE client_hash = $1 AND kind = 'invitee' AND requested_at > now() - interval '1 hour'`,
          [from, hash],
        );
        const { addresses, already } = rows[0]!;
        const room = already || addresses < INVITEES_PER_CLIENT;
        if (!already && room) await db.query("INSERT INTO app.code_request (email_hash, client_hash, kind) VALUES ($1, $2, 'invitee')", [hash, from]);
        // Rows past the hour, any client's, a few at a time; those another request is deleting are left to it.
        await db.query(
          `DELETE FROM app.code_request WHERE ctid IN (
             SELECT ctid FROM app.code_request WHERE kind = 'invitee' AND requested_at <= now() - interval '1 hour' LIMIT 100 FOR UPDATE SKIP LOCKED)`,
        );
        const allowed = room || account;
        await db.query("COMMIT");
        return allowed;
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    },
    mail: (email, code) => {
      const hash = addressHash(email);
      const sent = mac(`code:${code}`);
      return locked(hash, async (db) => {
        const again = (await db.query("SELECT 1 FROM app.code_request WHERE email_hash = $1 AND kind = 'mail' AND code_hash = $2", [hash, sent])).rowCount! > 0;
        const mailed = (await count(db, hash, "mail", null)).all;
        if (mailed >= (again ? MAILS_PER_ADDRESS : MAILS_PER_ADDRESS_IN_ALL)) return false;
        await db.query("INSERT INTO app.code_request (email_hash, kind, code_hash) VALUES ($1, 'mail', $2)", [hash, sent]);
        return true;
      });
    },
  };
}
