import * as z from "zod"
import { EVENT_NAME_SCHEMA } from "./events"

export interface MethodDefinition {
  params: z.ZodType
  result: z.ZodType
  /** Whether an interface window may call the method through the shell. */
  window: boolean
}

const NOTHING_SCHEMA = z.strictObject({})
const TOPICS_SCHEMA = z.strictObject({ topics: z.array(EVENT_NAME_SCHEMA) })

/** Every method the core serves. A method with no parameters takes an empty object, and no object accepts an unknown key. */
export const METHODS = {
  hello: {
    params: z.strictObject({ client: z.string().min(1), protocolVersion: z.int() }),
    result: z.strictObject({ protocolVersion: z.int(), coreVersion: z.string(), capabilities: z.array(z.string()) }),
    window: false
  },
  health: {
    params: NOTHING_SCHEMA,
    result: z.strictObject({
      status: z.enum(["ok", "degraded"]),
      coreVersion: z.string(),
      uptimeMs: z.number(),
      schemaVersion: z.int(),
      vectorSearch: z.boolean(),
      eventLoopDelayMs: z.strictObject({ p50: z.number(), p99: z.number() })
    }),
    window: true
  },
  shutdown: { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: false },
  // Both answer with every topic the connection is subscribed to once the change is made.
  "events.subscribe": { params: TOPICS_SCHEMA, result: TOPICS_SCHEMA, window: false },
  "events.unsubscribe": { params: TOPICS_SCHEMA, result: TOPICS_SCHEMA, window: false }
} as const satisfies Record<string, MethodDefinition>

export type MethodName = keyof typeof METHODS

/** What a caller passes. */
export type MethodParams<M extends MethodName> = z.input<(typeof METHODS)[M]["params"]>

/** What a caller gets back. */
export type MethodResult<M extends MethodName> = z.output<(typeof METHODS)[M]["result"]>

export function isMethodName(name: string): name is MethodName {
  return Object.hasOwn(METHODS, name)
}

export const METHOD_NAMES: readonly MethodName[] = Object.keys(METHODS).filter(isMethodName)

/** The methods the shell may call for an interface window. */
export const WINDOW_METHODS: readonly MethodName[] = METHOD_NAMES.filter((name) => METHODS[name].window)
