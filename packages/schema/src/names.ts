/**
 * What a property name may contain (docs/design/formula-grammar.md, sections 3 and 4). The list is written once,
 * here; the formula lexer imports it, so a name the schema accepts can always be written in a formula.
 */

export const MAX_PROPERTY_NAME_UNITS = 256;

/** Controls, surrogates, line and paragraph separators, and bidi controls. */
const CONTROLS = /[\p{Cc}\p{Cs}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
/** Ignorable, but emoji and several scripts need them. */
const KEPT_IGNORABLE = /[\u200C\u200D\p{Variation_Selector}]/u;
const VISIBLE_CATEGORY = /[\p{L}\p{N}\p{P}\p{S}]/u;
/** Letters and symbols that render as nothing. */
const BLANK_RENDERING: ReadonlySet<number> = new Set([0x115f, 0x1160, 0x3164, 0xffa0, 0x2800, 0xfffc, 0x1d159]);

export function isForbiddenNameChar(codePoint: number): boolean {
  const char = String.fromCodePoint(codePoint);
  return CONTROLS.test(char) || (IGNORABLE.test(char) && !KEPT_IGNORABLE.test(char));
}

function isVisibleChar(codePoint: number): boolean {
  return !BLANK_RENDERING.has(codePoint) && VISIBLE_CATEGORY.test(String.fromCodePoint(codePoint));
}

/**
 * The strict rule for names being written. Invalid names are rejected, never normalized. It depends on the engine's
 * Unicode tables, so it must not run on data being read: an older client mustn't fail on a name a newer server accepted.
 */
export function isValidPropertyName(name: string): boolean {
  if (name.length < 1 || name.length > MAX_PROPERTY_NAME_UNITS) return false;
  if (!name.isWellFormed() || name !== name.normalize("NFC") || name !== name.trim()) return false;
  let visible = false;
  for (const char of name) {
    const codePoint = char.codePointAt(0)!;
    if (isForbiddenNameChar(codePoint)) return false;
    visible ||= isVisibleChar(codePoint);
  }
  return visible;
}
