import type { Role } from "@workspace/access";
import { READABLE_PAGES_SQL } from "@workspace/db/access";
import { blank, MAX_QUERY_CHARS, parseQuery, snippet, termsMatched, whichMatch, type Segment, type Term } from "@workspace/search";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { LinkLimiter } from "../links.ts";
import type { Block, Cell } from "./text.ts";

/**
 * `POST /api/search` (M1b PR 2; docs/design/m1b-workspace.md, "Search: the answer"; decision 0073). The words come in
 * the body, never the address, so they reach no log. Access is checked in the statement that matches: the pages the
 * person may read (READABLE_PAGES_SQL, held equal to packages/access) are picked out first, then their words matched,
 * so nothing about a page they can't read is told, counted or ranked.
 */
export class SearchError extends Error {
  override name = "SearchError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** At most this many results. */
export const MAX_RESULTS = 30;
/** A search is stopped after this long. */
export const SEARCH_TIMEOUT_MS = 2_000;
/** Searches one person may make a minute. */
export const SEARCHES_PER_MINUTE = 60;
/** Pages looked at for a query with a phrase, of which those where it stands together are kept. */
const PHRASE_CANDIDATES = 90;

export type SearchResult = {
  pageId: string;
  title: string;
  kind: "page" | "database" | "row";
  /** The block to open at; null when the match is in the title or a cell. */
  blockId: string | null;
  /** The text around the match; empty when the match is the title alone. */
  snippet: Segment[];
};
export type SearchAnswer = { results: SearchResult[]; preparing: boolean };

type Found = { page_id: string; title: string; kind: SearchResult["kind"]; cells: Cell[]; blocks: Block[] };

/** Where in the page to show: the block where the most words match, the first such; else a cell; else none. */
function placeOf(found: Found, terms: readonly Term[]): Pick<SearchResult, "blockId" | "snippet"> {
  let best: { at: [string | null, string]; n: number } | null = null;
  for (const block of found.blocks) {
    const n = termsMatched(blank(block[1]), terms);
    if (n > (best?.n ?? 0)) best = { at: block, n };
  }
  if (best !== null) return { blockId: best.at[0], snippet: snippet(best.at[1], terms) };
  for (const [, text] of found.cells) if (termsMatched(blank(text), terms) > 0) return { blockId: null, snippet: snippet(text, terms) };
  return { blockId: null, snippet: [] };
}

/** Whether every phrase stands together somewhere: in the title, a cell or a block. The index only knew its pairs. */
function phrasesHold(found: Found, terms: readonly Term[]): boolean {
  const phrases = terms.filter((t) => t.kind === "phrase");
  if (phrases.length === 0) return true;
  const held = phrases.map(() => false);
  for (const text of [found.title, ...found.cells.map((c) => c[1]), ...found.blocks.map((b) => b[1])]) {
    whichMatch(blank(text), phrases).forEach((yes, i) => {
      if (yes) held[i] = true;
    });
    if (held.every(Boolean)) return true;
  }
  return false;
}

/** The person's search of a workspace. Words are data: each is quoted into the query as a word, never as syntax. */
export async function search(pool: pg.Pool, workspaceId: string, userId: string, query: string): Promise<SearchAnswer> {
  const terms = parseQuery(query);
  if (terms.length === 0) return { results: [], preparing: false };
  const prefixes = terms.flatMap((t) => (t.kind === "prefix" ? [t.word] : []));
  const exact = [...new Set(terms.flatMap((t) => (t.kind === "phrase" ? t.grams : [])))];
  const limit = exact.length > 0 ? PHRASE_CANDIDATES : MAX_RESULTS;
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // Which pages match is worked out without nested loops: right after an import Postgres takes thousands of pages for a
    // few, and would compare every matching page with every readable one (decision 0168). The few found are then read.
    await client.query(`SET LOCAL statement_timeout = ${SEARCH_TIMEOUT_MS}; SET LOCAL enable_nestloop = off; SET LOCAL jit = off`);
    const matched = await client.query<{ ids: string[]; preparing: boolean }>(
      `WITH readable AS MATERIALIZED (${READABLE_PAGES_SQL}),
       q AS MATERIALIZED (SELECT array_to_string(ARRAY(SELECT quote_literal(w) || ':*' FROM unnest($3::text[]) w) || ARRAY(SELECT quote_literal(w) FROM unnest($4::text[]) w), ' & ')::tsquery AS q),
       found AS (
         SELECT t.page_id, ts_rank(t.words, (SELECT q FROM q)) AS rank
         FROM readable r JOIN app.page_words t ON t.page_id = r.id
         WHERE t.workspace_id = $1 AND t.words @@ (SELECT q FROM q)
         ORDER BY rank DESC, t.page_id LIMIT $5
       )
       SELECT ARRAY(SELECT page_id FROM found ORDER BY rank DESC, page_id) AS ids,
              EXISTS (SELECT 1 FROM app.page_text_due d JOIN readable r ON r.id = d.page_id WHERE NOT d.fresh) AS preparing`,
      [workspaceId, userId, prefixes, exact, limit],
    );
    const { ids, preparing } = matched.rows[0]!;
    await client.query("SET LOCAL enable_nestloop = on");
    const { rows } = await client.query<Found>(
      `SELECT p.id AS page_id, p.title, p.kind, t.cells, t.blocks
       FROM unnest($1::text[]) WITH ORDINALITY f (id, at) JOIN app.page p ON p.id = f.id JOIN app.page_text t ON t.page_id = f.id
       ORDER BY f.at`,
      [ids],
    );
    await client.query("COMMIT");
    const results = rows
      .filter((f) => phrasesHold(f, terms))
      .slice(0, MAX_RESULTS)
      .map((f): SearchResult => ({ pageId: f.page_id, title: f.title, kind: f.kind, ...placeOf(f, terms) }));
    return { results, preparing };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if ((error as { code?: string }).code === "57014") throw new SearchError(503, "the search took too long; try more words");
    throw error;
  } finally {
    client.release();
  }
}

export type SearchDeps = {
  pool: pg.Pool;
  session: (request: FastifyRequest) => Promise<{ userId: string; workspaceId: string; role: Role }>;
  limiter?: LinkLimiter;
};

export function registerSearch(app: FastifyInstance, { pool, session, limiter = new LinkLimiter({ max: SEARCHES_PER_MINUTE }) }: SearchDeps): void {
  app.post<{ Body: { query: string } }>(
    "/api/search",
    { schema: { body: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", maxLength: MAX_QUERY_CHARS } } } } },
    async (request, reply) => {
      // The schema counts characters as code points; the field and parseQuery count UTF-16 units, as here.
      if (request.body.query.length > MAX_QUERY_CHARS) throw new SearchError(400, `a search is at most ${MAX_QUERY_CHARS} characters`);
      const s = await session(request);
      if (!limiter.allow(s.userId)) throw new SearchError(429, "too many searches; try again in a minute");
      // Never kept by a browser or a proxy: it names pages.
      void reply.header("cache-control", "no-store");
      return search(pool, s.workspaceId, s.userId, request.body.query);
    },
  );
}
