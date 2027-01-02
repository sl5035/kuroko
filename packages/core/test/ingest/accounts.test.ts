import {
  parseSourceSecretName,
  RpcError,
  SECRET_NAMES,
  type Settings,
  SOURCE_NAMES,
  SOURCE_SECRET_SLOT_SCHEMA,
  SOURCE_SECRET_SLOTS
} from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { SecretNotHeldError } from "../../src/connectors/errors"
import { CONNECTORS, type BuildOptions, type ConnectorRegistry } from "../../src/connectors/registry"
import {
  candidateSecretName,
  CODE_JOB,
  connectorOf,
  queueStreams,
  REFETCH_JOB,
  refetchRequest,
  slotsOf,
  STREAM_JOBS,
  SWEEP_JOB,
  sweepRequest,
  SYNC_JOB,
  syncRequest,
  type ConnectorSeams
} from "../../src/ingest/accounts"
import { enqueue } from "../../src/ingest/jobs"
import type { SourceAccount } from "../../src/store"
import { createTestPlatform, ScriptedSource } from "../../src/testing/index"
import { afterMs, at, MINUTE, NEVER, openBench, type Bench } from "./support"

// Two ids of the form a core draws for the accounts it connects: a source's secret is named after such an id.
const OWN = "01JE0ACCT0000000000000000A"
const OTHER = "01JE0ACCT0000000000000000B"
const READS_ISSUES = { containers: ["issues"], since: null, options: {} }

interface QueuedJob {
  kind: string
  key: string
  payload: string
  status: string
  runAt: string
}

/** What an account's connector is built from here: a platform of doubles, the tracker in the fixture's place, and no address set. */
function seamsOver(tracker: ScriptedSource): ConnectorSeams {
  return { ...createTestPlatform(), connectors: { ...CONNECTORS, fixture: tracker.entry }, settings: () => ({ "sources.endpoints": {} }) }
}

/** An account of the tracker as the store hands one over, set to read the tracker's issues unless the test says otherwise. */
function account(id: string, config: unknown = READS_ISSUES): Pick<SourceAccount, "id" | "source" | "config"> {
  return { id, source: "fixture", config }
}

/** Has every check of the tracker pass, and keeps the secrets each one was handed, by slot. */
function secretsHanded(tracker: ScriptedSource): Readonly<Record<string, string>>[] {
  const handed: Readonly<Record<string, string>>[] = []
  tracker.checks((secrets, passed) => {
    handed.push(secrets)
    return passed
  })
  return handed
}

/** What the promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** What the call throws, or undefined when it returns. */
function refusalOf(call: () => unknown): unknown {
  try {
    call()
  } catch (err) {
    return err
  }
  return undefined
}

/** The jobs the queue holds, by key. */
function queued(bench: Bench): QueuedJob[] {
  return bench.db.all<QueuedJob>("SELECT kind, key, payload_json AS payload, status, run_at AS runAt FROM job ORDER BY key")
}

/** A read of a stream as the queue holds it while it waits its turn. */
function pendingRead(accountId: string, stream: string, runAt: string): QueuedJob {
  return { kind: "sync", key: `${accountId}:${stream}`, payload: JSON.stringify({ accountId, stream }), status: "pending", runAt }
}

