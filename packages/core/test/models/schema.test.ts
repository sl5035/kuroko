import { describe, expect, test } from "vitest"
import { z } from "zod"
import { providerSchema } from "../../src/models/schema"

const QUOTE = "The words of the line that make the statement, copied as the line writes them."

// A claim as a model is asked for one: no key may be left out and none holds a union, "" standing for none.
const CLAIM = z.strictObject({
  line: z.int(),
  quote: z.string().describe(QUOTE),
  basis: z.string(),
  speech_act: z.enum(["states", "decides", "commits", "proposes", "asks", "denies", "supposes", "reports"]),
  subject: z.string(),
  new_topic: z.string(),
  predicate: z.enum(["owner", "status", "due_date", "decision"]),
  value: z.string(),
  person: z.string(),
  date_phrase: z.string(),
  date_iso: z.string(),
  since_phrase: z.string(),
  since_iso: z.string(),
  replaces: z.string()
})

// A schema that holds itself: zod reads the getter only when the schema is walked, after the constant is made.
const TREE = z.strictObject({
  value: z.string(),
  get children() {
    return z.array(TREE)
  }
})

const REFERS = "refers to a schema, and one provider takes none, so none may refer to itself"

/** As many keys as asked, `note0` on, each a string or null: a union apiece. */
function nullableStrings(count: number): Record<string, z.ZodNullable<z.ZodString>> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`note${index}`, z.string().nullable()]))
}

