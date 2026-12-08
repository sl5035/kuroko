import { z } from "zod"
import { isoTimeSchema, personRef } from "../contract"

/** The `source` of every event this connector yields. */
export const SOURCE = "notion"

// Notion writes an id dashed in its JSON and its addresses, and plain at the end of a link: compared or sent, it is one form.
const NOTION_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const PAGE = "page:"
// A time names its zone, or it is read in this Mac's own, and its day is one its month has: the runtime reads the 30th of
// February as the 2nd of March.
const zonedTimeSchema = z.iso.datetime({ offset: true })

/** A Notion id in the one form Kuroko keeps, 32 lower-case hexadecimal digits; null for a text that is no id. */
export function notionId(text: string): string | null {
  return NOTION_ID.test(text) ? text.replaceAll("-", "").toLowerCase() : null
}

/** A Notion id in the one form Kuroko keeps: 32 lower-case hexadecimal digits. */
export const notionIdSchema = z.string().regex(/^[0-9a-f]{32}$/)

/** The object id of a page, and of a database's row, which is a page. */
export function pageObjectId(id: string): string {
  return `${PAGE}${id}`
}

/** The page an object id names; null for one `pageObjectId` did not write. */
export function pageIdOf(objectId: string): string | null {
  const id = objectId.slice(PAGE.length)
  return objectId.startsWith(PAGE) && notionId(id) === id ? id : null
}

/** The id every event names a person by; null where there is nobody to name. */
export function personOf(userId: string | null | undefined): string | null {
  return userId === null || userId === undefined ? null : personRef(SOURCE, userId)
}

/** A time Notion writes, in the form every event's time has; null for one that names no zone or is no moment that form can write. */
export function momentOf(time: string): string | null {
  if (!zonedTimeSchema.safeParse(time).success) return null
  const moment = new Date(Date.parse(time)).toISOString()
  return isoTimeSchema.safeParse(moment).success ? moment : null
}
