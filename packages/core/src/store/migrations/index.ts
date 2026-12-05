import type { Migration } from "../migrate"
import { SQL as SETTINGS } from "./0001_settings"
import { SQL as KNOWLEDGE } from "./0002_knowledge"
import { SQL as MEETINGS } from "./0003_meetings"
import { SQL as MODELS_AND_ANSWERS } from "./0004_models_and_answers"
import { SQL as ANSWER_OBJECTS } from "./0005_answer_objects"

/** Every schema change, oldest first. The SQL is imported as text so the core bundles into one file. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "settings", sql: SETTINGS },
  { version: 2, name: "knowledge", sql: KNOWLEDGE },
  { version: 3, name: "meetings", sql: MEETINGS },
  { version: 4, name: "models_and_answers", sql: MODELS_AND_ANSWERS },
  { version: 5, name: "answer_objects", sql: ANSWER_OBJECTS }
]
