/**
 * What page links and mentions show: page titles and icons, and member names (M1 plan, step 7b). The document stores
 * only ids; the app keeps this store current, and every view of a link or mention re-renders when it changes, so a
 * renamed page shows its new title everywhere at once.
 */
export type PageRef = { id: string; title: string; icon: string | null };
/**
 * `pickable: false` is a name a mention already in a page may show but a new one can't pick: M1's members, who aren't
 * accounts (M2 PR 13b). Absent means pickable.
 */
export type MemberRef = { id: string; name: string; pickable?: boolean };

export class RefStore {
  private pages = new Map<string, PageRef>();
  private members = new Map<string, MemberRef>();
  private readonly listeners = new Set<() => void>();

  setPages(list: readonly PageRef[]): void {
    this.pages = new Map(list.map((p) => [p.id, p]));
    this.emit();
  }
  setMembers(list: readonly MemberRef[]): void {
    this.members = new Map(list.map((m) => [m.id, m]));
    this.emit();
  }
  page(id: string): PageRef | undefined {
    return this.pages.get(id);
  }
  member(id: string): MemberRef | undefined {
    return this.members.get(id);
  }
  allPages(): PageRef[] {
    return [...this.pages.values()];
  }
  /** The people a new mention may name. */
  allMembers(): MemberRef[] {
    return [...this.members.values()].filter((m) => m.pickable !== false);
  }
  /** Calls `listener` after every change. Returns a function that removes it. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const pageLabel = (page: PageRef | undefined): string => (page === undefined ? "Page unavailable" : page.title.trim() === "" ? "Untitled" : page.title);

/** A date mention's label: "Thu, Nov 26, 2026" for "2026-11-26"; the raw value if it isn't a real calendar date. */
export function dateLabel(iso: string, locale?: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (match === null) return iso;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return iso;
  return new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(date);
}

/** The local calendar date `offsetDays` from `now`, as YYYY-MM-DD. */
export function localDate(now: Date, offsetDays = 0): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