describe("connectorOf", () => {
  test("builds the connector of the account's source from what the account stores", () => {
    const tracker = new ScriptedSource()

    const connector = connectorOf(seamsOver(tracker), account(OWN))

    expect(connector.source).toBe("scripted")
    expect(tracker.builds).toEqual([{ config: { containers: ["issues"], since: null, options: {} }, baseUrl: undefined }])
  })

  test("hands the source's builder each seam it was handed itself", () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed: BuildOptions[] = []
    const noting: ConnectorRegistry = {
      ...seams.connectors,
      fixture: {
        ...tracker.entry,
        build(options) {
          handed.push(options)
          return tracker.entry.build(options)
        }
      }
    }

    connectorOf({ ...seams, connectors: noting }, account(OWN))

    const [built] = handed
    expect(handed).toHaveLength(1)
    expect(built?.files).toBe(seams.files)
    expect(built?.http).toBe(seams.http)
    expect(built?.sockets).toBe(seams.sockets)
    expect(built?.clock).toBe(seams.clock)
    expect(built?.logger).toBe(seams.logger)
  })

  test("hands the connector the secret the core holds for that account and slot", async () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed = secretsHanded(tracker)
    seams.secrets.set(`source.${OWN}.token`, "tok-a")

    await connectorOf(seams, account(OWN)).check(NEVER)

    expect(handed).toEqual([{ token: "tok-a" }])
  })

  test("rejects with SecretNotHeldError while no secret is held, and hands one out once it is set, to a connector built before", async () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed = secretsHanded(tracker)
    const connector = connectorOf(seams, account(OWN))

    const notHeld = await failureOf(connector.check(NEVER))
    seams.secrets.set(`source.${OWN}.token`, "tok-a")
    const answer = await connector.check(NEVER)

    expect(notHeld).toBeInstanceOf(SecretNotHeldError)
    expect(notHeld).toMatchObject({ slot: "token" })
    expect(answer).toMatchObject({ problem: null })
    expect(handed).toEqual([{ token: "tok-a" }])
  })

  // The secret is asked for at each read: what the core holds then is what the source is shown, whenever the connector was built.
  test("hands a connector built before the secret that took another's place, and none once it is forgotten", async () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed = secretsHanded(tracker)
    seams.secrets.set(`source.${OWN}.token`, "tok-a")
    const connector = connectorOf(seams, account(OWN))
    await connector.check(NEVER)

    seams.secrets.set(`source.${OWN}.token`, "tok-b")
    await connector.check(NEVER)
    seams.secrets.set(`source.${OWN}.token`, null)
    const forgotten = await failureOf(connector.check(NEVER))

    expect(handed).toEqual([{ token: "tok-a" }, { token: "tok-b" }])
    expect(forgotten).toBeInstanceOf(SecretNotHeldError)
  })

  test("never hands an account another account's secret", async () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed = secretsHanded(tracker)
    seams.secrets.set(`source.${OWN}.token`, "tok-a")

    const withoutItsOwn = await failureOf(connectorOf(seams, account(OTHER)).check(NEVER))
    seams.secrets.set(`source.${OTHER}.token`, "tok-b")
    await connectorOf(seams, account(OTHER)).check(NEVER)
    await connectorOf(seams, account(OWN)).check(NEVER)

    expect(withoutItsOwn).toBeInstanceOf(SecretNotHeldError)
    expect(handed).toEqual([{ token: "tok-b" }, { token: "tok-a" }])
  })

  test("refuses a source no connector exists for, and a stored configuration that does not fit", () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)

    // The account of kept meetings, and a loaded workspace's, whose configuration names a folder and no container.
    const noConnector = refusalOf(() => connectorOf(seams, { id: "meetings", source: "meeting", config: {} }))
    const otherShape = refusalOf(() => connectorOf(seams, account(OWN, { path: "/made-up" })))

    expect(noConnector).toBeInstanceOf(RpcError)
    expect(noConnector).toMatchObject({ code: "not_found" })
    expect(otherShape).toBeInstanceOf(RpcError)
    expect(otherShape).toMatchObject({ code: "invalid_params" })
    expect(tracker.builds).toEqual([])
  })

  test("a connector built without the offer is handed the account's own secret while the offer is checked, and one built with it the offered one", async () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed = secretsHanded(tracker)
    seams.secrets.set(`source.${OWN}.token`, "tok-a")
    seams.secrets.set(`candidate.${OWN}.token`, "tok-b")

    await connectorOf(seams, account(OWN)).check(NEVER)
    await connectorOf(seams, account(OWN), {}).check(NEVER)
    await connectorOf(seams, account(OWN), { candidate: false }).check(NEVER)
    await connectorOf(seams, account(OWN), { candidate: true }).check(NEVER)

    expect(handed).toEqual([{ token: "tok-a" }, { token: "tok-a" }, { token: "tok-a" }, { token: "tok-b" }])
  })

  // An offer may leave a slot out: the account's own secret is then the one that goes with what was offered.
  test("a connector built with the offer is handed the account's secret where none was offered, and no other account's offer", async () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed = secretsHanded(tracker)
    seams.secrets.set(`candidate.${OTHER}.token`, "tok-b")

    const neither = await failureOf(connectorOf(seams, account(OWN), { candidate: true }).check(NEVER))
    seams.secrets.set(`source.${OWN}.token`, "tok-a")
    await connectorOf(seams, account(OWN), { candidate: true }).check(NEVER)

    expect(neither).toBeInstanceOf(SecretNotHeldError)
    expect(neither).toMatchObject({ slot: "token" })
    expect(handed).toEqual([{ token: "tok-a" }])
  })

  test("an offer alone is what a connector built with it is handed, and one built without it is handed nothing", async () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed = secretsHanded(tracker)
    seams.secrets.set(`candidate.${OWN}.token`, "tok-b")

    const withoutTheOffer = await failureOf(connectorOf(seams, account(OWN)).check(NEVER))
    await connectorOf(seams, account(OWN), { candidate: true }).check(NEVER)

    expect(withoutTheOffer).toBeInstanceOf(SecretNotHeldError)
    expect(handed).toEqual([{ token: "tok-b" }])
  })

  // The secret is asked for at each read, so a connector built with an offer does not go on showing it once the offer is settled.
  test("a connector built with the offer is handed the account's own secret once the offer is gone", async () => {
    const tracker = new ScriptedSource()
    const seams = seamsOver(tracker)
    const handed = secretsHanded(tracker)
    seams.secrets.set(`source.${OWN}.token`, "tok-a")
    seams.secrets.set(`candidate.${OWN}.token`, "tok-b")
    const connector = connectorOf(seams, account(OWN), { candidate: true })
    await connector.check(NEVER)

    seams.secrets.set(`candidate.${OWN}.token`, null)
    await connector.check(NEVER)

    expect(handed).toEqual([{ token: "tok-b" }, { token: "tok-a" }])
  })

  // The settings are asked at each build, so an address that is set or taken away reaches the next connector.
  test("hands a connector the address the settings give its source, and none when they give none", () => {
    const tracker = new ScriptedSource()
    let endpoints: Settings["sources.endpoints"] = { fixture: "http://localhost:4010" }
    const seams: ConnectorSeams = { ...seamsOver(tracker), settings: () => ({ "sources.endpoints": endpoints }) }

    connectorOf(seams, account(OWN))
    const given = tracker.builds.at(-1)?.baseUrl
    endpoints = {}
    connectorOf(seams, account(OWN))

    expect(given).toBe("http://localhost:4010")
    expect(tracker.builds).toHaveLength(2)
    expect(tracker.builds.at(-1)?.baseUrl).toBeUndefined()
  })

  // Neither the source's own host nor the address's: a host is allowed where it is known that a credential is held.
  test("allows no host for it", () => {
    const tracker = new ScriptedSource({ hosts: ["tracker.example.test"] })
    const platform = createTestPlatform()
    const connectors = { ...CONNECTORS, fixture: tracker.entry }
    const atItsOwn: ConnectorSeams = { ...platform, connectors, settings: () => ({ "sources.endpoints": {} }) }
    const atTheAddress = { ...atItsOwn, settings: () => ({ "sources.endpoints": { fixture: "http://localhost:4010" } }) }

    connectorOf(atItsOwn, account(OWN))
    connectorOf(atTheAddress, account(OWN))

    expect(tracker.builds.map((built) => built.baseUrl)).toEqual([undefined, "http://localhost:4010"])
    expect(platform.allowList.hosts()).toEqual([])
  })

  // An account's source is stored text, and may be a name every object answers to: no address is looked for under such a name.
  test.each(["meeting", "Fixture", "constructor", "toString", "__proto__"])(
    "refuses %j, a source the registry lacks, as before",
    (source) => {
      const tracker = new ScriptedSource()
      const settings = (): Pick<Settings, "sources.endpoints"> => ({ "sources.endpoints": { fixture: "http://localhost:4010" } })

      const refusal = refusalOf(() => connectorOf({ ...seamsOver(tracker), settings }, { id: OWN, source, config: READS_ISSUES }))

      expect(refusal).toBeInstanceOf(RpcError)
      expect(refusal).toMatchObject({ code: "not_found" })
      expect(tracker.builds).toEqual([])
    }
  )
})

