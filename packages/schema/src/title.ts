import { PropertyId } from "./index.ts";

/**
 * The property id a database's row titles go by in formulas and rollups (M3 PR 5). A row's title lives on its page,
 * not in its cells, but the evaluator reads a title through a property of its database, and a rollup may show its
 * related rows' titles. So each database has one implied title property, whose id is derived from the database's id:
 * every device, and the server, derive the same one without storing it.
 *
 * The id is `p_` and 22 characters of a 128-bit hash of the database id (cyrb128), so it has a property id's shape
 * and, like a random one, never collides with another in practice. It isn't a secret: anyone who knows the database
 * id can derive it.
 */
export function titlePropertyId(databaseId: string): string {
  if (databaseId === "") throw new RangeError("a database id isn't empty");
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < databaseId.length; i++) {
    const k = databaseId.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  const bytes = new Uint8Array(16);
  new DataView(bytes.buffer).setUint32(0, h1 >>> 0);
  new DataView(bytes.buffer).setUint32(4, h2 >>> 0);
  new DataView(bytes.buffer).setUint32(8, h3 >>> 0);
  new DataView(bytes.buffer).setUint32(12, h4 >>> 0);
  const text = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const id = `p_${text}`;
  // 16 bytes are 22 base64url characters: the shape a property id needs.
  PropertyId.parse(id);
  return id;
}

/** The name a database's title property goes by in formulas and in a rollup's choice of what to read. */
export const TITLE_NAME = "Name";

/** A property as a formula refers to it: live, or deleted but still referable by id (formula grammar, section 4). */
export type FormulaReference = { id: string; name: string | null; state: "live" | "deleted" | "tombstone" };

/**
 * What a formula in `databaseId` may refer to (M3 PR 5b): the database's properties, deleted ones too, and its rows'
 * names under the title property, so `[Name]` reads a row's title. The server checks a formula's source against this
 * same list, so the device and the server resolve every name alike.
 */
export function formulaReferences(databaseId: string, properties: ReadonlyArray<{ id: string; name: string; deletedAt: string | null }>): FormulaReference[] {
  return [
    ...properties.map((p) => ({ id: p.id, name: p.name, state: p.deletedAt === null ? ("live" as const) : ("deleted" as const) })),
    { id: titlePropertyId(databaseId), name: TITLE_NAME, state: "live" as const },
  ];
}
