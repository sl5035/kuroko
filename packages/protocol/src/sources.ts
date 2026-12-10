import * as z from "zod"

/** The sources a connector exists for. `fixture` reads a folder of made-up events, and `localfs` a folder on this Mac. */
export const SOURCE_NAMES = ["fixture", "linear", "github", "slack", "google", "notion", "localfs"] as const

export type SourceName = (typeof SOURCE_NAMES)[number]

export const SOURCE_NAME_SCHEMA = z.enum(SOURCE_NAMES)

/** The sources that connect only on a core that serves the development methods. */
export const DEVELOPMENT_SOURCE_NAMES: readonly SourceName[] = ["fixture"]

/** The secrets an account of each source holds, by the slot a connector asks for one by. */
export const SOURCE_SECRET_SLOTS = {
  fixture: ["token"],
  linear: ["apiKey"],
  github: ["token"],
  slack: ["userToken"],
  google: ["clientId", "clientSecret", "refreshToken"],
  notion: ["token"],
  // A folder on this Mac is read with no credential.
  localfs: []
} as const satisfies Record<SourceName, readonly string[]>

/** A slot of one source's secrets; with no source named, a slot of any. */
export type SourceSecretSlot<S extends SourceName = SourceName> = (typeof SOURCE_SECRET_SLOTS)[S][number]

export function isSourceName(name: string): name is SourceName {
  return Object.hasOwn(SOURCE_SECRET_SLOTS, name)
}
