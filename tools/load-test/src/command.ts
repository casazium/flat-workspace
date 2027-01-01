import { readFileSync, writeFileSync } from "node:fs";
import type pg from "pg";
import { sizesFrom, steps, Stopped, table, type Step, type Thread } from "./steps.ts";
import { makeTeams, removeTeams, type Team } from "./teams.ts";
import type { Usage } from "./usage.ts";

/**
 * The load test's three commands (tools/load-test/README.md): `make` and `remove` run beside the server, which holds the
 * database and the secret, and `run` runs anywhere else, with the file `make` printed.
 */
export const USAGE = `load-test make --site <address> --teams <n>     makes teams, and prints them (run it in the server's container)
load-test remove --site <address>               deletes every team it made, and nothing else
load-test run --site <address> --teams-file <file> --sizes <10,20,40> [--threads 4] [--arrive 20] [--settle 10]
              [--measure 60] [--containers <prefix>] [--out <file>] [--careful yes]
              --careful yes, for a server people use: everyone leaves as soon as it slows down`;

export class BadCommand extends Error {}

const KNOWN: Record<string, readonly string[]> = { make: ["site", "teams"], remove: ["site"], run: ["site", "teams-file", "sizes", "threads", "arrive", "settle", "measure", "containers", "out", "careful"] };

export function read(args: readonly string[]): { command: "make" | "remove" | "run"; given: Map<string, string> } {
  const [command, ...rest] = args;
  const known = command === undefined ? undefined : KNOWN[command];
  if (known === undefined) throw new BadCommand(USAGE);
  const given = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i]!.replace(/^--/, "");
    const value = rest[i + 1];
    if (!rest[i]!.startsWith("--") || !known.includes(name)) throw new BadCommand(`${rest[i]} isn't one of ${command}'s settings\n${USAGE}`);
    if (value === undefined || value === "") throw new BadCommand(`--${name} needs a value`);
    if (given.has(name)) throw new BadCommand(`--${name} is given twice`);
    given.set(name, value);
  }
  return { command: command as "make" | "remove" | "run", given };
}

function need(given: Map<string, string>, name: string): string {
  const value = given.get(name);
  if (value === undefined) throw new BadCommand(`--${name} is needed\n${USAGE}`);
  return value;
}
function seconds(given: Map<string, string>, name: string, otherwise: number): number {
  const value = Number(given.get(name) ?? otherwise);
  if (!Number.isFinite(value) || value < 0) throw new BadCommand(`--${name} must be a number of seconds`);
  return value * 1000;
}
function whole(given: Map<string, string>, name: string, otherwise?: number): number {
  const value = Number(otherwise === undefined ? need(given, name) : (given.get(name) ?? otherwise));
  if (!Number.isInteger(value) || value < 1) throw new BadCommand(`--${name} must be a whole number, at least 1`);
  return value;
}

/**
 * Made-up teams on the wrong server would be a nuisance, and load on one would be worse, so the address typed must be the
 * one the server says it has.
 */
function sameSite(given: Map<string, string>, env: Record<string, string | undefined>): string {
  const site = siteOf(need(given, "site"));
  if (env["PUBLIC_URL"] === undefined || siteOf(env["PUBLIC_URL"]) !== site) throw new BadCommand(`this server isn't ${site}`);
  return site;
}
export function siteOf(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new BadCommand(`--site must be an address such as https://staging.example.com, not ${JSON.stringify(text)}`);
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new BadCommand("--site must start with https:// or http://");
  return url.origin;
}

export type World = {
  env: Record<string, string | undefined>;
  /** The server's database, opened only by `make` and `remove`. */
  pool: () => pg.Pool;
  say: (line: string) => void;
  /** Progress, kept apart from `make`'s answer. */
  tell: (line: string) => void;
  threads: (n: number, site: string) => { threads: Thread[]; end: () => Promise<void> };
  watch: (prefix: string | null) => () => () => Promise<Usage | null>;
  wait: (ms: number) => Promise<void>;
};

export async function run(args: readonly string[], world: World): Promise<number> {
  try {
    const { command, given } = read(args);
    if (command === "run") return await load(given, world);
    const site = sameSite(given, world.env);
    const teams = command === "make" ? whole(given, "teams") : 0;
    const secret = world.env["AUTH_SECRET"];
    if (command === "make" && (secret === undefined || secret === "")) throw new BadCommand("AUTH_SECRET is needed: run this in the server's container");
    const pool = world.pool();
    try {
      if (command === "make") world.say(JSON.stringify(await makeTeams({ pool, secret: secret!, secure: world.env["NODE_ENV"] === "production", teams })));
      else {
        const { workspaces, people, kept } = await removeTeams(pool);
        world.say(`removed ${workspaces} workspaces and ${people} accounts`);
        if (kept > 0) world.say(`kept ${kept} workspaces that carry the mark but have someone else in them, or nobody: look at them by hand`);
      }
    } finally {
      await pool.end();
    }
    return 0;
  } catch (error) {
    if (!(error instanceof BadCommand) && !(error instanceof RangeError)) throw error;
    world.tell(error.message);
    return 2;
  }
}

async function load(given: Map<string, string>, world: World): Promise<number> {
  const site = siteOf(need(given, "site"));
  const teams = JSON.parse(readFileSync(need(given, "teams-file"), "utf8")) as Team[];
  const sizes = sizesFrom(need(given, "sizes"), teams.length);
  const times = { arriveMs: seconds(given, "arrive", 20), settleMs: seconds(given, "settle", 10), measureMs: seconds(given, "measure", 60) };
  const out = given.get("out");
  const careful = given.get("careful") ?? "no";
  if (careful !== "yes" && careful !== "no") throw new BadCommand("--careful is yes or no");
  let soFar: readonly Step[] = [];
  const tell = (line: string, done: readonly Step[]) => {
    soFar = done;
    world.tell(line);
    if (out !== undefined) writeFileSync(out, `${JSON.stringify(done, null, 2)}\n`);
  };
  // At once, so that an older run's numbers don't stay there if this one has none.
  if (out !== undefined) writeFileSync(out, "[]\n");
  const { threads, end } = world.threads(whole(given, "threads", 4), site);
  try {
    const done = await steps({ teams, sizes, threads, ...times, careful: careful === "yes", wait: world.wait, watch: world.watch(given.get("containers") ?? null), tell });
    world.say(table(done));
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    world.tell(error.message);
    if (soFar.length > 0) world.say(table(soFar));
    return 1;
  } finally {
    await end();
  }
  return 0;
}
