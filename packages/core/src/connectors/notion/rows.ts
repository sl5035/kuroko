import { z } from "zod"
import { isoTimeSchema } from "../contract"
import { notionIdSchema } from "./names"

/** How far a query of a data source's rows by creation time has got. */
export const rowsReadSchema = z.strictObject({
  /** Notion's cursor for the next page of the query under way; null when that query starts. */
  next: z.string().min(1).nullable(),
  /** The creation time the query under way starts at, after Notion's cap of 10,000 rows ended the one before; null for the first. */
  from: isoTimeSchema.nullable(),
  /** The newest creation time among the rows taken, and the rows taken at it: a query begun again from it shows them again. */
  newest: z.strictObject({ at: isoTimeSchema, ids: z.array(notionIdSchema) }).nullable()
})
export type RowsRead = z.output<typeof rowsReadSchema>
