import { SOURCE_SECRET_SLOTS } from "@kuroko/protocol"
import { z } from "zod"
import {
  type Batch,
  type CheckResult,
  type Connector,
  type ConnectorCapabilities,
  type Cursor,
  type ItemFailure,
  personRef,
  type SourceEvent,
  type SyncWindow
} from "../connectors/contract"
import type { AccountConfig, BuildOptions, ConnectorEntry } from "../connectors/registry"
import type { Clock } from "../platform/clock"
import type { RateProfile } from "../platform/http"
import { UnscriptedCallError } from "./scriptedLlm"

/** A wait on the connector's clock, which lasts until the test has moved the clock past it or the read is called off. */
export interface ScriptedPause {
  pauseMs: number
}

/** Throws `fail` when a read reaches it: at the first `times` reads that do, once when omitted. A read after those passes over it. */
export interface ScriptedFailure {
  fail: Error
  times?: number
}

/** A batch as a test writes it: the cursor that follows it is the scripted source's own. */
export interface ScriptedBatch {
  events: SourceEvent[]
  failures?: ItemFailure[]
  resumeAt?: string
}

/** One step of what a stream's sync does: a batch to yield (its events alone will do), a wait, or a failure. */
export type SyncStep = SourceEvent[] | ScriptedBatch | ScriptedPause | ScriptedFailure

/** What a scripted check answers: an answer, an error to reject with, or what makes either from the account's secrets by slot. */
export type ScriptedCheck = CheckResult | Error | ((secrets: Readonly<Record<string, string>>, passed: CheckResult) => CheckResult | Error)

/** A call a connector of a scripted source was made, with what it was handed. */
export type ScriptedCall =
  | { method: "check"; signal: AbortSignal }
  | { method: "streams" }
  | { method: "sync"; stream: string; cursor: Cursor | null; window: SyncWindow; signal: AbortSignal }

export interface ScriptedSourceOptions {
  /** The `source` of its connectors, which the events a test has it yield should carry too; "scripted" when omitted. */
  source?: string
  /** What its connectors say of themselves, where that differs from a source that resumes, upserts, is not pushed and lists nothing. */
  capabilities?: Partial<ConnectorCapabilities>
  /** What its registry entry declares beside the connector; no host and no rate profile when omitted. */
  hosts?: readonly string[]
  rateProfile?: RateProfile | null
}

const DEFAULT_CAPABILITIES: ConnectorCapabilities = { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 }
// A cursor is the number of steps a read got through. One that is no such number was not written here, and counts as none.
const cursorSchema = z.int().nonnegative()

/** The script of one stream of a scripted source. A test may change it at any time: a read looks at it as it then stands. */
export class ScriptedStream {
  /** What sync does, step by step; a later read goes on after the steps an earlier one got through. */
  readonly syncSteps: SyncStep[] = []

  /** Adds steps to the end of what sync does. */
  yields(...steps: SyncStep[]): this {
    this.syncSteps.push(...steps)
    return this
  }
}

/**
 * A source whose connectors do what the test scripts, and that keeps every call they were made. Its entry stands in for
 * the fixture source in a registry, and each of its connectors asks for that source's secrets before every read, as a real one does.
 */
export class ScriptedSource {
  /** What goes into a registry in the fixture source's place. */
  readonly entry: ConnectorEntry<"fixture">
  private readonly source: string
  private readonly capabilities: ConnectorCapabilities
  private readonly scripts = new Map<string, ScriptedStream>()
  private readonly seen: ScriptedCall[] = []
  private readonly built: { config: AccountConfig; baseUrl: string | undefined }[] = []
  private readonly spent = new Map<ScriptedFailure, number>()
  private check: ScriptedCheck | undefined

