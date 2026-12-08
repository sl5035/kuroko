import { z } from "zod"

// What neither provider's strict structured output takes. The reply is still parsed by the zod schema, which keeps them.
const STRIPPED: ReadonlySet<string> = new Set([
  "$schema",
  "default",
  "propertyNames",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "maxItems"
])

// The keywords zod writes for the shapes a reply is made of, which neither provider is known to refuse once those above go.
const TAKEN: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "description",
  "format",
  "pattern",
  "minItems"
])

/** The most keys that may hold a union or a type array: Anthropic takes no more. */
export const MOST_UNIONS = 16

/**
 * A zod schema as the JSON Schema of a structured reply, in the keywords both providers take. It throws, naming where, for a root
 * that is no object, an object that may leave a key out or take other keys, any reference to a schema (so that none refers to
 * itself), a keyword outside the set both take, a schema that names no type, and more than MOST_UNIONS keys that hold a union.
 */
export function providerSchema(schema: z.ZodType): Record<string, unknown> {
  let unions = 0
  const visit = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map((item, index) => visit(item, `${path}[${index}]`))
    if (!isRecord(node)) return node
    for (const key of ["$ref", "$defs", "definitions"]) {
      if (key in node) throw new Error(`${path}: ${key} refers to a schema, and one provider takes none, so none may refer to itself`)
    }
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node)) {
      if (STRIPPED.has(key) || (key === "pattern" && "format" in node) || (key === "minItems" && typeof value === "number" && value > 1))
        continue
      if (key === "oneOf" || key === "anyOf" || (key === "type" && Array.isArray(value))) unions += 1
      const name = key === "oneOf" ? "anyOf" : key
      if (!TAKEN.has(name)) throw new Error(`${path}: ${key} is no keyword both providers are known to take`)
      if (key === "additionalProperties" && value !== false) throw new Error(`${path}: an object must refuse other keys`)
      out[name] = key === "properties" && isRecord(value) ? visitProperties(value, path) : visit(value, `${path}.${name}`)
    }
    if (!["type", "anyOf", "enum", "const"].some((key) => key in out)) throw new Error(`${path}: a schema must name its type`)
    if (out.type === "object") holdsEveryKey(out, path)
    return out
  }
  const visitProperties = (properties: Record<string, unknown>, path: string): Record<string, unknown> =>
    Object.fromEntries(Object.entries(properties).map(([name, value]) => [name, visit(value, `${path}.properties.${name}`)]))
  const result = visit(z.toJSONSchema(schema, { target: "draft-2020-12", io: "output" }), "$")
  if (!isRecord(result) || result.type !== "object") throw new Error("$: the root must be an object")
  if (unions > MOST_UNIONS) throw new Error(`$: ${unions} keys hold a union, and one provider takes ${MOST_UNIONS} at most`)
  return result
}

function holdsEveryKey(object: Record<string, unknown>, path: string): void {
  if (object.additionalProperties !== false) throw new Error(`${path}: an object must refuse other keys`)
  const required = new Set(Array.isArray(object.required) ? object.required : [])
  const optional = Object.keys(isRecord(object.properties) ? object.properties : {}).filter((key) => !required.has(key))
  if (optional.length > 0) throw new Error(`${path}: every key must be required, and ${optional.join(", ")} may be left out`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
