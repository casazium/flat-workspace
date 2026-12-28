/**
 * How many rows a person asks a new table to have (decision 0179): "a database of 20 sample books", "a table with 12
 * rows". Read by patterns, in English, and only where one exact number is given for one table. It is only used to ask a
 * model once for rows that are missing, and only for a few: a small model loses count by one or two, while a number that
 * was no count of rows ("5 fruits and 5 vegetables") is seldom just above how many there are.
 */

/** At most this much of a message is read, and a table of more rows is taken as it comes: writing it again takes long. */
const MOST_READ = 4_000;
const [FEWEST_ROWS, MOST_ROWS] = [5, 200];
/** So much of a table may be missing for it to be a slip: 1 row of 5 to 9, 2 of 10, 4 of 20, 40 of 200. */
const SLIP = 0.2;

const WORDS: Readonly<Record<string, number>> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, "twenty-five": 25, thirty: 30, forty: 40, fifty: 50, "a dozen": 12, "a hundred": 100, "one hundred": 100,
};
/** Longest first, or "twenty" is read of "twenty-five". */
const N = `(\\d{1,3}|${Object.keys(WORDS).sort((a, b) => b.length - a.length).join("|")})(?![\\w,.:/%°+-]*[\\d%+]|[-–]\\w| ?(?:%|percent\\b|[-–] ?\\d|to \\w|or (?:so|more|fewer|less|\\d)|\\+))`;
/** What a table is made of besides its rows, and what a number may measure. */
const NOT_ROWS = String.raw`(?!(?:[\w-]+ ){0,2}(?:columns?|fields?|propert(?:y|ies)|headers?|headings?|options?|views?|tables?|databases?|years?|months? (?:of|old)|days? (?:of|old)|hours?|minutes?|dollars?|euros?|pages?|words?|sentences?|stars?)\b)`;
const TABLE = String.raw`(?:database|table|spreadsheet)`;
const SAMPLE = String.raw`(?:sample|example|fake|made-up|dummy|random|fictional|imaginary|invented|test)`;
const ROWS = String.raw`(?:rows|records|entries)`;
const PATTERNS = [
  new RegExp(String.raw`\b${N} ${NOT_ROWS}(?:(?!and |or |with )[a-z][\w-]* ){0,3}${ROWS}\b`, "gi"),
  new RegExp(String.raw`\b${TABLE} (?:[\w-]+ ){0,3}?(?:of|with|containing|holding|for|listing|that lists|that has|that contains) (?:the )?(?:exactly |precisely |all )?(?:[a-z]+est |top |first |last )?${N} ${NOT_ROWS}[a-z]`, "gi"),
  new RegExp(String.raw`\b${N} ${SAMPLE} [a-z]`, "gi"),
  new RegExp(String.raw`\b${N} ${NOT_ROWS}[a-z][\w-]* (?:[a-z][\w-]* ){0,2}(?:in|into|as) (?:a|one) (?:new )?${TABLE}\b`, "gi"),
  new RegExp(String.raw`\b(\d{1,3})-row ${TABLE}\b`, "gi"),
];
/** A number that is not meant exactly, or not for the whole table. */
const LOOSELY = /(?:\b(?:about|around|roughly|approximately|approx\.?|some|circa|at least|at most|up to|over|under|above|below|than|nearly|almost|maximum|max|minimum|min|between|between \d+ and|\d+ ?[-–]|from|to|or|plus|another|every|each|per|by|first|not|n['’]t)|[~≈<>$€£#])\s*$/i;
/** More than one table, or one that is there already. */
const OTHERS = /\b(?:tables|databases|spreadsheets)\b|\b(?:each|per|every)\b|\b(?:another|more|extra|additional) (?:[\w-]+ )?(?:rows?|records?|entries)\b|\b(?:two|three|four|both|\d+) (?:[\w-]+ )?(?:tables?|databases?)\b/i;

/** After the number: it is a limit, or the person thinks again. */
const LIMITED = /^[^.!?;]{0,40}?\b(?:at (?:most|least)|max(?:imum)?|min(?:imum)?|or (?:so|more|fewer|less)|actually|make it|make that)\b/i;
/** The rows are somewhere already, or some are left out: how many there should be isn't known, and a model mustn't make some up. */
const SOURCE = /\b(?:these|those|here|above|below|following|attached|existing|(?:this|that|my|our) (?:page|list|note|notes|text|file|data)|(?:my|our) (?:\w+ )?\d+|the (?:\w+ )?\d+ (?:[\w-]+ )?(?:rows|records|entries)|except|excluding|exclude|skip|skipping|ignore|ignoring|omit|omitting|without|minus|only|unless|duplicates?|(?:leave|leaving|left) out|from (?:the|my|our)(?= [a-z])|on the (?:[\w-]+ ){1,3}page|I (?:have |just |already )?(?:pasted|wrote|sent|listed|gave|made|have|own))\b/i;
/** A line of names is counted with the rows. */
const HEADER = /\b(?:(?:including|includes?|counting|with) (?:the |a |its )?head(?:er|ing)s?|head(?:er|ing)s?(?: row| line)? (?:included|counted))\b/i;
/** Sample data is made up anyway, wherever the table goes. */
const MADE_UP = new RegExp(String.raw`\b${N} ${SAMPLE} [a-z]`, "i");
/** One table and then another. */
const TWO = new RegExp(String.raw`\b${TABLE}\b.*\b(?:a|an|another|one) (?:[\w-]+ )?${TABLE}\b`, "i");

export function rowsAsked(message: string): number | null {
  // "12 rows, one for each month" is twelve in all, and "20 books, each with a title" is twenty.
  const text = message.slice(0, MOST_READ).replace(/\s+/g, " ").replace(/\beach (?=(?:one )?(?:with|having|has|should have)\b)/gi, "").replace(/\bone (?:row )?(?:for |per )(?:each |every )?/gi, "");
  if (!new RegExp(String.raw`\b${TABLE}\b`, "i").test(text) || OTHERS.test(text) || HEADER.test(text) || (SOURCE.test(text) && !MADE_UP.test(text)) || TWO.test(text)) return null;
  const found = new Set<number>();
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const written = match[1]!.toLowerCase();
      const at = match.index + match[0].toLowerCase().lastIndexOf(written);
      if (LOOSELY.test(text.slice(0, at)) || LIMITED.test(text.slice(at + written.length))) return null;
      found.add(WORDS[written] ?? Number(written));
    }
  }
  const [rows, other] = found;
  return rows === undefined || other !== undefined || rows < FEWEST_ROWS || rows > MOST_ROWS ? null : rows;
}

/** How many rows a new table is short of what was asked for, where that is so few that they were left out by a slip; else 0. */
export function rowsMissing(message: string, has: number): number {
  const asked = rowsAsked(message);
  return asked === null || has >= asked || asked - has > Math.floor(asked * SLIP) ? 0 : asked - has;
}

/** What the model reads, once in an answer, when its table is that many rows short. */
export const rowsAreMissing = (has: number, missing: number): string =>
  `Nothing was proposed yet: under its column names this table has ${has} rows, and the person asked for ${has + missing}. Make the call again with the whole table, and ${missing} more. If these are all the rows there are, make the same call again.`;
