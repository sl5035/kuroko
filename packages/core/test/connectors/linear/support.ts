import fs from "node:fs"
import path from "node:path"
import { buildSchema, getNamedType, isNonNullType, isObjectType, Kind, parse, type GraphQLObjectType, type SelectionSetNode } from "graphql"
import { z } from "zod"
import { QUERIES } from "../../../src/connectors/linear/queries"

/** Linear's schema as its repository publishes it, taken for sound: what a test checks against it is the connector's own. */
export const SCHEMA = buildSchema(fs.readFileSync(path.resolve(import.meta.dirname, "vendor/schema.graphql"), "utf8"), {
  assumeValid: true
})

// What Linear's schema lets be null and the connector takes no null for: a comment on no issue has no parent to name.
const NEVER_NULL: ReadonlySet<string> = new Set(["Comment.issue", "Comment.issueId"])

/** The names at one level of a reply, each with the names under it; null under a name that has none. */
export interface Names {
  [name: string]: Names | null
}

/**
 * What a query asks for at a place, level by level, a fragment's fields among those of the field it is spread in. A name
 * ends in `?` where Linear's schema lets the field be null.
 */
export function askedAt(place: string): Names {
  const [name, ...fields] = place.split(".")
  const query = Object.values(QUERIES).find((one) => one.name === name)
  const root = SCHEMA.getQueryType()
  if (query === undefined || !isObjectType(root)) throw new Error(`${place} names no query, or the schema has no query type`)
  const document = parse(query.text)
  const fragments = new Map(
    document.definitions.flatMap((one) => (one.kind === Kind.FRAGMENT_DEFINITION ? [[one.name.value, one.selectionSet] as const] : []))
  )
  const under = (asked: SelectionSetNode, parent: GraphQLObjectType): Names => {
    const names: Names = {}
    for (const selection of asked.selections) {
      if (selection.kind !== Kind.FIELD) {
        const fragment = selection.kind === Kind.FRAGMENT_SPREAD ? fragments.get(selection.name.value) : undefined
        if (fragment === undefined) throw new Error(`the walk cannot follow the ${selection.kind} under ${parent.name}`)
        Object.assign(names, under(fragment, parent))
        continue
      }
      const told = `${parent.name}.${selection.name.value}`
      const field = parent.getFields()[selection.name.value]
      if (field === undefined) throw new Error(`${told} is no field of Linear's schema`)
      const type = getNamedType(field.type)
      const marked = isNonNullType(field.type) || NEVER_NULL.has(told) ? field.name : `${field.name}?`
      if (selection.selectionSet === undefined) names[marked] = null
      else if (isObjectType(type)) names[marked] = under(selection.selectionSet, type)
      else throw new Error(`${told} is asked for fields and is no object`)
    }
    return names
  }
  const operation = document.definitions.find((one) => one.kind === Kind.OPERATION_DEFINITION)
  if (operation === undefined) throw new Error(`the text of ${query.name} holds no operation`)
  return fields.reduce(
    (names, field) => {
      const below = names[field]
      if (below === undefined || below === null) throw new Error(`${place} is no place of its query that holds fields`)
      return below
    },
    under(operation.selectionSet, root)
  )
}

/**
 * Each level at which a schema does not read what is asked for there, told with the names on both sides, a `?` on one that
 * may be null. What a schema reads as unknown is read apart, by a schema of its own, and is not followed.
 */
export function partings(schema: z.core.$ZodType, asked: Names | null, at: string): string[] {
  if (schema instanceof z.ZodUnknown) return []
  if (schema instanceof z.ZodArray) return partings(schema.element, asked, at)
  if (schema instanceof z.ZodNullable) return partings(schema.unwrap(), asked, at)
  if (schema instanceof z.ZodPipe) return partings(schema.in, asked, at)
  const members = schema instanceof z.ZodObject ? Object.entries<z.core.$ZodType>(schema.shape) : []
  const marked = members.map(([name, member]) => [z.safeParse(member, null).success ? `${name}?` : name, member] as const)
  const [read, wanted] = [marked.map(([name]) => name).sort(), Object.keys(asked ?? {}).sort()]
  if (read.join(" ") !== wanted.join(" ")) return [`${at} reads { ${read.join(" ")} } and is asked { ${wanted.join(" ")} }`]
  return marked.flatMap(([name, member]) => partings(member, asked?.[name] ?? null, `${at}.${name}`))
}
