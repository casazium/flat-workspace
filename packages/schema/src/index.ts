import { z } from "zod";

import { isValidPropertyName, MAX_PROPERTY_NAME_UNITS } from "./names.ts";

export { isForbiddenNameChar, isValidPropertyName, MAX_PROPERTY_NAME_UNITS } from "./names.ts";

/** Block types in the MVP editor (proposal v3, "MVP scope"). */
export const blockTypes = [
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "todo",
  "toggle",
  "quote",
  "code",
  "callout",
  "divider",
  "image",
  "file",
  "table",
  "pageLink",
  "linkCard",
] as const;
export const BlockType = z.enum(blockTypes);
export type BlockType = z.infer<typeof BlockType>;

/** Database property types in the MVP. */
export const propertyTypes = [
  "text",
  "number",
  "select",
  "multiSelect",
  "date",
  "checkbox",
  "person",
  "url",
  "relation",
  "formula",
  "rollup",
] as const;
export const PropertyType = z.enum(propertyTypes);
export type PropertyType = z.infer<typeof PropertyType>;

/** View types in the MVP. Calendar, timeline and gallery come after the beta. */
export const viewTypes = ["table", "board"] as const;
export const ViewType = z.enum(viewTypes);
export type ViewType = z.infer<typeof ViewType>;

/** Ids, references and names must contain a visible character; whitespace-only values are rejected, not trimmed. */
const NonBlank = z.string().min(1).regex(/\S/, "must contain a non-space character");
const Id = NonBlank;
const Name = NonBlank;

/** Zod's `.max()` doesn't count UTF-16 units for text with emoji, so limits defined in units are checked directly. */
const withinUnits = (max: number) => (text: string) => text.length <= max;

/**
 * A property id: at least 128 random bits, so clients can create one offline, and never reused. Formulas store it,
 * so its shape can't need escaping and can't be something a person would type by accident.
 */
export const PropertyId = z.string().regex(/^p_[A-Za-z0-9_-]{22,61}$/, "must be p_ followed by 22 to 61 id characters");

/**
 * A property name as read from storage or sync. Deliberately lenient: the strict rule depends on the engine's Unicode
 * tables, and an older client must not fail on a name a newer server accepted.
 */
export const PropertyName = z
  .string()
  .min(1)
  .refine(withinUnits(MAX_PROPERTY_NAME_UNITS), `must be at most ${MAX_PROPERTY_NAME_UNITS} UTF-16 units`)
  .refine((name) => name.isWellFormed(), "must be well-formed Unicode");

/** A property name being written. Invalid names are rejected, never normalized. */
export const PropertyNameInput = PropertyName.refine(isValidPropertyName, "must be a valid property name");

const SelectOption = z.object({ id: Id, name: Name, color: z.string().optional() });

/** Options of one select property, with unique ids. */
const SelectOptions = z.array(SelectOption).superRefine((options, ctx) => {
  const seen = new Set<string>();
  options.forEach((option, index) => {
    if (seen.has(option.id)) {
      ctx.addIssue({ code: "custom", message: `duplicate option id "${option.id}"`, path: [index, "id"] });
    }
    seen.add(option.id);
  });
});

/** Fields every property has. `deletedAt` marks a soft delete, so undo works and stored formula references keep their meaning. */
const propertyBase = {
  id: PropertyId,
  name: PropertyName,
  version: z.number().int().nonnegative(),
  deletedAt: z.iso.datetime().nullable().default(null),
};

/** A database property. Properties are typed and versioned. A formula's source is in `FormulaDefinition`. */
export const Property = z.discriminatedUnion("type", [
  z.object({ ...propertyBase, type: z.literal("text") }),
  z.object({ ...propertyBase, type: z.literal("number"), format: z.enum(["plain", "percent", "currency"]).default("plain") }),
  z.object({ ...propertyBase, type: z.enum(["select", "multiSelect"]), options: SelectOptions }),
  z.object({ ...propertyBase, type: z.literal("date") }),
  z.object({ ...propertyBase, type: z.literal("checkbox") }),
  z.object({ ...propertyBase, type: z.literal("person") }),
  z.object({ ...propertyBase, type: z.literal("url") }),
  z.object({
    ...propertyBase,
    type: z.literal("relation"),
    targetDatabaseId: Id,
    /** Property on the target database that mirrors this one; kept consistent on the server. */
    backlinkPropertyId: PropertyId.optional(),
  }),
  z.object({ ...propertyBase, type: z.literal("formula") }),
  z.object({
    ...propertyBase,
    type: z.literal("rollup"),
    relationPropertyId: PropertyId,
    targetPropertyId: PropertyId,
    aggregate: z.enum(["count", "sum", "average", "min", "max", "showAll"]),
  }),
]);
export type Property = z.infer<typeof Property>;

export const MAX_FORMULA_SOURCE_UNITS = 40_000;

/**
 * A formula's definition: a separate synced record, so its source can be scoped to members. This checks shape only;
 * `validateStored` in `@workspace/formula` and the server check that the source is a valid formula.
 */
export const FormulaDefinition = z.object({
  propertyId: PropertyId,
  /** Immutable. Scopes the sync stream. */
  databaseId: Id,
  languageVersion: z.number().int().positive(),
  /** Stored form, in UTF-16 units. "" means no formula yet. */
  source: z.string().refine(withinUnits(MAX_FORMULA_SOURCE_UNITS), `must be at most ${MAX_FORMULA_SOURCE_UNITS} UTF-16 units`),
  /** Assigned only by the server, starting at 0. Separate from `Property.version`. */
  rev: z.number().int().nonnegative(),
  /** An admin turned this formula off; it isn't evaluated. */
  disabled: z.boolean(),
  updatedBy: Id.nullable(),
  updatedAt: z.iso.datetime(),
});
export type FormulaDefinition = z.infer<typeof FormulaDefinition>;

const Filter = z.object({
  propertyId: PropertyId,
  operator: z.enum(["equals", "notEquals", "contains", "isEmpty", "isNotEmpty", "before", "after", "greaterThan", "lessThan"]),
  value: z.unknown().optional(),
});

const Sort = z.object({ propertyId: PropertyId, direction: z.enum(["asc", "desc"]) });

/** A database view. Views are rows, not blobs. */
export const View = z
  .object({
    id: Id,
    databaseId: Id,
    name: Name,
    type: ViewType,
    filters: z.array(Filter).default([]),
    sorts: z.array(Sort).default([]),
    /** Board views group by a select property, so a board must name one; a table may. */
    groupByPropertyId: PropertyId.optional(),
  })
  .superRefine((view, ctx) => {
    if (view.type === "board" && view.groupByPropertyId === undefined) {
      ctx.addIssue({ code: "custom", message: "a board view needs groupByPropertyId", path: ["groupByPropertyId"] });
    }
  });
export type View = z.infer<typeof View>;
