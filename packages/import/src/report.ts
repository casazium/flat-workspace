import { clean } from "./text.ts";
import type { Reason } from "./reasons.ts";
import type { Outcome, ReportItem } from "./types.ts";

const MAX_SAMPLES = 5;
const MAX_PRESERVED = 20;
const MAX_PRESERVED_CHARS = 200;

export type Note = { reason?: Reason | undefined; line?: number | undefined; preserved?: string | undefined };

/** Collects report items for one file, aggregated by (construct, outcome, reason). */
/** A short, valid excerpt: never cuts a character in half. */
function excerpt(value: string): string {
  let text = value.slice(0, MAX_PRESERVED_CHARS);
  const last = text.charCodeAt(text.length - 1);
  if (text.length === MAX_PRESERVED_CHARS && last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
  return clean(text);
}

export class Reporter {
  readonly file: string;
  private readonly items = new Map<string, ReportItem>();

  constructor(file: string) {
    this.file = file;
  }

  add(construct: string, outcome: Outcome, note: Note = {}): void {
    const reason = note.reason === undefined ? undefined : clean(note.reason.text);
    // The code is part of the key, so two codes that share a text under one construct stay apart.
    const key = JSON.stringify([construct, outcome, note.reason?.code ?? null, reason ?? null]);
    let item = this.items.get(key);
    if (!item) {
      item = { file: this.file, construct, outcome, count: 0, sampleLines: [] };
      if (reason !== undefined) {
        item.reason = reason;
        item.code = note.reason!.code;
      }
      this.items.set(key, item);
    }
    item.count++;
    if (note.line !== undefined && item.sampleLines.length < MAX_SAMPLES) item.sampleLines.push(note.line);
    if (note.preserved !== undefined) {
      item.preserved ??= [];
      if (item.preserved.length < MAX_PRESERVED) item.preserved.push(excerpt(note.preserved));
    }
  }

  merge(items: readonly ReportItem[]): void {
    for (const incoming of items) {
      const key = JSON.stringify([incoming.construct, incoming.outcome, incoming.code ?? null, incoming.reason ?? null]);
      const item = this.items.get(key);
      if (!item) {
        this.items.set(key, { ...incoming, file: this.file, sampleLines: [...incoming.sampleLines], ...(incoming.preserved ? { preserved: [...incoming.preserved] } : {}) });
        continue;
      }
      item.count += incoming.count;
      item.sampleLines = [...item.sampleLines, ...incoming.sampleLines].slice(0, MAX_SAMPLES);
      if (incoming.preserved) item.preserved = [...(item.preserved ?? []), ...incoming.preserved].slice(0, MAX_PRESERVED);
    }
  }

  toItems(): ReportItem[] {
    return [...this.items.values()].sort(compareItems);
  }
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const compareItems = (a: ReportItem, b: ReportItem): number =>
  cmp(a.file, b.file) || cmp(a.construct, b.construct) || cmp(a.outcome, b.outcome) || cmp(a.reason ?? "", b.reason ?? "") || cmp(a.code ?? "", b.code ?? "");
