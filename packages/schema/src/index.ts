import { z } from "zod";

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

const Id = z.string().min(1);

const SelectOption = z.object({ id: Id, name: z.string().min(1), color: z.string().optional() });

/** A database property. Properties are typed and versioned. */
export const Property = z.discriminatedUnion("type", [
  z.object({ id: Id, name: z.string().min(1), version: z.number().int().nonnegative(), type: z.literal("text") }),
  z.object({
    id: Id,
    name: z.string().min(1),
    version: z.number().int().nonnegative(),
    type: z.literal("number"),
    format: z.enum(["plain", "percent", "currency"]).default("plain"),
  }),
  z.object({
    id: Id,
    name: z.string().min(1),
    version: z.number().int().nonnegative(),
    type: z.enum(["select", "multiSelect"]),
    options: z.array(SelectOption),
  }),
  z.object({ id: Id, name: z.string().min(1), version: z.number().int().nonnegative(), type: z.literal("date") }),
  z.object({ id: Id, name: z.string().min(1), version: z.number().int().nonnegative(), type: z.literal("checkbox") }),
  z.object({ id: Id, name: z.string().min(1), version: z.number().int().nonnegative(), type: z.literal("person") }),
  z.object({ id: Id, name: z.string().min(1), version: z.number().int().nonnegative(), type: z.literal("url") }),
  z.object({
    id: Id,
    name: z.string().min(1),
    version: z.number().int().nonnegative(),
    type: z.literal("relation"),
    targetDatabaseId: Id,
    /** Property on the target database that mirrors this one; kept consistent on the server. */
    backlinkPropertyId: Id.optional(),
  }),
  z.object({
    id: Id,
    name: z.string().min(1),
    version: z.number().int().nonnegative(),
    type: z.literal("formula"),
    /** Expression in our OpenFormula-based language. */
    expression: z.string(),
  }),
  z.object({
    id: Id,
    name: z.string().min(1),
    version: z.number().int().nonnegative(),
    type: z.literal("rollup"),
    relationPropertyId: Id,
    targetPropertyId: Id,
    aggregate: z.enum(["count", "sum", "average", "min", "max", "showAll"]),
  }),
]);
export type Property = z.infer<typeof Property>;

const Filter = z.object({
  propertyId: Id,
  operator: z.enum(["equals", "notEquals", "contains", "isEmpty", "isNotEmpty", "before", "after", "greaterThan", "lessThan"]),
  value: z.unknown().optional(),
});

const Sort = z.object({ propertyId: Id, direction: z.enum(["asc", "desc"]) });

/** A database view. Views are rows, not blobs. */
export const View = z.object({
  id: Id,
  databaseId: Id,
  name: z.string().min(1),
  type: ViewType,
  filters: z.array(Filter).default([]),
  sorts: z.array(Sort).default([]),
  /** Board views group by a select property. */
  groupByPropertyId: Id.optional(),
});
export type View = z.infer<typeof View>;
