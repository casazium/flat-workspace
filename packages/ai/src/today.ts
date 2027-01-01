const DAY_MS = 86_400_000;
const NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const written = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * The person's own day, YYYY-MM-DD, as their browser says it, or the server's where it says none that can be: no
 * place on Earth is more than a day from UTC's date.
 */
export function dayOf(said: unknown, now: Date): string {
  const server = written(now.getTime());
  if (typeof said !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(said)) return server;
  const at = Date.parse(said);
  return !Number.isNaN(at) && written(at) === said && Math.abs(at - Date.parse(server)) <= DAY_MS ? said : server;
}

/**
 * What a model is told of the day (decision 0181). It knows no date by itself, and works the days of a week out wrong,
 * so both weeks are written out. They begin on Monday. It took "next month" for this one, too (decision 0208).
 */
export function todayLine(day: string): string {
  const at = Date.parse(day);
  const weekday = new Date(at).getUTCDay();
  const monday = at - ((weekday + 6) % 7) * DAY_MS;
  const week = (from: number) => `${written(from)} to ${written(from + 6 * DAY_MS)}`;
  const month = (by: number) => new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" }).format(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 + by, 1));
  return `Today is ${NAMES[weekday]}, ${day}. This week is ${week(monday)}, and next week ${week(monday + 7 * DAY_MS)}. This month is ${month(0)}, and next month ${month(1)}.`;
}
