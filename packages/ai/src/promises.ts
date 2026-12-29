import { THING, wordsOf } from "./claims.ts";

/**
 * Whether an answer only says what it is going to change (decision 0182): "I'll create the database", "I propose to add
 * a row", or the call itself, written out for someone else to make. Read only where nothing was proposed, like a claim
 * (decision 0170), and in English only. Not where the answer asks the person something, or waits for their word.
 */
const HOW = "(?:(?:also|now|just|then|next|first|go ahead and) )*";
const DO = "add|create|make|build|set up|insert|append|submit|propose|rename|update|change|edit|write|put|mark|set|move|remove|replace";
const DOING = "adding|creating|making|building|setting up|inserting|appending|renaming|updating|changing|editing|writing|putting|marking|setting|moving|removing|replacing";
const WHAT = `(?=.*\\b(?:${THING}|call|space|wiki|tracker|following|it|them|this|these)\\b)`;
const any = (pattern: string) => new RegExp(pattern, "i");
const PROMISES = [
  any(`\\bI(?:'ll| will|'m going to| am going to) ${HOW}(?:${DO})\\b${WHAT}`),
  any(`\\b(?:I|let me)(?:'m| am)? ${HOW}(?:propose|proposing|suggest|suggesting) ${HOW}(?:to (?:${DO})|${DOING})\\b${WHAT}`),
  any(`\\bI(?:'m| am)? ${HOW}(?:propose|proposing) (?:the following|these|an?|this) .*\\b(?:${THING})\\b`),
  any(`\\b(?:I'm|I am) ${HOW}(?:${DOING})\\b${WHAT}`),
];
/** The tools that change something, by the names only a model knows them by. */
const TOOLS = /\b(?:create_page|create_database|create_row|update_row|update_page|append_to_page|rename_page)\b/;
/** What waits for the person: "I'll add it if you like", "once you confirm, I'll create it". */
const WAITS = /\b(?:if|unless|once|when|whenever|until|after|before|as soon as|would|could|can|let me know)\b/i;
/** A question to the person, wherever it stands. */
const ASKING = /\b(?:should|shall|would|could|can|do|does|did|which|what|who|where|when|how|is|are|may)\b[^.!?\n]*\?/i;

export function promisesChange(answer: string): boolean {
  const sentences = wordsOf(answer);
  if (ASKING.test(sentences.join("\n")) || /\?\s*$/.test(answer)) return false;
  return TOOLS.test(answer.slice(0, 20_000)) || sentences.some((s) => !WAITS.test(s) && PROMISES.some((r) => r.test(s)));
}
