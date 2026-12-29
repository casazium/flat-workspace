/** The person's own day, YYYY-MM-DD: the dates of a template's copy and what chat takes for today are theirs, not the server's. */
export function localDay(at: Date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(at.getFullYear(), 4)}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}
