import type { CostOf, ModelCatalog, ModelSettings } from "../../src/models/config"
import { createProviderRegistry, type ProviderAdapters, type ProviderClient, type ProviderOptions } from "../../src/models/registry"
import { createModelRunner } from "../../src/models/run"
import type { LlmEvent, LlmUsage, ModelRunner, ProviderName, RoleRequest } from "../../src/models/types"
import { createAllowList, type AllowList } from "../../src/platform/http"
import { seededRandom } from "../../src/platform/random"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { openStore, type Db } from "../../src/store"
import { FakeClock, MemoryLogger, RecordedHttp, ScriptedLlm } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { closing } from "../store/support"

/** 2026-12-04T09:00:00.000Z: where the clock of every bench starts. */
export const START = Date.UTC(2026, 11, 4, 9)
export const SECOND = 1_000

/** The models of two made-up providers. Only the first has an embedding model, and only its fast answers have a backup. */
export const CATALOG: ModelCatalog = {
  openai: {
    hosts: ["wombat.example.test"],
    roles: {
      "answer.fast": { model: "made-up-wombat-2", effort: "low" },
      "answer.deep": { model: "made-up-wombat-2", effort: "medium" },
      classify: { model: "made-up-quoll-mini", effort: "none" },
      extract: { model: "made-up-quoll-mini", effort: "none" }
    },
    backups: { "answer.fast": { model: "made-up-quoll-mini", effort: "none" } },
    embedding: { model: "made-up-numbat-embedding", dimensions: 16 }
  },
  anthropic: {
    hosts: ["bilby.example.test"],
    roles: {
      "answer.fast": { model: "made-up-bilby-5", effort: "low" },
      "answer.deep": { model: "made-up-bilby-5-large", effort: "high" },
      classify: { model: "made-up-potoroo-5", effort: "none" },
      extract: { model: "made-up-potoroo-5", effort: "none" }
    },
    backups: { "answer.fast": { model: "made-up-potoroo-5", effort: "none" }, "answer.deep": { model: "made-up-bilby-5", effort: "low" } },
    embedding: null
  }
}

/**
 * A made-up price in place of Kuroko's own: a dollar for every thousand tokens, in or out. A model whose name says it is
 * unlisted has no price.
 */
export function madeUpCost(_provider: ProviderName, model: string, usage: LlmUsage): number | null {
  return model.includes("unlisted") ? null : (usage.inputTokens + usage.outputTokens) / 1_000
}

/** The settings of a core in which nothing about its models was ever set. */
export function settingsAsNew(): ModelSettings {
  return {
    "models.roles": { "answer.fast": null, "answer.deep": null, classify: null, extract: null },
    "models.embedding": null,
    "models.endpoints": {}
  }
}

/** A question as the answer engine would send it; every word of it is made up. */
export const ASK: RoleRequest = {
  system: "Answer from the evidence alone.",
  messages: [{ role: "user", text: "When does the rollout start?" }],
  maxOutputTokens: 300,
  budget: "asked"
}

/** A clock that counts the timers that are set and have neither fired nor been cancelled. */
export class TimerCountingClock extends FakeClock {
  pendingTimers = 0

  override setTimeout(fn: () => void, ms: number): () => void {
    let counted = true
    const settle = (): void => {
      if (counted) this.pendingTimers -= 1
      counted = false
    }
    this.pendingTimers += 1
    const cancel = super.setTimeout(() => {
      settle()
      fn()
    }, ms)
    return () => {
      settle()
      cancel()
    }
  }
}

/** A model runner over a migrated database of the test's own, with a scripted double in the place of each provider. */
export interface ModelBench {
  db: Db
  clock: FakeClock
  logger: MemoryLogger
  secrets: Secrets
  allowList: AllowList
  /** What the runner reads its settings from at every call: a test changes it in place. */
  settings: ModelSettings
  openai: ScriptedLlm
  anthropic: ScriptedLlm
  /** Every call the meter asked the cost of: the provider, the model and what the call used. */
  priced: Parameters<CostOf>[]
  runner: ModelRunner
}

