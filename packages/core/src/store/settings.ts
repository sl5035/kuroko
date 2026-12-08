import { isDeepStrictEqual } from "node:util"
import { type SettingChanges, SETTING_KEYS, type SettingKey, SETTINGS, type Settings, SETTINGS_SCHEMA } from "@kuroko/protocol"
import { z, type ZodType } from "zod"
import { KurokoError } from "../platform/errors"
import type { Logger } from "../platform/logger"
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

/**
 * Every product setting with its value: the stored one, or the default of a setting that was never changed. A stored value
 * that no longer fits its setting's schema is no error: the default stands in for it, and a warning names the setting.
 */
export function readSettings(db: Db, logger: Logger): Settings {
  const values: Record<string, unknown> = {}
  for (const key of SETTING_KEYS) {
    const { value, fits } = readProductSetting(db, key, SETTINGS[key])
    // The value is the user's own, so the log gets the setting's name and nothing of what was stored.
    if (!fits) logger.warn("store", "setting_invalid", { key })
    values[key] = value
  }
  return SETTINGS_SCHEMA.parse(values)
}

/**
 * One product setting read alone, as `readSettings` reads each but with nothing logged: the stored value, or the default where
 * none is stored or where the stored one no longer fits the setting's schema, which `fits` then says.
 */
export function readProductSetting<T>(
  db: Db,
  key: SettingKey,
  { schema, default: fallback }: { schema: ZodType<T>; default: T }
): { value: T; fits: boolean } {
  const stored = readSetting(db, key, z.unknown())
  if (stored === undefined) return { value: fallback, fits: true }
  const parsed = schema.safeParse(stored)
  return parsed.success ? { value: parsed.data, fits: true } : { value: fallback, fits: false }
}

/**
 * Stores new values for some of the product settings, all of them or none, and returns the settings whose value is now
 * another than it was. The values have passed their schemas, as those of the protocol's methods have.
 */
export function writeSettings(db: Db, changes: SettingChanges, logger: Logger): SettingKey[] {
  return db.transaction(() => {
    const before = readSettings(db, logger)
    const changed: SettingKey[] = []
    for (const key of SETTING_KEYS) {
      const value = changes[key]
      if (value === undefined) continue
      writeSetting(db, key, value)
      if (!isDeepStrictEqual(before[key], value)) changed.push(key)
    }
    return changed
  })
}

function parseStored(key: string, valueJson: string): unknown {
  try {
    return JSON.parse(valueJson)
  } catch {
    // The parser's message quotes the stored text, so it is not kept as the cause.
    throw new KurokoError(`setting ${key} is not stored as valid JSON`)
  }
}