describe("candidateSecretName", () => {
  test.each(SOURCE_SECRET_SLOT_SCHEMA.options)("names a secret offered for the slot %s after its account and the slot", (slot) => {
    expect(candidateSecretName(OWN, slot)).toBe(`candidate.${OWN}.${slot}`)
  })

  // A vault keeps keys and sources' secrets by their names: a name that is neither is one it is never handed to keep.
  test.each(SOURCE_SECRET_SLOT_SCHEMA.options)("gives an offer for the slot %s no name a key or a source's secret has", (slot) => {
    const name = candidateSecretName(OWN, slot)

    expect(parseSourceSecretName(name)).toBeUndefined()
    expect(SECRET_NAMES.filter((key) => key === name)).toEqual([])
  })
})

describe("syncRequest", () => {
  test("asks for a stream to be read under the account's id, a colon and the stream", () => {
    expect(syncRequest("A", "channel:launch")).toEqual({
      kind: "sync",
      key: "A:channel:launch",
      payload: { accountId: "A", stream: "channel:launch" }
    })
  })
})

describe("refetchRequest and sweepRequest", () => {
  test("a request to read items again, and one to sweep, are keyed by the account and the stream", () => {
    expect(refetchRequest("A", "issues")).toEqual({ kind: "refetch", key: "A:issues", payload: { accountId: "A", stream: "issues" } })
    expect(sweepRequest("A", "issues")).toEqual({ kind: "sweep", key: "A:issues", payload: { accountId: "A", stream: "issues" } })
  })
})

