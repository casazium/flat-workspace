import { testDatabase } from "@workspace/db/testing";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";
import { round, summarize } from "@workspace/editor/stats";
import { fold, indexDue } from "../indexer.ts";
import { search } from "../route.ts";

// Search benchmark (M1b PR 2; decision 0073): many workspaces on one database, the largest with `large` pages; how long
// the index takes to catch up, and how long a search takes at the API's query for a member and for a guest. Runs on a
// fresh database next to the development one; needs Postgres from spikes/row-sync. Run on a quiet machine.
// Usage: node src/search/bench/bin.ts [large] [workspaces] [pagesEach] [runs]
const large = Number(process.argv[2] ?? 50_000);
const workspaces = Number(process.argv[3] ?? 200);
const pagesEach = Number(process.argv[4] ?? 100);
const runs = Number(process.argv[5] ?? 40);
const db = await testDatabase();
const pool = db.pool;

// A made-up vocabulary, so words repeat across pages the way a team's do.
let seed = 7;
const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
const syllables = ["ka", "lo", "mi", "ren", "sa", "tu", "vel", "dor", "pin", "ex", "qua", "bri", "on", "ta", "gel", "mur"];
const vocabulary = Array.from({ length: 3_000 }, () => Array.from({ length: 2 + Math.floor(random() * 3) }, () => syllables[Math.floor(random() * syllables.length)]).join(""));
const word = () => vocabulary[Math.floor(Math.pow(random(), 2) * vocabulary.length)]!;
const sentence = (n: number) => Array.from({ length: n }, word).join(" ");
const snapshot = (lines: string[]) =>
  Buffer.from(encodeDoc(jsonToYDoc({ type: "doc", content: lines.map((l, i) => ({ type: "paragraph", attrs: { id: `b${i}` }, content: [{ type: "text", text: l }] })) })));
// 300 bodies of 12 paragraphs of 15 words, shared between pages; 5 hold a word nothing else has.
const bodies = Array.from({ length: 300 }, (_, i) => snapshot(Array.from({ length: 12 }, (_, j) => (i < 5 && j === 6 ? `${sentence(7)} zygomorphic ${sentence(7)}` : sentence(15)))));

const timed = async <T>(fn: () => Promise<T>): Promise<[number, T]> => {
  const t = performance.now();
  const value = await fn();
  return [performance.now() - t, value];
};

async function addWorkspace(id: string, pages: number) {
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [id]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, 'u_member', 'member'), ($1, 'u_guest', 'guest')", [id]);
  for (let from = 0; from < pages; from += 2_000) {
    const ids: string[] = [];
    const titles: string[] = [];
    const snaps: Buffer[] = [];
    for (let i = from; i < Math.min(pages, from + 2_000); i++) {
      ids.push(`${id}_p${i}`);
      titles.push(sentence(3));
      snaps.push(bodies[i % bodies.length]!);
    }
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) SELECT unnest($1::text[]), $2, 'a', unnest($3::text[])", [ids, id, titles]);
    await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) SELECT unnest($1::text[]), unnest($2::bytea[])", [ids, snaps]);
  }
  // The guest has 20 pages shared with them, the first of them holding the rare word.
  await pool.query(
    `INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, parent_id, sort_key, trashed_at)
     SELECT 'u_guest:' || p.id, 'u_guest', p.id, p.workspace_id, 'view', p.title, NULL, 'a', NULL FROM app.page p WHERE p.workspace_id = $1 ORDER BY p.id LIMIT 20`,
    [id],
  );
}

await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_member', 'M', 'm@example.test', true), ('u_guest', 'G', 'g@example.test', true)`);
const out: string[] = [`Search benchmark: ${workspaces} workspaces of ${pagesEach} pages and one of ${large}; ${runs} runs each.`, ""];
const [seeding] = await timed(async () => {
  await addWorkspace("w_large", large);
  for (let w = 0; w < workspaces; w++) await addWorkspace(`w_${w}`, pagesEach);
});
const total = large + workspaces * pagesEach;
out.push(`Seeded ${total} pages in ${round(seeding / 1_000)} s.`);

// Catch-up with no pause between pages, to measure the reading itself; the worker pauses CATCH_UP_PAUSE_MS between
// catch-up pages in production, which the 10,000-page figure adds.
// As the migration leaves an existing database: every page due now, as catch-up.
await fold(pool);
await pool.query("UPDATE app.page_text_due SET due_at = now() - interval '1 second', fresh = false");
const [catchUp, run] = await timed(() => indexDue({ pool, pauseMs: 0 }));
const perPage = catchUp / run.read;
out.push(`Caught up ${run.read} pages (${run.failed} failed) in ${round(catchUp / 1_000)} s: ${round(perPage, 2)} ms a page.`);
out.push(`10,000 pages: ${round((perPage * 10_000) / 1_000)} s of reading, ${round((perPage * 10_000 + 20 * 10_000) / 1_000)} s with the worker's 20 ms pause.`);
out.push("", "| search | median ms | p95 ms | results |", "| --- | --- | --- | --- |");

const common = vocabulary[0]!;
const cases: Array<[string, string, string, string]> = [
  ["member, large, common word", "w_large", "u_member", common],
  ["member, large, rare word", "w_large", "u_member", "zygomorphic"],
  ["member, large, two words", "w_large", "u_member", `${common} ${vocabulary[1]!}`],
  ["member, large, short prefix", "w_large", "u_member", common.slice(0, 2)],
  ["member, large, phrase", "w_large", "u_member", `"${common} ${vocabulary[1]!}"`],
  ["member, large, nothing found", "w_large", "u_member", "qqqqzzzz"],
  ["guest, large, common word", "w_large", "u_guest", common],
  ["member, small, common word", "w_3", "u_member", common],
];
let worst = 0;
for (const [name, ws, user, query] of cases) {
  await search(pool, ws, user, query);
  const samples: number[] = [];
  let found = 0;
  for (let i = 0; i < runs; i++) {
    const [ms, answer] = await timed(() => search(pool, ws, user, query));
    samples.push(ms);
    found = answer.results.length;
  }
  const s = summarize(samples);
  worst = Math.max(worst, s.p95);
  out.push(`| ${name} | ${round(s.median)} | ${round(s.p95)} | ${found} |`);
}
out.push("", `Worst p95: ${round(worst)} ms (target: under 300 ms at the API).`);
console.log(out.join("\n"));
// KEEP=1 leaves the database for EXPLAIN, and prints its name.
if (process.env.KEEP === "1") {
  console.log(`Kept database ${db.name}.`);
  await pool.end();
} else await db.drop();
