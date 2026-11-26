import type { Schema } from "prosemirror-model";
import { schema } from "./schema.ts";

/**
 * A short fingerprint of our document schema: node and mark names, content expressions, groups and attributes with
 * their defaults. Local copies of pages are keyed by it (M1 plan, step 8), so a copy made under another schema is
 * dropped and reloaded from the server instead of being mounted. FNV-1a, so it runs the same in browsers and Node.
 */
export function schemaFingerprint(of: Schema = schema): string {
  const describe = (spec: { content?: string; group?: string; marks?: string; inline?: boolean; atom?: boolean; attrs?: Record<string, { default?: unknown }> }) => ({
    content: spec.content ?? null,
    group: spec.group ?? null,
    marks: spec.marks ?? null,
    inline: spec.inline === true,
    atom: spec.atom === true,
    attrs: Object.entries(spec.attrs ?? {}).map(([name, a]) => [name, "default" in a ? a.default ?? null : "required"]),
  });
  const parts: unknown[] = [];
  of.spec.nodes.forEach((name, spec) => parts.push(["node", name, describe(spec as never)]));
  of.spec.marks.forEach((name, spec) => parts.push(["mark", name, describe(spec as never)]));
  let hash = 0x811c9dc5;
  for (const ch of JSON.stringify(parts)) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}
