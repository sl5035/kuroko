import { z } from "zod"
import { notionId } from "./names"

// A database row's text begins with its properties: a line for each that says something its reader sees in the row. What
// Notion works out (a formula, a rollup), keeps of the row itself (its times, its authors) or adds to its API is left out.

type NameOf = (id: string) => string | null

// What Notion calls a person or a bot where a people property names them; a group, which it may name too, is no user.
const USER = "user"
// A line of a row's text holds none of these.
const LINE_BREAK = /[\n\r\u2028\u2029]/

const textSchema = z.array(z.object({ plain_text: z.string() }))
const optionSchema = z.object({ name: z.string() })
/** Someone a people property names: a person or a bot by their id, or a group under a name of its own. */
const holderSchema = z.object({ object: z.string(), id: z.string(), name: z.string().nullish() })
/** A property of a type that is printed; one of any other type, or whose value does not fit its type, is left out. */
const propertySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("rich_text"), rich_text: textSchema }),
  z.object({ type: z.literal("number"), number: z.number().nullable() }),
  z.object({ type: z.literal("select"), select: optionSchema.nullable() }),
  z.object({ type: z.literal("status"), status: optionSchema.nullable() }),
  z.object({ type: z.literal("multi_select"), multi_select: z.array(optionSchema) }),
  z.object({ type: z.literal("date"), date: z.object({ start: z.string(), end: z.string().nullish() }).nullable() }),
  z.object({ type: z.literal("people"), people: z.array(holderSchema) }),
  z.object({ type: z.literal("checkbox"), checkbox: z.boolean() }),
  z.object({ type: z.literal("url"), url: z.string().nullable() }),
  z.object({ type: z.literal("email"), email: z.string().nullable() }),
  z.object({ type: z.literal("phone_number"), phone_number: z.string().nullable() }),
  z.object({ type: z.literal("unique_id"), unique_id: z.object({ prefix: z.string().nullish(), number: z.number().nullish() }) }),
  z.object({
    type: z.literal("verification"),
    verification: z.object({ state: z.string(), date: z.object({ end: z.string().nullish() }).nullish() }).nullable()
  })
])
type Property = z.output<typeof propertySchema>
type Holder = z.output<typeof holderSchema>

/** A row's properties as the lines its text begins with, `Name: value` by name, leaving out its title and what says nothing. */
export function propertyLines(properties: Readonly<Record<string, unknown>>, nameOf: NameOf): string[] {
  return printedProperties(properties).flatMap(([name, property]) => {
    const value = oneLine(valueText(property, nameOf))
    return value === "" ? [] : [`${oneLine(name)}: ${value}`]
  })
}

/** The people a row's people properties name, each by their id once. */
export function usersOf(properties: Readonly<Record<string, unknown>>): string[] {
  const ids = printedProperties(properties).flatMap(([, property]) =>
    property.type === "people" ? property.people.filter((holder) => holder.object === USER).map((holder) => notionId(holder.id)) : []
  )
  return [...new Set(ids.filter((id) => id !== null))]
}

/** The properties of a type that is printed and whose values fit it, by name. */
function printedProperties(properties: Readonly<Record<string, unknown>>): [string, Property][] {
  // Code point by code point, as UTF-8 orders them: `sort` compares UTF-16 units, which part from it past the basic plane.
  return Object.entries(properties)
    .sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    .flatMap(([name, value]): [string, Property][] => {
      const property = propertySchema.safeParse(value)
      return property.success ? [[name, property.data]] : []
    })
}

/** What a property says; "" where it says nothing. */
function valueText(property: Property, nameOf: NameOf): string {
  switch (property.type) {
    case "rich_text":
      return property.rich_text.map((run) => run.plain_text).join("")
    case "number":
      return property.number === null ? "" : String(property.number)
    case "select":
      return property.select?.name ?? ""
    case "status":
      return property.status?.name ?? ""
    case "multi_select": {
      const names = property.multi_select.map((option) => oneLine(option.name))
      return joined(names, ", ")
    }
    case "date":
      return joined([property.date?.start, property.date?.end], " to ")
    case "people":
      return property.people.map((holder) => holderName(holder, nameOf)).join(", ")
    case "checkbox":
      return property.checkbox ? "yes" : "no"
    case "url":
      return property.url ?? ""
    case "email":
      return property.email ?? ""
    case "phone_number":
      return property.phone_number ?? ""
    case "unique_id": {
      const { prefix, number } = property.unique_id
      return number === null || number === undefined ? "" : joined([prefix, String(number)], "-")
    }
    case "verification": {
      const { verification } = property
      if (verification?.state !== "verified") return ""
      const end = verification.date?.end ?? ""
      return end === "" ? "verified" : `verified until ${end}`
    }
  }
}

/** A person by the name asked for by their id, a group by its own, and either as someone where it has none. */
function holderName({ object, id, name }: Holder, nameOf: NameOf): string {
  const person = notionId(id)
  const given = oneLine((object === USER ? (person === null ? null : nameOf(person)) : name) ?? "")
  return given === "" ? "someone" : given
}

/** A text on one line: each of its lines trimmed, and those that hold anything joined by a space. */
function oneLine(text: string): string {
  const lines = text.split(LINE_BREAK).map((line) => line.trim())
  return joined(lines, " ")
}

/** The parts that hold any text, joined. */
function joined(parts: readonly (string | null | undefined)[], separator: string): string {
  return parts.filter((part) => part !== null && part !== undefined && part !== "").join(separator)
}
