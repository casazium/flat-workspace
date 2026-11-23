/** The proleptic Gregorian calendar over day numbers from 1970-01-01, with no `Date` or `Intl` (design section 6). */

export const MIN_DAY = -719162; // 0001-01-01
export const MAX_DAY = 2932896; // 9999-12-31
export const MIN_INSTANT = -62135596800000; // 0001-01-01T00:00:00.000Z
export const MAX_INSTANT = 253402300799999; // 9999-12-31T23:59:59.999Z
export const MS_PER_DAY = 86_400_000;

export type Civil = { year: number; month: number; day: number };

/** Works in 400-year eras of 146,097 days, with years starting in March so the leap day falls last. */
export function civilFromDays(days: number): Civil {
  const shifted = days + 719468;
  const era = Math.floor(shifted / 146097);
  const dayOfEra = shifted - era * 146097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1;
  const month = shiftedMonth < 10 ? shiftedMonth + 3 : shiftedMonth - 9;
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

const pad = (value: number, width: number) => String(value).padStart(width, "0");

export function formatDay(days: number): string {
  const { year, month, day } = civilFromDays(days);
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/** `YYYY-MM-DDTHH:mm:ss.sss` with the offset, or null when the local date falls outside years 1 to 9999. */
export function formatInstant(ms: number, offsetSeconds: number): string | null {
  const local = ms + offsetSeconds * 1000;
  const days = Math.floor(local / MS_PER_DAY);
  if (days < MIN_DAY || days > MAX_DAY) return null;
  const rest = local - days * MS_PER_DAY;
  const clock = `${pad(Math.floor(rest / 3_600_000), 2)}:${pad(Math.floor(rest / 60_000) % 60, 2)}:${pad(Math.floor(rest / 1000) % 60, 2)}.${pad(rest % 1000, 3)}`;
  const size = Math.abs(offsetSeconds);
  const seconds = size % 60;
  const zone = `${offsetSeconds < 0 ? "-" : "+"}${pad(Math.floor(size / 3600), 2)}:${pad(Math.floor(size / 60) % 60, 2)}${seconds === 0 ? "" : `:${pad(seconds, 2)}`}`;
  return `${formatDay(days)}T${clock}${zone}`;
}
