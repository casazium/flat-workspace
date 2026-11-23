import { isForbiddenNameChar, isValidPropertyName, MAX_PROPERTY_NAME_UNITS } from "@workspace/schema";
import { clean } from "../text.ts";

const BREAKS: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0d, 0x85, 0x2028, 0x2029]);

/** Cut to a length without splitting a surrogate pair. */
function cutUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * A column header as a valid property name, or "" if nothing visible survives. The order matters (design section 1):
 * stripping before NFC, because a removed character can sit between a letter and its accent.
 */
export function sanitizeName(header: string): string {
  let kept = "";
  for (const char of clean(header)) {
    const codePoint = char.codePointAt(0)!;
    if (BREAKS.has(codePoint)) kept += " ";
    else if (!isForbiddenNameChar(codePoint)) kept += char;
  }
  const name = cutUnits(kept.normalize("NFC").trim(), MAX_PROPERTY_NAME_UNITS).trim();
  return isValidPropertyName(name) ? name : "";
}

/** `name (k)`, cutting the name if needed so the result still fits. */
export function withSuffix(name: string, k: number): string {
  const suffix = ` (${k})`;
  return `${cutUnits(name, MAX_PROPERTY_NAME_UNITS - suffix.length).trimEnd()}${suffix}`;
}
