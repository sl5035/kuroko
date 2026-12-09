import type { Connector } from "../../src/connectors/contract"
import type { Http } from "../../src/platform/http"
import {
  type ConnectorSubject,
  connectorSuite,
  createExampleConnector,
  EXAMPLE_HOSTS,
  loadRecordedSource,
  type RecordedSource,
  type TestPlatform
} from "../../src/testing/index"

/** The tests the suite registers for every connector, by name and in the order it registers them. */
export const ALWAYS = [
  "stores all the recorded source holds, and adds no event when it syncs again, whether from its cursors or from the start",
  "loses nothing and repeats nothing when a sync stops after any batch and another follows",
  "resumes from its cursors, if it says it can: a second sync reads no stream of several batches whole again",
  "stops at the window's end: a sync inside the recording stores nothing that happened later, and the next brings the rest",
  "yields events that fit the event schema, with the versions of each object in order",
  "sends no request to a host it has not declared",
  "reads a stream from its start when it is handed a cursor it did not write",
  "stores nothing new and does not throw when its cursor is ahead of its window, as after the clock was set back",
  "only reads: no request but a GET, or a POST to a declared read that holds no GraphQL mutation",
  "gives every event its own source, if it can be asked by id, lists what it holds or is pushed events",
  "comes with a recorded source that shows what its listing and asking it by id give, if it can do either"
]
export const EDIT = "turns an edit into a second version of its object, and the version edited last is the one that is live"
export const DELETION = "turns a deletion into a tombstone"
export const ABSENCE = "turns an item that went out of sight into an absence"
export const PASSED = "passed"

/** The example source as the file written for it holds it, every section declared. */
export const EXAMPLE = loadRecordedSource("example", "written")

/** Builds the example connector from its file's configuration on the network it is handed: a connector that keeps the contract. */
export function correct({ http }: { http: Http }): Connector {
  // The token is made up, and of no vendor's form: a scanner for secrets must not take it for one.
  return createExampleConnector({ http, token: () => Promise.resolve("made-up-token"), streams: EXAMPLE.config.containers })
}

/** Runs every test the suite registers for a subject, and returns how each ended: "passed", or what it threw. */
export async function outcomes(of: ConnectorSubject): Promise<Record<string, string>> {
  const registered: [name: string, run: () => Promise<void>][] = []
  connectorSuite((name, run) => registered.push([name, run]), of)
  const ended: Record<string, string> = {}
  for (const [name, run] of registered) {
    ended[name] = await run().then(
      () => PASSED,
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    )
  }
  return ended
}

/**
 * Runs the one test of that name the suite registers for a subject, and returns how it ended: "passed", or what it threw.
 * A test of one check runs that check alone: on a busy machine, all of them for several subjects take a test past its time.
 */
export async function outcomeOf(of: ConnectorSubject, name: string): Promise<string> {
  const registered = new Map<string, () => Promise<void>>()
  connectorSuite((registeredName, run) => registered.set(registeredName, run), of)
  const run = registered.get(name)
  if (run === undefined) throw new Error(`the suite registers no test named ${name}`)
  return run().then(
    () => PASSED,
    (err: unknown) => (err instanceof Error ? err.message : String(err))
  )
}

export function allPassed(...names: (string | undefined)[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, PASSED]))
}

/**
 * The example connector with the members `wrap` makes for it, on its platform, in place of its own, on the example's recorded
 * source with `recorded` laid over it: a subject that breaks one rule, in its connector or in what is written down of its source.
 */
export function broken(
  wrap: (connector: Connector, platform: TestPlatform) => Partial<Connector>,
  recorded: Partial<RecordedSource> = {}
): ConnectorSubject {
  return {
    build: (platform) => {
      const connector = correct(platform)
      return { ...connector, ...wrap(connector, platform) }
    },
    hosts: [...EXAMPLE_HOSTS],
    recorded: { ...EXAMPLE, ...recorded }
  }
}
