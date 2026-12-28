/**
 * How many rows a person asks a new table to have (decision 0179): "a database of 20 sample books", "a table with 12
 * rows". Read by patterns, in English, and only where one exact number is given for one table. It is only used to ask a
 * model once whether it lost count, so a wrong guess costs another try.
 */

/** At most this much of a message is read, and a table of more rows is taken as it comes: writing it again takes long. */
const MOST_READ = 4_000;
const MOST_ROWS = 200;

const WORDS: Readonly<Record<string, number>> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, "twenty-five": 25, thirty: 30, forty: 40, fifty: 50, "a dozen": 12, "a hundred": 100, "one hundred": 100,
};
/** Longest first, or "twenty" is read of "twenty-five". */
const N = `(\\d{1,3}|${Object.keys(WORDS).sort((a, b) => b.length - a.length).join("|")})(?![\\w,.:/%°+-]*[\\d%+]|[-–]\\w| ?(?:%|percent\\b|[-–] ?\\d|to \\d|or (?:so|more|fewer|less|\\d)|\\+))`;
/** What a table is made of besides its rows, and what a number may measure. */
const NOT_ROWS = String.raw`(?!(?:[\w-]+ ){0,2}(?:columns?|fields?|propert(?:y|ies)|headers?|headings?|options?|views?|tables?|databases?|years?|months? (?:of|old)|days? (?:of|old)|hours?|minutes?|dollars?|euros?|pages?|words?|sentences?|stars?)\b)`;
const TABLE = String.raw`(?:database|table|spreadsheet)`;
const SAMPLE = String.raw`(?:sample|example|fake|made-up|dummy|random|fictional|imaginary|invented|test)`;
const ROWS = String.raw`(?:rows|records|entries)`;
const PATTERNS = [
  new RegExp(String.raw`\b${N} ${NOT_ROWS}(?:(?!and |or |with )[a-z][\w-]* ){0,3}${ROWS}\b`, "gi"),
  new RegExp(String.raw`\b${TABLE} (?:[\w-]+ ){0,3}?(?:of|with|containing|holding|for|listing|that lists|that has) (?:the |my |our )?(?:[a-z]+est |top |first |last )?${N} ${NOT_ROWS}[a-z]`, "gi"),
  new RegExp(String.raw`\b${N} ${SAMPLE} [a-z]`, "gi"),
];
/** A number that is not meant exactly, or not for the whole table. */
const LOOSELY = /(?:\b(?:about|around|roughly|approximately|approx\.?|some|circa|at least|at most|up to|over|under|above|below|than|nearly|almost|maximum|max|minimum|min|between|between \d+ and|from|to|or|plus|another|every|each|per|by|first|not|n['’]t)|[~≈<>$€£#])\s*$/i;
/** More than one table, or one that is there already. */
const OTHERS = /\b(?:tables|databases|spreadsheets)\b|\b(?:each|per|every)\b|\b(?:another|more|extra|additional) (?:[\w-]+ )?(?:rows?|records?|entries)\b|\b(?:two|three|four|both|\d+) (?:[\w-]+ )?(?:tables?|databases?)\b/i;

export function rowsAsked(message: string): number | null {
  // "12 rows, one for each month" is twelve in all.
  const text = message.slice(0, MOST_READ).replace(/\s+/g, " ").replace(/\bone (?:row )?(?:for |per )(?:each |every )?/gi, "");
  if (!new RegExp(String.raw`\b${TABLE}\b`, "i").test(text) || OTHERS.test(text)) return null;
  const found = new Set<number>();
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const written = match[1]!.toLowerCase();
      const at = match.index + match[0].toLowerCase().lastIndexOf(written);
      if (LOOSELY.test(text.slice(0, at))) return null;
      found.add(WORDS[written] ?? Number(written));
    }
  }
  const [rows, other] = found;
  return rows === undefined || other !== undefined || rows < 2 || rows > MOST_ROWS ? null : rows;
}

/** What the model reads, once in an answer, when its table has another number of rows. */
export const rowsAreOff = (has: number, asked: number): string =>
  `Nothing was proposed yet: under its column names this table has ${has} ${has === 1 ? "row" : "rows"}, and the person asked for ${asked}. Make the call again with the whole table, ${has < asked ? `and ${asked - has} more` : `less ${has - asked}`}. If these are all the rows there are, make the same call again.`;
