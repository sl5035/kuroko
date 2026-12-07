import fs from "node:fs"
import path from "node:path"
import { buildSchema } from "graphql"

/** Linear's schema as its repository publishes it, taken for sound: what a test checks against it is the connector's own. */
export const SCHEMA = buildSchema(fs.readFileSync(path.resolve(import.meta.dirname, "vendor/schema.graphql"), "utf8"), {
  assumeValid: true
})
