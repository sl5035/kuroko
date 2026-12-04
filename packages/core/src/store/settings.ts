import type { ZodType } from "zod"
import { KurokoError } from "../platform/errors"
import type { Db } from "./database"

/** Reads a setting and checks it against its schema. Undefined means the key was never written. */
export function readSetting<T>(db: Db, key: string, schema: ZodType<T>): T | undefined {
  const row = db.get<{ value_json: string }>("SELECT value_json FROM settings WHERE key = ?", key)
  if (row === undefined) return undefined
  const parsed = schema.safeParse(parseStored(key, row.value_json))
  if (!parsed.success) throw new KurokoError(`setting ${key} does not match its schema`, { cause: parsed.error })
  return parsed.data
}

/** Stores a setting as JSON, replacing any earlier value. */
export function writeSetting(db: Db, key: string, value: unknown): void {
  const valueJson: string | undefined = JSON.stringify(value)
  if (valueJson === undefined) throw new KurokoError(`setting ${key} cannot be stored: its value has no JSON form`)
  db.run(
    "INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json",
    key,
    valueJson
  )
}

function parseStored(key: string, valueJson: string): unknown {
  try {
    return JSON.parse(valueJson)
  } catch {
    // The parser's message quotes the stored text, so it is not kept as the cause.
    throw new KurokoError(`setting ${key} is not stored as valid JSON`)
  }
}
