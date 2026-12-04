import type { Migration } from "../migrate"
import { SQL as SETTINGS } from "./0001_settings"

/** Every schema change, oldest first. The SQL is imported as text so the core bundles into one file. */
export const MIGRATIONS: readonly Migration[] = [{ version: 1, name: "settings", sql: SETTINGS }]