  constructor({ source = "scripted", capabilities = {}, hosts = [], rateProfile = null }: ScriptedSourceOptions = {}) {
    this.source = source
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...capabilities }
    this.entry = { hosts, rateProfile, optionsSchema: z.strictObject({}), build: (options) => this.build(options) }
  }

  /** Every call made to a connector of this source, in order, whether or not anything was scripted for it. */
  get calls(): readonly ScriptedCall[] {
    return this.seen
  }

  /** What each connector of this source was built from, in order. */
  get builds(): readonly { config: AccountConfig; baseUrl: string | undefined }[] {
    return this.built
  }

  /** The script of a stream, made when it is first asked for. A stream is offered to an account as the container of the same name. */
  stream(name: string): ScriptedStream {
    const script = this.scripts.get(name) ?? new ScriptedStream()
    this.scripts.set(name, script)
    return script
  }

  /** Scripts what `check` answers from now on; until then it passes, acts as one made-up person and offers every scripted stream. */
  checks(answer: ScriptedCheck): this {
    this.check = answer
    return this
  }

  private build({ config, clock, secret, baseUrl }: BuildOptions<"fixture">): Connector {
    this.built.push({ config, baseUrl })
    const { source, seen } = this
    // By slot. Neither caught nor wrapped: what `secret` rejects with, such as SecretNotHeldError, ends the read as it is.
    const secrets = async (): Promise<Record<string, string>> => {
      const held: Record<string, string> = {}
      for (const slot of SOURCE_SECRET_SLOTS.fixture) held[slot] = await secret(slot)
      return held
    }
    const scriptOf = (stream: string): ScriptedStream => {
      const script = this.scripts.get(stream)
      if (script === undefined) throw new UnscriptedCallError("no stream of that name is scripted")
      return script
    }
    const seams = { clock, secrets, spent: this.spent }
    const passed = (): CheckResult => ({
      problem: null,
      identity: { ref: personRef(source, "scripted"), name: "Scripted Person" },
      missing: [],
      containers: [...this.scripts.keys()].map((id) => ({ id, name: id, visibility: "public" })),
      expiresAt: null
    })

    return {
      source,
      capabilities: this.capabilities,
      check: async (signal) => {
        seen.push({ method: "check", signal })
        const held = await secrets()
        signal.throwIfAborted()
        const answer = typeof this.check === "function" ? this.check(held, passed()) : (this.check ?? passed())
        if (answer instanceof Error) throw answer
        return answer
      },
      streams: () => {
        seen.push({ method: "streams" })
        return Promise.resolve([...this.scripts.keys()].filter((stream) => config.containers.includes(stream)))
      },
      sync: (stream, cursor, window, signal) => {
        seen.push({ method: "sync", stream, cursor, window, signal })
        return play(seams, () => scriptOf(stream).syncSteps, cursor, signal, batchOf)
      }
    }
  }
}

/** What a read of steps needs of the connector it is made for. */
interface PlaySeams {
  clock: Clock
  /** Asks for the account's secrets, and rejects when one is not held. */
  secrets(): Promise<unknown>
  /** How often each failure has been thrown so far. */
  spent: Map<ScriptedFailure, number>
}

/**
 * Plays steps from where the cursor stands: yields each page with the place after it as its cursor, waits out a pause, and
 * throws a failure that is still due. A read that was called off stops as a request does, with what the signal was aborted with.
 */
async function* play<Step extends object, Page>(
  { clock, secrets, spent }: PlaySeams,
  scripted: () => readonly (Step | ScriptedPause | ScriptedFailure)[],
  cursor: Cursor | null,
  signal: AbortSignal,
  page: (step: Step, next: number) => Page
): AsyncGenerator<Page, void, void> {
  await secrets()
  // Looked at only now: a read asks for its secret first, and takes the script as it stands when the read begins.
  const steps = scripted()
  for (let place = cursorSchema.safeParse(cursor).data ?? 0; place < steps.length; place++) {
    signal.throwIfAborted()
    const step = steps[place]
    if (step === undefined) return
    if (isPause(step)) await clock.sleep(step.pauseMs, signal)
    else if (isFailure(step)) {
      const thrown = spent.get(step) ?? 0
      if (thrown >= (step.times ?? 1)) continue
      spent.set(step, thrown + 1)
      throw step.fail
    } else yield page(step, place + 1)
  }
}

/** The batch a step of a sync stands for, as the test wrote it, with the cursor that follows it. */
function batchOf(step: SourceEvent[] | ScriptedBatch, cursor: number): Batch {
  const { events, failures = [], resumeAt }: ScriptedBatch = Array.isArray(step) ? { events: step } : step
  return { events, cursor, failures, ...(resumeAt === undefined ? {} : { resumeAt }) }
}

function isPause(step: object): step is ScriptedPause {
  return "pauseMs" in step
}

function isFailure(step: object): step is ScriptedFailure {
  return "fail" in step
}