describe("queueStreams", () => {
  test("queues one read a stream, due at once, however often it is asked", () => {
    const bench = openBench()
    // A read that waits out a pause, as one whose source asked for a rest does.
    enqueue(bench, { ...syncRequest(OWN, "issues"), delayMs: 60_000 })
    const waiting = queued(bench)

    queueStreams(bench, OWN, ["issues", "channel:launch"])
    const asked = queued(bench)
    bench.clock.advance(MINUTE)
    queueStreams(bench, OWN, ["issues", "channel:launch"])

    expect(waiting).toEqual([pendingRead(OWN, "issues", afterMs(60_000))])
    expect(asked).toEqual([pendingRead(OWN, "channel:launch", at(0)), pendingRead(OWN, "issues", at(0))])
    expect(queued(bench)).toEqual(asked)
  })

  test("queues a stream that is named twice once, nothing for no stream, and each account's reads apart", () => {
    const bench = openBench()

    queueStreams(bench, OWN, ["issues", "issues"])
    queueStreams(bench, OWN, [])
    bench.clock.advance(MINUTE)
    queueStreams(bench, OTHER, ["issues"])

    expect(queued(bench)).toEqual([pendingRead(OWN, "issues", at(0)), pendingRead(OTHER, "issues", at(1))])
  })
})

describe("slotsOf", () => {
  test("knows the slots of a source the protocol names, and none of another's", () => {
    expect(slotsOf("fixture")).toEqual(["token"])
    expect(slotsOf("meeting")).toEqual([])
  })

  test.each(SOURCE_NAMES)("gives %s the slots the protocol lists for it", (source) => {
    expect(slotsOf(source)).toEqual(SOURCE_SECRET_SLOTS[source])
  })

  // An account's source is stored text, and may be a name every object answers to.
  test.each(["", "Fixture", "fixture ", "constructor", "toString", "__proto__"])("knows no slot of %j, which names no source", (source) => {
    expect(slotsOf(source)).toEqual([])
  })
})

describe("STREAM_JOBS", () => {
  test("names the kinds of the jobs about one stream", () => {
    expect([SYNC_JOB, REFETCH_JOB, SWEEP_JOB, CODE_JOB]).toEqual(["sync", "refetch", "sweep", "code"])
    expect(STREAM_JOBS).toEqual(["sync", "refetch", "sweep", "code"])
  })
})
