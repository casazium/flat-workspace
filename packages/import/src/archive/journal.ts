/**
 * Crash recovery for the import check (import-check plan, section 3). Before each file the page records "now checking
 * X"; a finished check clears it. A record left behind means the tab went down on X, so the next check can offer to
 * leave X out. Storage that refuses (private browsing, a full quota) just means no recovery, never a failed check.
 */
export type StorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export const JOURNAL_KEY = "import-check:checking";

export type Journal = { begin(path: string): void; end(): void; interrupted(): string | null };

export function journal(storage: StorageLike | null | undefined, key = JOURNAL_KEY): Journal {
  const quietly = <T>(fn: () => T, fallback: T): T => {
    try {
      return storage ? fn() : fallback;
    } catch {
      return fallback;
    }
  };
  return {
    begin: (path) => quietly(() => storage!.setItem(key, path), undefined),
    end: () => quietly(() => storage!.removeItem(key), undefined),
    interrupted: () => quietly(() => storage!.getItem(key), null),
  };
}
