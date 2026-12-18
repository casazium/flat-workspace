import { testDatabase } from "@workspace/db/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { deleteAccount, operatorDeleteWorkspace } from "../deletion/deletion.ts";
import { ensureWorkspace } from "../invites.ts";
import { MailError, memoryTransport, type Message, type Transport } from "../mail.ts";
import { runAdmin, USAGE } from "./admin.ts";
import { MAX_RESTORE_AGE_DAYS, plainMoment, restoreNotice, restoreRecipients } from "./restore-notice.ts";

/**
 * `admin tell-owners` (M7 PR 7; decision 0099): after a restore, every owner and admin is asked to check who has
 * access, once each, and never from a restore not yet checked.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const NOW = new Date("2026-12-17T15:00:00Z");
const MOMENT = "2026-12-17T14:00:00Z";

beforeEach(async () => {
  await pool.query(`TRUNCATE app.workspace, auth."user" CASCADE`);
});

let people = 0;
async function person(email = `p${++people}@example.test`): Promise<string> {
  const id = `u_tell_${people}_${Math.random().toString(36).slice(2, 8)}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, 'P', $2, true)`, [id, email]);
  return id;
}
async function workspace(id: string, name: string, members: Array<[string, string]>): Promise<void> {
  await ensureWorkspace(pool, id, name);
  for (const [user, role] of members) await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [id, user, role]);
}
const emailOf = async (id: string) => (await pool.query<{ email: string }>(`SELECT email FROM auth."user" WHERE id = $1`, [id])).rows[0]!.email;

async function tell(args: string[], { transport = memoryTransport() as Transport, restoreOnly = false, now = NOW } = {}) {
  const lines: string[] = [];
  const code = await runAdmin(["tell-owners", ...args], pool, "https://staging.example.test", (l) => lines.push(l), undefined, null, undefined, { transport, restoreOnly, now: () => now });
  return { code, lines };
}
const sentTo = (t: { sent: Message[] }) => t.sent.map((m) => m.to);

describe("positive", () => {
  it("prints who would be told and the message, and sends nothing, without --send", async () => {
    const owner = await person();
    await workspace("w_a", "Acme", [[owner, "owner"]]);
    const mail = memoryTransport();
    const { code, lines } = await tell(["--restored-to", MOMENT], { transport: mail });
    expect(code).toBe(0);
    expect(mail.sent).toEqual([]);
    expect(lines).toContain(`- ${await emailOf(owner)}: Acme`);
    expect(lines).toContain("1 to tell, 1 left");
    expect(lines.at(-1)).toBe("nothing sent: run again with --send");
    expect(lines.some((l) => l.startsWith("Subject: "))).toBe(true);
  });

  it("emails each owner and admin once, naming all their workspaces, and nobody else", async () => {
    const [owner, admin, member, guest] = [await person(), await person(), await person(), await person()];
    await workspace("w_a", "Acme", [[owner, "owner"], [admin, "admin"], [member, "member"], [guest, "guest"]]);
    await workspace("w_b", "Beta", [[owner, "owner"]]);
    const mail = memoryTransport();
    const { code, lines } = await tell(["--restored-to", MOMENT, "--send"], { transport: mail });
    expect(code).toBe(0);
    expect(sentTo(mail).sort()).toEqual([await emailOf(owner), await emailOf(admin)].sort());
    const ownerEmail = await emailOf(owner);
    expect(mail.sent.find((m) => m.to === ownerEmail)!.text).toContain("these workspaces:\n- Acme\n- Beta\n");
    expect(lines.at(-1)).toBe("2 sent");
  });

  it("says when the server was restored to and what to check, with no link and asking for nothing", () => {
    const message = restoreNotice({ userId: "u", email: "o@example.test", workspaces: ["Acme"] }, new Date(MOMENT));
    expect(message.subject).toBe("Decklepad was restored from a backup: please check who has access");
    expect(message.text).toContain("to how it was at 17 December 2026, 14:00 UTC.");
    expect(message.text).toContain("this workspace:\n- Acme\n");
    for (const item of ["members and guests", "invite links", "API tokens and connected apps", "read-only links"]) expect(message.text).toContain(item);
    expect(message.text).toContain("never asks for a sign-in code or a password by email");
    expect(message.text).not.toMatch(/https?:|www\./);
    expect(message.html).toBeUndefined();
  });
});

describe("negative", () => {
  it("prints the usage without a moment, with an unknown word, or with an option twice", async () => {
    for (const args of [[], ["--send"], ["--restored-to"], ["--restored-to", MOMENT, "--all"], ["--restored-to", MOMENT, "--send", "--send"], ["--restored-to", MOMENT, "--restored-to", MOMENT]]) {
      expect(await tell(args), args.join(" ")).toEqual({ code: 2, lines: [USAGE] });
    }
  });

  it("refuses a moment that isn't an ISO time with its zone, or is in the future, or older than backups are kept", async () => {
    for (const bad of ["yesterday", "2026-12-17", "2026-12-17T14:00:00", "2026-12-17 14:00Z", "2026-13-01T00:00Z", "2026-02-30T00:00Z", "2026-12-17T24:30Z", "2026-12-17T14:60Z"]) {
      const { code, lines } = await tell(["--restored-to", bad]);
      expect([code, lines[0]], bad).toEqual([2, expect.stringContaining("--restored-to needs an ISO time with its zone")]);
    }
    expect(await tell(["--restored-to", "2026-12-17T15:00:01Z"])).toMatchObject({ code: 2, lines: [expect.stringContaining("is in the future")] });
    expect(await tell(["--restored-to", "2026-11-11T14:59:59Z"])).toMatchObject({ code: 2, lines: [expect.stringContaining(`more than ${MAX_RESTORE_AGE_DAYS} days ago`)] });
  });

  it("tells nobody from a restore not yet checked, or a drill's copy, or with mail off; a dry run still works", async () => {
    const owner = await person();
    await workspace("w_a", "Acme", [[owner, "owner"]]);
    const mail = memoryTransport();
    expect(await tell(["--restored-to", MOMENT, "--send"], { transport: mail, restoreOnly: true })).toMatchObject({ code: 1, lines: [expect.stringContaining("BACKUP_MODE is restore-only")] });
    expect(await tell(["--restored-to", MOMENT, "--send"], { transport: null as unknown as Transport })).toMatchObject({ code: 1, lines: ["mail is off (MAIL_TRANSPORT): nobody can be told"] });
    expect(mail.sent).toEqual([]);
    expect((await tell(["--restored-to", MOMENT], { transport: mail, restoreOnly: true })).code).toBe(0);
    expect((await pool.query("SELECT 1 FROM meta.restore_notice")).rowCount).toBe(0);
  });

  it("stops at a failure that isn't about one address, and a run again sends only the rest", async () => {
    const [a, b, c] = [await person("a@example.test"), await person("b@example.test"), await person("c@example.test")];
    await workspace("w_a", "Acme", [[a, "owner"], [b, "admin"], [c, "admin"]]);
    const mail = memoryTransport();
    let calls = 0;
    const flaky: Transport = {
      send: async (m) => {
        if (++calls === 2) throw new MailError("Postmark answered 500: down", 500);
        await mail.send(m);
      },
    };
    const first = await tell(["--restored-to", MOMENT, "--send"], { transport: flaky });
    expect(first.code).toBe(1);
    expect(first.lines).toContain("stopped after 1 sent: Postmark answered 500: down");
    expect(sentTo(mail)).toEqual(["a@example.test"]);
    const again = await tell(["--restored-to", MOMENT, "--send"], { transport: mail });
    expect(again.code).toBe(0);
    expect(again.lines).toContain("3 to tell, 1 told already, 2 left");
    expect(sentTo(mail)).toEqual(["a@example.test", "b@example.test", "c@example.test"]);
  });
});

describe("negative, mail refused for everyone", () => {
  it("stops at a 422 about the sender or account, not the address, and records nobody", async () => {
    const [a, b] = [await person("a@example.test"), await person("b@example.test")];
    await workspace("w_a", "Acme", [[a, "owner"], [b, "admin"]]);
    const unconfirmed: Transport = { send: async () => { throw new MailError("Postmark answered 422: sender signature not confirmed", 422, 401); } };
    const { code, lines } = await tell(["--restored-to", MOMENT, "--send"], { transport: unconfirmed });
    expect(code).toBe(1);
    expect(lines).toContain("stopped after 0 sent: Postmark answered 422: sender signature not confirmed");
    expect(lines.some((l) => l.startsWith("skipped"))).toBe(false);
    expect((await tell(["--restored-to", MOMENT])).lines).toContain("2 to tell, 2 left");
  });
});

describe("edge cases", () => {
  it("skips an address Postmark refuses on its own (422), tells the rest, and exits 1", async () => {
    const [a, b] = [await person("bounced@example.test"), await person("fine@example.test")];
    await workspace("w_a", "Acme", [[a, "owner"], [b, "admin"]]);
    const mail = memoryTransport();
    const picky: Transport = {
      send: async (m) => {
        if (m.to.startsWith("bounced")) throw new MailError("Postmark answered 422: inactive", 422, 406);
        await mail.send(m);
      },
    };
    const { code, lines } = await tell(["--restored-to", MOMENT, "--send"], { transport: picky });
    expect(code).toBe(1);
    expect(lines).toContain("skipped bounced@example.test: Postmark answered 422: inactive");
    expect(lines.at(-1)).toBe("1 sent, 1 skipped");
    expect(sentTo(mail)).toEqual(["fine@example.test"]);
    // Skipped isn't told: a run again tries it.
    expect((await tell(["--restored-to", MOMENT])).lines).toContain("2 to tell, 1 told already, 1 left");
  });

  it("leaves out deleted workspaces, removed people and deleted accounts", async () => {
    const [owner, removed, gone, other] = [await person(), await person(), await person(), await person()];
    await workspace("w_a", "Acme", [[owner, "owner"], [gone, "admin"]]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ('w_a', $1, 'admin', now())", [removed]);
    await workspace("w_gone", "Gone", [[other, "owner"]]);
    await operatorDeleteWorkspace(pool, "w_gone");
    await deleteAccount(pool, gone);
    // Deleting a workspace removes its memberships; one marked deleted with a membership left is still left out.
    const halfway = await person();
    await workspace("w_half", "Halfway", [[halfway, "owner"]]);
    await pool.query("UPDATE app.workspace SET deleted_at = now() WHERE id = 'w_half'");
    expect((await restoreRecipients(pool)).map((r) => r.userId)).toEqual([owner]);
  });

  it("is a new round for another moment; told once per moment, even run three times", async () => {
    const owner = await person();
    await workspace("w_a", "Acme", [[owner, "owner"]]);
    const mail = memoryTransport();
    for (let i = 0; i < 3; i++) await tell(["--restored-to", MOMENT, "--send"], { transport: mail });
    expect(mail.sent).toHaveLength(1);
    expect((await tell(["--restored-to", "2026-12-17T13:00:00+00:00", "--send"], { transport: mail })).code).toBe(0);
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1]!.text).toContain("13:00 UTC");
  });

  it("warns when the newest change is over an hour before the moment, and not when it's within it", async () => {
    const owner = await person();
    await workspace("w_a", "Acme", [[owner, "owner"]]);
    const pageAt = async (at: string) => {
      await pool.query("DELETE FROM app.page");
      await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, updated_at, created_at) VALUES ('p1', 'w_a', 'T', 'a', $1, $1)", [at]);
    };
    await pageAt("2026-12-17T12:59:00Z");
    expect((await tell(["--restored-to", MOMENT])).lines).toContain("warning: that is more than an hour before the moment given; check the moment you restored to");
    await pageAt("2026-12-17T13:01:00Z");
    const near = await tell(["--restored-to", MOMENT]);
    expect(near.lines).toContain("newest change in this database: 2026-12-17T13:01:00.000Z");
    expect(near.lines.some((l) => l.startsWith("warning"))).toBe(false);
  });

  it("takes a moment exactly 35 days ago and exactly now, an offset zone, and says when there's nobody", async () => {
    expect((await tell(["--restored-to", "2026-11-12T15:00:00Z"])).code).toBe(0);
    expect((await tell(["--restored-to", "2026-12-17T15:00:00Z"])).code).toBe(0);
    const offset = await tell(["--restored-to", "2026-12-17T15:30:00+01:30", "--send"]);
    expect(offset.lines[0]).toBe("restored to 2026-12-17T14:00:00.000Z (17 December 2026, 14:00 UTC)");
    expect(offset.lines).toContain("0 to tell, 0 left");
    expect(offset.lines.at(-1)).toBe("0 sent");
    expect(plainMoment(new Date("2027-01-01T00:05:00Z"))).toBe("1 January 2027, 00:05 UTC");
  });

  it("lets only one run send at a time", async () => {
    const owner = await person();
    await workspace("w_a", "Acme", [[owner, "owner"]]);
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(7000043)");
      expect(await tell(["--restored-to", MOMENT, "--send"])).toEqual({ code: 1, lines: ["another tell-owners is sending: wait for it to finish"] });
    } finally {
      await holder.query("SELECT pg_advisory_unlock(7000043)");
      holder.release();
    }
    expect((await tell(["--restored-to", MOMENT, "--send"])).code).toBe(0);
  });
});
