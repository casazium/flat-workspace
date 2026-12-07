/**
 * Why a change was refused. `not_found` is used whenever the person can't see the thing at all, so a
 * refusal never tells them a page or workspace they can't read exists.
 */
export type Code = "not_found" | "forbidden" | "invalid" | "cycle" | "last_owner" | "too_large";

export type Verdict = { readonly ok: true } | { readonly ok: false; readonly code: Code; readonly reason: string };

export const OK: Verdict = { ok: true };

export const reject = (code: Code, reason: string): Verdict => ({ ok: false, code, reason });