export interface ModelBenchOptions {
  /** The providers a key is held for; OpenAI alone when omitted. */
  keys?: ProviderName[]
  clock?: FakeClock
  catalog?: ModelCatalog
  /** Makes the client the runner is handed out of a provider's double and what its adapter was handed; the double itself when omitted. */
  client?(double: ScriptedLlm, options: ProviderOptions): ProviderClient
}

/** Opens a bench; its database is closed and its folder removed when the test finishes. */
export function openModelBench(options: ModelBenchOptions = {}): ModelBench {
  const { keys = ["openai"], clock = new FakeClock(START), catalog = CATALOG, client = (double) => double } = options
  const logger = new MemoryLogger()
  const db = closing(openStore({ paths: ownTempHome().paths, clock, logger: new MemoryLogger(), vecExtensionPath: null }))
  const secrets = memorySecrets(Object.fromEntries(keys.map((name) => [`${name}.apiKey`, `made-up-${name}-key`])))
  const allowList = createAllowList()
  const settings = settingsAsNew()
  const openai = new ScriptedLlm({ clock, name: "openai" })
  const anthropic = new ScriptedLlm({ clock, name: "anthropic" })
  const adapters: ProviderAdapters = { openai: (options) => client(openai, options), anthropic: (options) => client(anthropic, options) }
  const http = new RecordedHttp([], { allowList, clock, logger })
  const providers = createProviderRegistry({ adapters, catalog, secrets, settings: () => settings, http, allowList, logger })
  const priced: Parameters<CostOf>[] = []
  const costOf: CostOf = (...call) => {
    priced.push(call)
    return madeUpCost(...call)
  }
  const seams = { db, clock, random: seededRandom(1), logger, secrets }
  const runner = createModelRunner({ ...seams, settings: () => settings, catalog, costOf, providers })
  return { db, clock, logger, secrets, allowList, settings, openai, anthropic, priced, runner }
}

/** A row of the meter's table, without its id. */
export interface CallRow {
  role: string
  provider: string
  model: string
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  costUsd: number | null
  firstTokenMs: number | null
  totalMs: number
  outcome: string
  errorCode: string | null
  at: string
  purposeRef: string | null
  budget: string
}

/** Every call the meter has kept, in the order the calls ended. */
export function calls(db: Db): CallRow[] {
  return db.all<CallRow>(
    `SELECT role, provider, model, input_tokens AS inputTokens, cached_tokens AS cachedTokens, output_tokens AS outputTokens,
       cost_usd AS costUsd, first_token_ms AS firstTokenMs, total_ms AS totalMs, outcome, error_code AS errorCode, at,
       purpose_ref AS purposeRef, budget
     FROM model_call ORDER BY rowid`
  )
}

/** How each call the meter has kept ended: its outcome and its error code. */
export function outcomes(db: Db): [string, string | null][] {
  return calls(db).map((call) => [call.outcome, call.errorCode])
}

/** A reply as it is being read: the events that have arrived, and `ended`, which resolves to what cut the reply short or to undefined. */
export interface Reading {
  events: LlmEvent[]
  ended: Promise<unknown>
}

/** Starts reading a reply to its end, without waiting for it. */
export function reading(reply: AsyncIterable<LlmEvent>): Reading {
  const events: LlmEvent[] = []
  const read = async (): Promise<void> => {
    for await (const event of reply) events.push(event)
  }
  return {
    events,
    ended: read().then(
      () => undefined,
      (err: unknown) => err
    )
  }
}

/** Reads a reply to its end and returns its events; rejects with whatever cut it short. */
export async function eventsOf(reply: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const { events, ended } = reading(reply)
  const failure = await ended
  if (failure !== undefined) throw failure
  return events
}

/** The text of the pieces among the events, joined. */
export function textOf(events: LlmEvent[]): string {
  return events.map((event) => (event.type === "text" ? event.text : "")).join("")
}

/**
 * Moves the clock forward a quarter of a second at a time and lets whatever was waiting go on after each step, so that
 * a script and the limits it runs into meet at the moments they would in time. Every time in these tests is a multiple of that step.
 */
export async function elapse(clock: FakeClock, ms: number): Promise<void> {
  const step = 250
  for (let left = ms; left > 0; left -= step) {
    clock.advance(Math.min(step, left))
    await clock.turn()
  }
}

/** What a promise rejects with, or undefined when it resolves. */
export function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}
