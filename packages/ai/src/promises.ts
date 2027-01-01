import { THING, wordsOf } from "./claims.ts";

/**
 * Whether an answer only says what it is going to change (decision 0182): "I'll create the database", "I propose to add
 * a row", or the call itself, written out for someone else to make. Read only where nothing was proposed, like a claim
 * (decision 0170), and in English only. Not where the answer asks the person something, or waits for their word.
 */
const HOW = "(?:(?:also|now|just|then|next|first|go ahead and|start by) )*";
/** Not "add up the rows" or "put it simply", which make nothing. */
const DO = "(?:add|create|make|build|set up|insert|append|submit|propose|rename|update|change|edit|write|mark|move|remove|replace)(?! up\\b)";
const DOING = "(?:adding|creating|making|building|setting up|inserting|appending|renaming|updating|changing|editing|writing|marking|moving|removing|replacing)(?! up\\b)";
/** What is changed comes soon after: "make this short" is of no page, whatever follows. */
const WHAT = `(?:(?: [^\\s,]+){0,7}? (?:${THING}|call|space|wiki|tracker)\\b| (?:it|them|this|these|that)\\s*(?:now|for you|too)?\\s*[.!]?$)`;
const any = (pattern: string) => new RegExp(pattern, "i");
const PROMISES = [
  any(`\\b(?:I(?:'ll| will|'m going to| am going to)|let me) ${HOW}(?:${DO}|${DOING})${WHAT}`),
  any(`\\b(?:I(?:'m| am)?|let me) ${HOW}(?:propose|proposing) ${HOW}(?:to ${DO}|${DOING})${WHAT}`),
  any(`\\bI(?:'m| am)? ${HOW}(?:propose|proposing) (?:the following|these|an?|this)${WHAT}`),
  any(`\\b(?:I'm|I am) ${HOW}${DOING}${WHAT}`),
  // "Creating the database now."
  any(`^${DOING}${WHAT}.{0,80}\\bnow\\b`),
];
/** The tools that change something, by the names only a model knows them by. */
const TOOLS = /\b(?:create_page|create_database|create_row|update_row|update_page|append_to_page|rename_page|add_calendar)\b/;
/** What waits for the person or for another day: "I'll add it if you like", "I'll update the page on Friday". */
const WAITS = /\b(?:if|unless|once|until|as soon as|let me know|when(?:ever)? you|(?:after|before) (?:you|I|we)|would|could|tomorrow|later|(?:on|by|next|this) (?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|week|month))\b/i;
/** A question to the person, wherever it stands. */
const ASKING = /\b(?:should|shall|would|could|can|do|does|did|which|what|who|where|when|how|is|are|may)\b[^.!?\n]*\?/i;
/** A text asked for may promise anything in its writer's name: "I'll update the page" in an email. Not where it goes in the app. */
const TEXT = /\b(?:e-?mails?|letters?|messages?|repl(?:y|ies)|drafts?|posts?|speech|scripts?|stor(?:y|ies)|announcements?|notes? to)\b/i;
const IN_THE_APP = /\b(?:pages?|databases?|tables?|rows?|wikis?|trackers?|lists?)\b/i;

export function promisesChange(answer: string, asked = ""): boolean {
  if (TOOLS.test(answer.slice(0, 20_000))) return !ASKING.test(wordsOf(answer).join("\n"));
  if ((TEXT.test(asked) && !IN_THE_APP.test(asked)) || /\?\s*$/.test(answer.slice(-200))) return false;
  const sentences = wordsOf(answer);
  return !ASKING.test(sentences.join("\n")) && sentences.some((s) => !WAITS.test(s) && s.split(/[:;]\s/).some((part) => PROMISES.some((r) => r.test(part.trim()))));
}
