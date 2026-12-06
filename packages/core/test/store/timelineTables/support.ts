import path from "node:path"
import { insertAccount } from "../../../src/store/accounts"
import { openDatabase, type Db } from "../../../src/store/database"
import { migrate } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import { MemoryLogger } from "../../../src/testing/index"
import { insert } from "../migrations/support"
import { closing, tempDir } from "../support"

export const ACCOUNT = "acct-work"
/** The issue the tests' claims and facts are about. */
export const ISSUE = "entity-eng-101"
/** When that issue was made, and when its owner changed. */
export const CREATED = "2026-10-01T09:30:00.000Z"
export const CHANGED = "2026-10-10T10:05:00.000Z"
/** When the store took that change in. */
export const RECORDED = "2026-10-10T10:06:00.000Z"

/** One stretch of the issue's timeline as a test writes it. What is left out is an open, asserted owner on the tracker's word. */
export interface Stretch {
  episode: string
  value: string
  from: string
  to?: string | null
  closedBy?: string | null
  predicate?: string
  single?: 0 | 1
  kind?: string
  status?: string
  tier?: number
  recordedAt?: string
}

/** A database at this build's newest schema that holds one account and one issue of it, closed when the test finishes. */
export function timelineDatabase(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  insertAccount(db, { id: ACCOUNT, source: "linear", label: "A made-up workspace", config: {}, status: "connected", createdAt: CREATED })
  insert(db, "entity", {
    id: ISSUE,
    type: "issue",
    account_id: ACCOUNT,
    source: "linear",
    object_id: "issue:ENG-101",
    label: "ENG-101",
    created_at: CREATED
  })
  return db
}
