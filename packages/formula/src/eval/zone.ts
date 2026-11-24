import { MAX_INSTANT, MIN_INSTANT } from "./calendar.ts";
import type { DateContext } from "./convert.ts";

/** Workspace time zones from server-sent data (design sections 6 and 9a). The evaluator never calls `Intl` or `Temporal`. */
export type ZoneData = {
  name: string;
  tzdataVersion: string;
  initialOffsetSec: number;
  /** Each transition applies from `atUtcMs` inclusive. */
  transitions: readonly { atUtcMs: number; offsetSec: number }[];
};

export type ZoneContext = DateContext & {
  /** The instant of a local wall-clock time: a skipped time moves to the next valid instant, a repeated one uses the earlier. */
  resolveLocal(localMs: number): number;
  /** One clock reading for the whole pass. */
  nowUtcMs: number;
};

export function createZoneContext(zone: ZoneData, nowUtcMs: number): ZoneContext {
  if (!Number.isSafeInteger(nowUtcMs) || nowUtcMs < MIN_INSTANT || nowUtcMs > MAX_INSTANT) throw new RangeError("the clock must be a whole in-range instant");
  if (!Number.isSafeInteger(zone.initialOffsetSec)) throw new RangeError("zone offsets must be whole seconds");
  const times: number[] = [];
  const offsets: number[] = [zone.initialOffsetSec];
  let maxOffset = zone.initialOffsetSec;
  let minOffset = zone.initialOffsetSec;
  for (const { atUtcMs, offsetSec } of zone.transitions) {
    if (!Number.isSafeInteger(atUtcMs) || !Number.isSafeInteger(offsetSec)) throw new RangeError("zone transitions must be whole numbers");
    if (times.length > 0 && atUtcMs <= times[times.length - 1]!) throw new RangeError("zone transitions must be strictly increasing");
    times.push(atUtcMs);
    offsets.push(offsetSec);
    if (offsetSec > maxOffset) maxOffset = offsetSec;
    if (offsetSec < minOffset) minOffset = offsetSec;
  }

  /** How many transitions have taken effect at this instant, which is also the index of its offset. */
  const indexAt = (ms: number) => {
    let low = 0;
    let high = times.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (times[middle]! <= ms) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  const resolveLocal = (localMs: number) => {
    // The earliest interval holding this local time wins. If none does, the time was skipped: use the first start after it.
    let next = Infinity;
    for (let i = indexAt(localMs - maxOffset * 1000); i <= times.length; i++) {
      const offset = offsets[i]! * 1000;
      const start = i === 0 ? -Infinity : times[i - 1]!;
      if (start + offset > localMs) {
        if (start < next) next = start;
      } else if (i === times.length || localMs - offset < times[i]!) {
        return localMs - offset;
      }
      if (start + minOffset * 1000 > localMs) break;
    }
    return next;
  };

  return {
    offsetSeconds: (ms) => offsets[indexAt(ms)]!,
    resolveLocal,
    promote: (days) => resolveLocal(days * 86_400_000),
    nowUtcMs,
  };
}
