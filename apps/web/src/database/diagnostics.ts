import { LIMITS, type DiagnosticCode } from "@workspace/formula";

/**
 * What each formula diagnostic says to a person (M3 PR 5b). `packages/formula` gives a stable code and parameters; the
 * words belong to the app (formula grammar, section 5). Every code has a message, so a new one can't reach the editor
 * unexplained: the record's type requires it.
 */
type Params = Readonly<Record<string, string | number>>;
/** No call has this many arguments (the grammar's limits): a maximum at or past it means "no upper bound". */
const ARGUMENT_LIMIT = LIMITS.arguments;
const text = (params: Params, key: string, fallback = "") => (params[key] === undefined ? fallback : String(params[key]));

export const MESSAGES: Readonly<Record<DiagnosticCode, (params: Params, nameOf: (id: string) => string) => string>> = {
  arity: (p) => {
    const min = Number(p["min"]);
    const max = Number(p["max"]);
    if (!Number.isInteger(min) || !Number.isInteger(max)) return "This function takes a different number of arguments.";
    // A function with no upper bound has a maximum past any formula's argument limit.
    const wants = min === max ? `${min}` : max >= ARGUMENT_LIMIT ? `at least ${min}` : `${min} to ${max}`;
    // "1 argument", "at least 1 argument", "0 to 1 argument": the noun follows the number next to it.
    const nearest = min === max || max >= ARGUMENT_LIMIT ? min : max;
    return `${text(p, "name")} takes ${wants} argument${nearest === 1 ? "" : "s"}, not ${text(p, "got")}.`;
  },
  "ambiguous-name": (p, nameOf) => {
    const names = text(p, "candidates")
      .split(",")
      .filter((c) => c !== "")
      .map(nameOf);
    return `More than one property is called [${text(p, "name")}]${names.length > 0 ? `: ${names.join(", ")}` : ""}. Rename one, or pick one by its id.`;
  },
  "ambiguous-power": () => "Add brackets to say what the power applies to: -2^2 could be (-2)^2 or -(2^2).",
  "bad-id-reference": () => "This reference by id isn't a property id.",
  "bad-reference-character": () => "A property name in brackets can't hold this character.",
  "bare-identifier": (p) => `“${text(p, "name")}” isn't a function or a value. Put a property's name in brackets: [${text(p, "name")}].`,
  "chained-comparison": () => "Comparisons can't be chained: write AND(a < b, b < c).",
  "chained-power": () => "Add brackets to say which power comes first.",
  "comma-between-numbers": () => "A comma separates arguments here. If you meant a decimal number, write it with a dot, such as 1.5.",
  "comma-in-stored": () => "Separate arguments with semicolons in a stored formula.",
  "double-equals": () => "Compare with a single =.",
  "empty-expression": () => "Something is missing here.",
  "empty-reference": () => "The brackets need a property's name.",
  "error-literal-case": () => "Write error values in capitals, such as #N/A.",
  "expected-close-paren": () => "A closing bracket ) is missing.",
  "ill-formed-unicode": () => "The formula holds a broken character.",
  "language-version": () => "This formula was written for a newer version of formulas. Update the app to change it.",
  "mixed-separators": () => "Separate arguments the same way throughout.",
  "name-in-stored": (p) => `[${text(p, "name")}] can't be saved by name.`,
  "nesting-too-deep": (p) => `Formulas can nest at most ${text(p, "limit")} levels deep.`,
  "nul-in-string": () => "Text can't hold a null character.",
  "number-bad-exponent": () => "This number's exponent is incomplete.",
  "number-overflow": () => "This number is too large.",
  "number-trailing-dot": () => "A number can't end in a dot.",
  "number-underflow": () => "This number is too small to be told apart from 0.",
  "percent-run-too-long": (p) => `At most ${text(p, "limit")} percent signs in a row.`,
  "prefix-run-too-long": (p) => `At most ${text(p, "limit")} signs in a row.`,
  "reference-too-long": () => "This property name is too long.",
  "reserved-syntax": () => "This is kept for a later version of formulas.",
  "source-too-long": (p) => `A formula can be at most ${text(p, "limit")} characters long.`,
  "space-before-paren": () => "Leave out the space between a function's name and its bracket.",
  "too-many-arguments": () => "Too many arguments.",
  "too-many-references": (p) => `A formula can refer to properties at most ${text(p, "limit")} times.`,
  "too-many-tokens": (p) => `This formula is too long: at most ${text(p, "limit")} parts.`,
  "typographic-character": () => "Use plain quotes and signs here, not typographic ones.",
  "unexpected-character": () => "This character can't be used here.",
  "unexpected-end": () => "The formula ends too soon.",
  "unexpected-token": () => "This doesn't fit here.",
  "unknown-function": (p) => `There's no function called ${text(p, "name")}.`,
  "unknown-id": () => "This refers to a property this database doesn't have.",
  "unresolved-name": (p) => `No property is called [${text(p, "name")}].`,
  "unsupported-error-literal": () => "This error value can't be written in a formula.",
  "unterminated-reference": () => "A closing ] is missing.",
  "unterminated-string": () => "A closing quote is missing.",
  "wrong-arrow": () => "Write >= or <=, not => or =<.",
};

/** A diagnostic's message; `nameOf` names a property by its id. */
export const messageOf = (code: DiagnosticCode, params: Params = {}, nameOf: (id: string) => string = (id) => id): string => MESSAGES[code](params, nameOf);