describe("providerSchema", () => {
  test("makes the schema both providers take of a reply of claims", () => {
    const schema = providerSchema(z.strictObject({ claims: z.array(CLAIM) }))

    expect(Object.keys(schema)).not.toContain("$schema")
    expect(JSON.stringify(schema)).not.toContain("9007199254740991")
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["claims"],
      properties: {
        claims: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: [
              "line",
              "quote",
              "basis",
              "speech_act",
              "subject",
              "new_topic",
              "predicate",
              "value",
              "person",
              "date_phrase",
              "date_iso",
              "since_phrase",
              "since_iso",
              "replaces"
            ],
            properties: {
              line: { type: "integer" },
              quote: { type: "string", description: QUOTE },
              predicate: { type: "string", enum: ["owner", "status", "due_date", "decision"] }
            }
          }
        }
      }
    })
  })

  test("keeps what the reply's own schema still checks out of the provider's schema", () => {
    const reply = z.strictObject({
      summary: z.string().min(1).max(200),
      line: z.int(),
      minutes: z.number().multipleOf(5),
      tags: z.array(z.string()).max(8),
      kind: z.string().default("x"),
      weight: z.number().positive(),
      score: z.number().lt(10)
    })
    const replyWith = (summary: string): unknown => ({ summary, line: 1, minutes: 5, tags: [], kind: "x", weight: 1, score: 1 })

    expect(providerSchema(reply)).toEqual({
      type: "object",
      properties: {
        summary: { type: "string" },
        line: { type: "integer" },
        minutes: { type: "number" },
        tags: { type: "array", items: { type: "string" } },
        kind: { type: "string" },
        weight: { type: "number" },
        score: { type: "number" }
      },
      required: ["summary", "line", "minutes", "tags", "kind", "weight", "score"],
      additionalProperties: false
    })
    expect(reply.safeParse(replyWith("a".repeat(200))).success).toBe(true)
    expect(reply.safeParse(replyWith("a".repeat(201))).success).toBe(false)
  })

  test("keeps an array's minItems of 0 and 1 and drops 2", () => {
    const schema = providerSchema(
      z.strictObject({ any: z.array(z.string()).min(0), some: z.array(z.string()).min(1), pair: z.array(z.string()).min(2) })
    )

    expect(schema.properties).toEqual({
      any: { type: "array", items: { type: "string" }, minItems: 0 },
      some: { type: "array", items: { type: "string" }, minItems: 1 },
      pair: { type: "array", items: { type: "string" } }
    })
  })

  test("keeps a format and drops the pattern beside it, and keeps a pattern alone", () => {
    const schema = providerSchema(z.strictObject({ day: z.iso.date(), word: z.string().regex(/^a+$/) }))

    expect(schema.properties).toEqual({ day: { type: "string", format: "date" }, word: { type: "string", pattern: "^a+$" } })
  })

  test("takes the forms a reply is made of", () => {
    const schema = providerSchema(
      z.strictObject({ kind: z.literal("x"), done: z.boolean(), none: z.null(), share: z.number(), mark: z.literal(["a", 1]) })
    )

    expect(schema.properties).toEqual({
      kind: { type: "string", const: "x" },
      done: { type: "boolean" },
      none: { type: "null" },
      share: { type: "number" },
      // Values of two kinds name no type beside their enum.
      mark: { enum: ["a", 1] }
    })
  })

  test("writes oneOf as anyOf and counts it as one union", () => {
    const change = z.discriminatedUnion("predicate", [
      z.strictObject({ predicate: z.literal("owner"), person: z.string() }),
      z.strictObject({ predicate: z.literal("status"), state: z.string() })
    ])

    expect(() => providerSchema(z.strictObject({ change, ...nullableStrings(16) }))).toThrow(
      new Error("$: 17 keys hold a union, and one provider takes 16 at most")
    )
    const schema = providerSchema(z.strictObject({ change, ...nullableStrings(15) }))
    expect(schema).toMatchObject({
      properties: {
        change: {
          anyOf: [
            { type: "object", properties: { predicate: { const: "owner" } } },
            { type: "object", properties: { predicate: { const: "status" } } }
          ]
        }
      }
    })
    expect(JSON.stringify(schema)).not.toContain("oneOf")
  })

  test("takes 16 keys that hold a union, and refuses 17", () => {
    expect(providerSchema(z.strictObject(nullableStrings(16)))).toMatchObject({ properties: { note15: { type: ["string", "null"] } } })
    expect(() => providerSchema(z.strictObject(nullableStrings(17)))).toThrow(
      new Error("$: 17 keys hold a union, and one provider takes 16 at most")
    )
  })

  test("keeps a key whose name is a keyword", () => {
    const schema = providerSchema(z.strictObject({ default: z.string(), pattern: z.string(), minimum: z.int(), $ref: z.boolean() }))

    expect(schema).toEqual({
      type: "object",
      properties: { default: { type: "string" }, pattern: { type: "string" }, minimum: { type: "integer" }, $ref: { type: "boolean" } },
      required: ["default", "pattern", "minimum", "$ref"],
      additionalProperties: false
    })
  })

  test("refuses a schema that holds itself at the root, one level down and inside an array", () => {
    expect(() => providerSchema(TREE)).toThrow(new Error(`$.properties.children.items: $ref ${REFERS}`))
    expect(() => providerSchema(z.strictObject({ tree: TREE }))).toThrow(new Error(`$: $defs ${REFERS}`))
    expect(() => providerSchema(z.strictObject({ trees: z.array(TREE) }))).toThrow(new Error(`$: $defs ${REFERS}`))
  })

  test("refuses a reference to a schema that does not hold itself", () => {
    expect(() => providerSchema(z.strictObject({ a: z.string().meta({ id: "name" }) }))).toThrow(new Error(`$: $defs ${REFERS}`))
  })

  test("refuses a key that may be left out, naming it and where", () => {
    const reply = z.strictObject({ claims: z.array(z.strictObject({ a: z.string(), b: z.string().optional() })) })

    expect(() => providerSchema(reply)).toThrow(new Error("$.properties.claims.items: every key must be required, and b may be left out"))
  })

  test("refuses an object that takes other keys", () => {
    expect(() => providerSchema(z.looseObject({ a: z.string() }))).toThrow(new Error("$: an object must refuse other keys"))
    expect(() => providerSchema(z.strictObject({}).catchall(z.string()))).toThrow(new Error("$: an object must refuse other keys"))
    expect(() => providerSchema(z.strictObject({ r: z.record(z.string(), z.string()) }))).toThrow(
      new Error("$.properties.r: an object must refuse other keys")
    )
    expect(providerSchema(z.object({ a: z.string() }))).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
      additionalProperties: false
    })
  })

  test("refuses a keyword neither provider is known to take", () => {
    expect(() => providerSchema(z.strictObject({ t: z.tuple([z.string(), z.int()]) }))).toThrow(
      new Error("$.properties.t: prefixItems is no keyword both providers are known to take")
    )
    expect(() => providerSchema(z.strictObject({ n: z.never() }))).toThrow(
      new Error("$.properties.n: not is no keyword both providers are known to take")
    )
    expect(() => providerSchema(z.strictObject({ a: z.string().meta({ title: "t" }) }))).toThrow(
      new Error("$.properties.a: title is no keyword both providers are known to take")
    )
  })

  test("refuses a schema that names no type", () => {
    expect(() => providerSchema(z.strictObject({ a: z.any() }))).toThrow(new Error("$.properties.a: a schema must name its type"))
    expect(() => providerSchema(z.strictObject({ a: z.unknown() }))).toThrow(new Error("$.properties.a: a schema must name its type"))
    expect(() => providerSchema(z.strictObject({ a: z.union([z.string(), z.unknown()]) }))).toThrow(
      new Error("$.properties.a.anyOf[1]: a schema must name its type")
    )
  })

  test("refuses a root that is no object", () => {
    const union = z.union([z.strictObject({ a: z.string() }), z.strictObject({ b: z.string() })])

    for (const root of [z.array(z.string()), z.string(), union]) {
      expect(() => providerSchema(root)).toThrow(new Error("$: the root must be an object"))
    }
  })

  test("passes on zod's refusal of what JSON Schema cannot say", () => {
    expect(() => providerSchema(z.strictObject({ at: z.date() }))).toThrow(new Error("Date cannot be represented in JSON Schema"))
  })
})
