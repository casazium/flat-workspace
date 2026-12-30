import type { ToolSpec } from "./types.ts";

/** At most this much of what a model wrote is read. */
const MOST = 20_000;
/** How a model starts to think: "We need to find…", "The user asks…", "Need to create…", "Okay, let's…". */
const START = /^[\s*_>-]*(?:(?:okay|ok|so|now|hmm|well|thus|alright)\b[\s,.:]*){0,5}(?:we (?:need|have|should|must|could|might|are asked|already)\b|the user\b|(?:need|have) to\b|should (?:we|i)\b|let's\b|maybe\b|perhaps\b|i (?:need to|have to|should|must)\b)/i;
/** What the person wrote, given back: 'The user asks: "How do I import my notes?"' */
const QUOTED = /\b(?:(?:respond|reply|answer) to (?:the )?user|user(?:'s)? (?:is asking|asks?|asked|says?|said|wrote|writes|wants?|wanted|requests?|requested|message|question)\b|the user:)[^"“\n]{0,60}["“]([^"”\n]{10,200})/i;
/** The names of what its tools take, which nobody else writes. */
const INPUTS = /\b(?:parent|page|database|row)Id\b/;
/** Where the person speaks of tools: the AI apps they connect have the same ones, by the same names. */
const ABOUT_TOOLS = /\b(?:mcp|api|tools?)\b|\w_\w|\b\w+Id\b/i;
const plain = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Whether these are a model's thoughts and not an answer (decision 0188): it starts as thinking does, and either names
 * one of its tools or their inputs, or quotes to itself what the person wrote. Both, as "We need to find a venue" and
 * "The user says exports fail" may be the text that was asked for. English only.
 */
export function thinksAloud(words: string, tools: readonly Pick<ToolSpec, "name">[], asks: string): boolean {
  const text = words.slice(0, MOST).replace(/[\u2018\u2019]/g, "'");
  if (!START.test(text)) return false;
  const quoted = QUOTED.exec(text)?.[1];
  if (quoted !== undefined && plain(asks.replace(/[\u2018\u2019]/g, "'")).includes(plain(quoted).slice(0, 40))) return true;
  if (ABOUT_TOOLS.test(asks)) return false;
  const written = new Set(text.match(/\b[a-z]+(?:_[a-z]+)+\b/g));
  return INPUTS.test(text) || tools.some(({ name }) => written.has(name));
}
