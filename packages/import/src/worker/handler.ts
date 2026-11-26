import { LIMITS } from "../limits.ts";
import { because, type Reason } from "../reasons.ts";
import { readCsv } from "../readers/csv.ts";
import { readHtml } from "../readers/html.ts";
import { readMarkdown } from "../readers/markdown.ts";
import { Reporter } from "../report.ts";
import { decodeText } from "../text.ts";
import type { ParsedFile, ParseJob } from "../types.ts";

/** One file through its reader. Never throws: a failure is a value, so the parent can use the fallback. */
export type JobResult = { ok: true; file: ParsedFile; cost: number } | { ok: false; reason: Reason; backstop: boolean };

const OBJECT_COST = 400;

/** Estimated memory a result holds once it reaches the parent: objects as well as characters. */
export function estimateCost(file: ParsedFile): number {
  if (file.kind === "database") {
    let total = 0;
    for (const row of file.rows) {
      total += OBJECT_COST;
      for (const cell of row.raw) total += 64 + cell.length * 2;
    }
    return total;
  }
  let total = 0;
  const stack: unknown[] = [file.blocks];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") total += value.length * 2;
    else if (Array.isArray(value)) {
      total += 64;
      for (const item of value) stack.push(item);
    } else if (value !== null && typeof value === "object") {
      total += OBJECT_COST;
      // A link object is shared here but copied to each text node when crossing the worker boundary.
      for (const item of Object.values(value)) stack.push(item);
    }
  }
  return total;
}

export function parseJob(job: ParseJob): ParsedFile {
  const decoded = decodeText(job.bytes);
  const file = job.format === "markdown" ? readMarkdown(decoded.text, job.path) : job.format === "html" ? readHtml(decoded.text, job.path) : readCsv(decoded.text, job.path);
  if (decoded.replaced || decoded.encoding !== "utf-8") {
    const note = new Reporter(job.path);
    note.merge(file.report);
    if (decoded.replaced) note.add("encoding", "approximate", { reason: because("encoding-replaced") });
    else note.add("encoding", "exact", { reason: because("encoding-detected", { encoding: decoded.encoding }) });
    file.report = note.toItems();
  }
  return file;
}

export function handleJob(job: ParseJob): JobResult {
  try {
    const file = parseJob(job);
    const cost = estimateCost(file);
    if (cost > LIMITS.fileOutputCost) return { ok: false, reason: because("parse-too-large"), backstop: false };
    return { ok: true, file, cost };
  } catch (error) {
    return { ok: false, reason: error instanceof RangeError ? because("parse-too-deep") : because("parse-error", { message: (error as Error).message }), backstop: false };
  }
}
