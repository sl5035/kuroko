import { SETTING_KEYS, SETTINGS, type SettingChanges, type SettingKey, type Settings } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { createBudget, type Budget } from "../../src/models/budget"
import { CATALOG, costOf } from "../../src/models/catalog"
import type { TextRole } from "../../src/models/config"
import { MODEL_ROLES, type ProviderName } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { insertModelCall, openStore, writeSetting, writeSettings, type ModelCall } from "../../src/store"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { closing } from "../store/support"
import { START } from "./support"

const TEXT_ROLES = ["answer.fast", "answer.deep", "classify", "extract"] as const
const OTHER_SETTINGS = SETTING_KEYS.filter((key) => key !== "cost.dailyCapUsd")

/** Where the cap stands on a core as new while nothing was spent and nothing is paused. */
const OPEN = { capUsd: 5, unpromptedUsd: 0, unpricedCalls: 0, paused: null, nextLookAt: null }
// Made-up models, which no catalog will ever price: a test of them holds whatever prices are added to it.
const NUMBAT = { provider: "openai", model: "made-up-numbat-embedding", dimensions: 512 } as const
const QUOLL = { provider: "openai", model: "made-up-quoll-mini", effort: "none" } as const

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** An embedding of chunks that went well, begun as the bench's clock starts: the one kind of work the cap holds today. */
const EMBEDDING: Omit<ModelCall, "id"> = {
  role: "embed",
  provider: "openai",
  model: "text-embedding-3-small",
  inputTokens: 1_000,
  cachedTokens: 0,
  outputTokens: 0,
  costUsd: 0.00002,
  firstTokenMs: null,
  totalMs: 1_200,
  outcome: "ok",
  errorCode: null,
  at: iso(START),
  purposeRef: null,
  budget: "unprompted"
}

/** Every role left to the core's own choice but `role`, which `model` serves. */
function rolesWith(role: TextRole, model: Settings["models.roles"][TextRole]): Settings["models.roles"] {
  const roles: Settings["models.roles"] = { ...SETTINGS["models.roles"].default }
  roles[role] = model
  return roles
}

interface CapBench {
  clock: FakeClock
  budget: Budget
  /** What the cap logged, and nothing else. */
  logger: MemoryLogger
  /** Stores new values for some of the settings, which the cap reads from the store at each call as a core's does. */
  change(changes: SettingChanges): void
  /** Stores a value under a setting as it is, unchecked, as a value that no longer fits its schema may have been left. */
  storeAsIs(key: SettingKey, value: unknown): void
  /** Keeps one call for each set of fields, each under an id of its own; `fields` says how it differs from `EMBEDDING`. */
  keep(...calls: Partial<ModelCall>[]): void
}

/** The cap of a core as new, over a migrated database of the test's own, the catalog's prices and a key for each of `keys`. */
function openCap(keys: readonly ProviderName[] = ["openai"]): CapBench {
  const clock = new FakeClock(START)
  const logger = new MemoryLogger()
  const db = closing(openStore({ paths: ownTempHome().paths, clock, logger: new MemoryLogger(), vecExtensionPath: null }))
  const secrets = memorySecrets(Object.fromEntries(keys.map((name) => [`${name}.apiKey`, `made-up-${name}-key`])))
  const budget = createBudget({ db, clock, logger, secrets, catalog: CATALOG, costOf })
  let kept = 0
  return {
    clock,
    budget,
    logger,
    change(changes) {
      writeSettings(db, changes, new MemoryLogger())
    },
    storeAsIs(key, value) {
      writeSetting(db, key, value)
    },
    keep(...calls) {
      for (const fields of calls) {
        kept += 1
        insertModelCall(db, { ...EMBEDDING, id: `call-${kept}`, ...fields })
      }
    }
  }
}

