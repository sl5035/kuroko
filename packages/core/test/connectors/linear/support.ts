import fs from "node:fs"
import path from "node:path"
import {
  buildSchema,
  getNamedType,
  isEnumType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  Kind,
  parse,
  type FieldNode,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type SelectionSetNode
} from "graphql"
import { z } from "zod"
import { QUERIES } from "../../../src/connectors/linear/queries"

/** Linear's schema as its repository publishes it, taken for sound: what a test checks against it is the connector's own. */
export const SCHEMA = buildSchema(fs.readFileSync(path.resolve(import.meta.dirname, "vendor/schema.graphql"), "utf8"), {
  assumeValid: true
})

// What Linear's schema lets be null and the connector takes no null for: a comment on no issue has no parent to name.
const NEVER_NULL: ReadonlySet<string> = new Set(["Comment.issue", "Comment.issueId"])
// What a value of each scalar is in a reply's JSON. A time names its zone, and a day is one that exists.
const SCALARS: ReadonlyMap<string, z.ZodType> = new Map<string, z.ZodType>([
  ["ID", z.string()],
  ["String", z.string()],
  ["Int", z.int()],
  ["Float", z.number()],
  ["Boolean", z.boolean()],
  ["DateTime", z.iso.datetime({ offset: true })],
  ["TimelessDate", z.iso.date()]
])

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

/**
 * Each member a schema reads that is not asked for at a place, level by level. For a schema that is put to an item to read a
 * part of it: such a schema may read less than is asked for there, and nothing more.
 */
export function unasked(schema: z.core.$ZodType, asked: Names | null, at: string): string[] {
  if (schema instanceof z.ZodArray) return unasked(schema.element, asked, at)
  if (schema instanceof z.ZodNullable || schema instanceof z.ZodCatch) return unasked(schema.unwrap(), asked, at)
  if (schema instanceof z.ZodPipe) return unasked(schema.in, asked, at)
  const members = schema instanceof z.ZodObject ? Object.entries<z.core.$ZodType>(schema.shape) : []
  return members.flatMap(([name, member]) => {
    const told = [name, `${name}?`].find((one) => asked !== null && one in asked)
    if (told === undefined) return [`${at} reads ${name}, which is not asked for`]
    return unasked(member, asked?.[told] ?? null, `${at}.${name}`)
  })
}

/**
 * Each place where a reply's `data` is untrue to Linear's schema for the query that asked for it: a field asked for and not
 * there, a null where the schema says `!`, a value that is not of its field's kind, and a member that was not asked for.
 */
export function replyMisfits(queryText: string, data: unknown): string[] {
  const document = parse(queryText)
  const fragments = new Map(
    document.definitions.flatMap((one) => (one.kind === Kind.FRAGMENT_DEFINITION ? [[one.name.value, one.selectionSet] as const] : []))
  )
  const fieldsOf = (asked: SelectionSetNode): FieldNode[] =>
    asked.selections.flatMap((selection) => {
      if (selection.kind === Kind.FIELD) return [selection]
      const fragment = selection.kind === Kind.FRAGMENT_SPREAD ? fragments.get(selection.name.value) : undefined
      if (fragment === undefined) throw new Error(`the walk cannot follow the ${selection.kind} of the query`)
      return fieldsOf(fragment)
    })
  // A reply holds a field under the name its query gives it, where the query gives it another.
  const nameOf = (field: FieldNode): string => field.alias?.value ?? field.name.value
  const inObject = (parent: GraphQLObjectType, value: unknown, asked: SelectionSetNode, place: string): string[] => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${place} is no object`]
    const members = new Map<string, unknown>(Object.entries(value))
    const fields = fieldsOf(asked)
    const untrue = fields.flatMap((field) => {
      const name = nameOf(field)
      const type = parent.getFields()[field.name.value]?.type
      if (type === undefined) throw new Error(`${parent.name}.${field.name.value} is no field of Linear's schema`)
      if (!members.has(name)) return [`${place}.${name} is asked for and not there`]
      return ofType(type, members.get(name), field.selectionSet, `${place}.${name}`)
    })
    const strays = [...members.keys()].filter((name) => !fields.some((field) => nameOf(field) === name))
    return [...untrue, ...strays.map((name) => `${place}.${name} was not asked for`)]
  }
  const ofType = (type: GraphQLOutputType, value: unknown, asked: SelectionSetNode | undefined, place: string): string[] => {
    if (isNonNullType(type)) {
      return value === null ? [`${place} is null, and the schema says ${String(type)}`] : ofType(type.ofType, value, asked, place)
    }
    if (value === null) return []
    if (isListType(type)) {
      if (!Array.isArray(value)) return [`${place} is no list`]
      return value.flatMap((item: unknown, index) => ofType(type.ofType, item, asked, `${place}.${index}`))
    }
    if (isObjectType(type) && asked !== undefined) return inObject(type, value, asked, place)
    const misfit = [`${place} is ${JSON.stringify(value)}, which is no ${String(type)}`]
    if (isEnumType(type)) return typeof value === "string" && type.getValue(value) !== undefined ? [] : misfit
    // An interface, a union, and a scalar of a kind the walk does not know: none of the connector's queries asks for one.
    const scalar = isScalarType(type) ? SCALARS.get(type.name) : undefined
    if (scalar === undefined) throw new Error(`${place} is of the type ${String(type)}, which the walk cannot hold a value to`)
    return scalar.safeParse(value).success ? [] : misfit
  }
  const operation = document.definitions.find((one) => one.kind === Kind.OPERATION_DEFINITION)
  const root = SCHEMA.getQueryType()
  if (operation === undefined || !isObjectType(root)) throw new Error("the text holds no operation, or the schema no query type")
  return inObject(root, data, operation.selectionSet, "data")
}