describe("the cap on what Kuroko spends by itself", () => {
  test("is reached by a call of the whole cap until 24 hours after the call began, and says when that will be", () => {
    const { clock, budget, keep } = openCap()
    keep({ at: iso(START), costUsd: 5 })

    clock.advance(86_399_999)
    const lastMillisecond = budget.standing("embed")
    clock.advance(1)

    expect(lastMillisecond).toEqual({ capUsd: 5, unpromptedUsd: 5, unpricedCalls: 0, paused: "over_cap", nextLookAt: START + 86_400_000 })
    expect(budget.standing("embed")).toEqual(OPEN)
  })

  test("is reached when what was spent comes to the cap, and not a ten-thousandth of a dollar before", () => {
    const { budget, keep } = openCap()
    keep({ costUsd: 2.5 }, { costUsd: 2.4999 })
    const under = budget.standing("embed")

    keep({ costUsd: 0.0001 })

    expect(under).toEqual({ ...OPEN, unpromptedUsd: 4.9999 })
    expect(budget.standing("embed")).toEqual({ ...OPEN, unpromptedUsd: 5, paused: "over_cap", nextLookAt: START + 86_400_000 })
  })

  test("never counts a call the user asked for, whatever it cost", () => {
    const { budget, keep } = openCap()

    keep({ role: "answer.fast", model: "gpt-6.2-sol", costUsd: 100, budget: "asked" })

    expect(budget.standing("embed")).toEqual(OPEN)
  })

  test("counts a call whose cost is not known apart, and never toward the cap", () => {
    const { budget, keep } = openCap()

    keep({ costUsd: null, outcome: "timeout", errorCode: "overall" })

    expect(budget.standing("embed")).toEqual({ ...OPEN, unpricedCalls: 1 })
  })

  test.each(MODEL_ROLES)("pauses no work on %s on a core as new, whose every model has a price", (role) => {
    expect(openCap(["openai"]).budget.standing(role)).toEqual(OPEN)
    expect(openCap(["anthropic"]).budget.standing(role)).toEqual(OPEN)
  })

  test("pauses the embedding while the embedding model in use has no price, and says the cap is reached once it is", () => {
    const { change, budget, keep } = openCap()
    change({ "models.embedding": NUMBAT })
    const unpriced = budget.standing("embed")

    keep({ costUsd: 5 })

    expect(unpriced).toEqual({ ...OPEN, paused: "unpriced_model" })
    expect(budget.standing("embed")).toEqual({ ...OPEN, unpromptedUsd: 5, paused: "over_cap", nextLookAt: START + 86_400_000 })
  })

  test("pauses no embedding while no key lets an embedding model be used, though the settings name one with no price", () => {
    const { change, budget } = openCap(["anthropic"])
    const asNew = budget.standing("embed")

    change({ "models.embedding": NUMBAT })

    expect(asNew).toEqual(OPEN)
    expect(budget.standing("embed")).toEqual(OPEN)
    expect(openCap([]).budget.standing("embed")).toEqual(OPEN)
  })

  test.each(TEXT_ROLES)("pauses no work on %s while no key lets a model serve it, since nothing would be sent", (role) => {
    const { change, budget } = openCap([])
    const noKey = budget.standing(role)

    change({ "models.roles": rolesWith(role, QUOLL) })

    expect(noKey).toEqual(OPEN)
    expect(budget.standing(role)).toEqual(OPEN)
  })

  test("pauses the work of a role whose model has no price, and the work of no other role", () => {
    const { change, budget } = openCap()

    change({ "models.roles": rolesWith("classify", QUOLL) })

    expect(budget.standing("classify")).toEqual({ ...OPEN, paused: "unpriced_model" })
    expect(budget.standing("embed")).toEqual(OPEN)
    expect(budget.standing("answer.fast")).toEqual(OPEN)
  })

  // Nothing spent leaves the 24 hours to end that hold: only a change of the cap does.
  test("holds all such work at a cap of nothing, with no moment to look again at", () => {
    const { change, budget } = openCap()

    change({ "cost.dailyCapUsd": 0 })

    expect(budget.standing("embed")).toEqual({ ...OPEN, capUsd: 0, paused: "over_cap" })
  })

  test("reads the cap anew at each call: raised from $5 to $10 with $5 spent, it holds nothing from the next call on", () => {
    const { change, budget, keep } = openCap()
    keep({ costUsd: 5 })
    const atFive = budget.standing("embed")

    change({ "cost.dailyCapUsd": 10 })

    expect(atFive).toMatchObject({ capUsd: 5, paused: "over_cap" })
    expect(budget.standing("embed")).toEqual({ ...OPEN, capUsd: 10, unpromptedUsd: 5 })
  })

  test("looks again when the earliest of the calls that counted leaves the 24 hours", () => {
    const { clock, budget, keep } = openCap()
    keep({ at: iso(START + 2_000), costUsd: 2 }, { at: iso(START), costUsd: 2 }, { at: iso(START + 1_000), costUsd: 2 })

    clock.advance(2_000)

    expect(budget.standing("embed")).toEqual({ ...OPEN, unpromptedUsd: 6, paused: "over_cap", nextLookAt: START + 86_400_000 })
  })

  test("stays reached while a later call keeps the sum at the cap, and looks again when that one leaves the 24 hours", () => {
    const { clock, budget, keep } = openCap()
    keep({ at: iso(START), costUsd: 5 })
    clock.advance(3_600_000)
    keep({ at: iso(START + 3_600_000), costUsd: 5 })

    clock.advance(82_800_000)
    const firstGone = budget.standing("embed")
    clock.advance(3_599_999)
    const lastMillisecond = budget.standing("embed")
    clock.advance(1)

    expect(firstGone).toEqual({ ...OPEN, unpromptedUsd: 5, paused: "over_cap", nextLookAt: START + 90_000_000 })
    expect(lastMillisecond).toEqual(firstGone)
    expect(budget.standing("embed")).toEqual(OPEN)
  })

  // Their leaving lowers nothing, so a look aimed at it would find the cap as it was.
  test("looks again when the earliest call that cost something leaves, passing over earlier calls of no cost and of none known", () => {
    const { clock, budget, keep } = openCap()
    keep({ at: iso(START), costUsd: 0 }, { at: iso(START + 1), costUsd: null }, { at: iso(START + 2), costUsd: 5 })

    clock.advance(2)

    expect(budget.standing("embed")).toEqual({
      ...OPEN,
      unpromptedUsd: 5,
      unpricedCalls: 1,
      paused: "over_cap",
      nextLookAt: START + 86_400_002
    })
  })

  // The scheduler asks this at every pass: a warning there would come after every job.
  test.each(OTHER_SETTINGS)("logs nothing at the scheduler's look at each pass while %s holds a value that no longer fits", (key) => {
    const { budget, logger, storeAsIs } = openCap()
    storeAsIs(key, -1)

    expect(budget.standing("embed")).toEqual(OPEN)
    expect(logger.records).toEqual([])
  })

  test("reads a stored cap that no longer fits as $5, and logs that once in a core's run over three of the scheduler's looks", () => {
    const [first, second] = [openCap(), openCap()]
    first.storeAsIs("cost.dailyCapUsd", 2_000)
    second.storeAsIs("cost.dailyCapUsd", 2_000)

    const looks = [first.budget.standing("embed"), first.budget.standing("embed"), first.budget.standing("embed")]
    const anotherRun = second.budget.standing("embed")

    const said = [{ level: "warn", scope: "store", event: "setting_invalid", fields: { key: "cost.dailyCapUsd" } }]
    expect(looks).toEqual([OPEN, OPEN, OPEN])
    expect(first.logger.records).toEqual(said)
    // Each cap keeps whether it said so: the cap of another core's run says it again.
    expect([anotherRun, second.logger.records]).toEqual([OPEN, said])
  })
})
