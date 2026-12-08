import { SETTINGS } from "@kuroko/protocol"
import type { Connector } from "../../connectors/contract"
import { SecretNotHeldError } from "../../connectors/errors"
import { allowSource, type ConnectorRegistry, createConnector } from "../../connectors/registry"
import type { Clock } from "../../platform/clock"
import { createAllowList } from "../../platform/http"
import { FakeClock } from "../fakeClock"
import { MemoryLogger } from "../memoryLogger"
import { createTestPlatform, type TestPlatform } from "../testPlatform"
import { liveNetwork, recordingHttp, standingClock } from "./live"
import { keptHeaders, type RecordingRules, type Replacement } from "./normalize"
import { RecordingStoppedError, Tape, type TapeSection } from "./tape"

/** What the recorder and the probe are told of the source they ask. */
export interface AskedSource {
  /** The source, by its name in the registry. */
  source: string
  registry: ConnectorRegistry
  /** The account's configuration the connector is built from. */
  config: { containers: string[]; since: string | null; options: Record<string, unknown> }
  /** The texts of the throwaway account that are replaced in what the source says, each with what is written in its place. */
  replacements: Replacement[]
  /** The response headers to keep beside the fixed ones and those the source's rate profile names. */
  headers: string[]
  /** The paths the connector posts a read to. */
  reads: string[]
  /** The account's secrets, by slot. */
  secrets: Record<string, string>
  /** The address on this Mac the source is asked at in place of its own, or null to ask the source itself. */
  endpoint: string | null
}

export interface RecorderSeams {
  /** Tells a first pass when it is made, and runs the limit of every request. */
  clock: Clock
  /** Takes one line of what there is to say. */
  say(line: string): void
}

/** Which section of a tape each kind of read is answered from and recorded in; a kind with none is hidden from whoever reads. */
export interface TapeSections {
  sync: TapeSection
  check: TapeSection
  listIds?: TapeSection
  fetch?: TapeSection
}

/** A source that is being asked: where it is reached, and how its connector is built on a tape. */
export interface Session {
  /** The hosts the source is reached at now. */
  hosts: readonly string[]
  /** A new tape of what the source says; `keeps` says which statuses it may hold, a recording's own when omitted. */
  tape(keeps?: (status: number) => boolean): Tape
  /**
   * The source's connector for one life, each kind of read on its section of the tape. Its clock tells the platform's time; a pause
   * it asks for is waited out up to a minute past that time, else stops the recording, unless `pauses` is "kept": then it is handed on.
   */
  connector(tape: Tape, platform: TestPlatform, sections: TapeSections, pauses?: "kept"): Connector
  /** A platform of doubles whose clock stands at a moment: the connector takes its log, its files, its sockets and its threads from it. */
  standingAt(moment: string): TestPlatform
}

// The headers that carry a credential: none is kept, whoever asks for it.
const NEVER_KEPT: ReadonlySet<string> = new Set(["set-cookie", "set-cookie2", "cookie", "authorization", "proxy-authorization"])
// The longest pause a recording waits out: a pace a connector keeps asks for seconds, and a spent budget for far longer.
const LONGEST_WAITED_PAUSE_MS = 60_000

/** Allows the source's hosts on a list of the recorder's own, and prepares how what it says is written down. */
export function openSession(request: AskedSource, seams: RecorderSeams): Session {
  const { registry, source, config, replacements, endpoint } = request
  // Looked for among the registry's own entries: a name every object has, such as constructor, is no source.
  const entry = Object.entries(registry).find(([name]) => name === source)?.[1]
  if (entry === undefined) throw new RecordingStoppedError(`no connector exists for the source ${source}`)
  const [host] = entry.hosts
  if (host === undefined) throw new RecordingStoppedError(`the source ${source} makes no request, so there is nothing to ask it`)
  // Such a made-up text would leave the account's own in the file, or be written over by the replacement that follows it.
  if (replacements.some(({ to }) => replacements.some(({ from }) => to.includes(from)))) {
    throw new RecordingStoppedError("a made-up text holds a text of the account that is to be replaced: choose another")
  }
  const carrier = request.headers.map((name) => name.toLowerCase()).find((name) => NEVER_KEPT.has(name))
  if (carrier !== undefined) throw new RecordingStoppedError(`a header that carries a credential is never kept: ${carrier}`)
  if (endpoint !== null) assertStandIn(source, endpoint)

  // A list of the recorder's own, which holds the source's hosts or the stand-in's and no other: nothing else can be reached.
  const allowList = createAllowList()
  const { baseUrl, hosts } = allowSource(allowList, entry, endpoint ?? undefined)
  const rules: RecordingRules = {
    keptHeaders: keptHeaders(entry.rateProfile, request.headers),
    replacements,
    address: baseUrl === undefined ? undefined : { asked: new URL(baseUrl).origin, own: `https://${host}` },
    secrets: Object.values(request.secrets)
  }
  // What the network logs is nobody's to read: the connector's own seam logs each request to the platform it was built on.
  const network = liveNetwork({ allowList, clock: seams.clock, logger: new MemoryLogger() })
  const secret = (slot: string): Promise<string> => {
    const held = request.secrets[slot]
    return held === undefined ? Promise.reject(new SecretNotHeldError(slot)) : Promise.resolve(held)
  }

  return {
    hosts,
    tape: (keeps) => new Tape({ network, rules, reads: request.reads, keeps }),
    standingAt: (moment) => createTestPlatform({ clock: new FakeClock(Date.parse(moment)) }),
    connector(tape, platform, sections, pauses) {
      // A read is made at the platform's moment, and a request's time limit runs on the recorder's own clock.
      const clock = standingClock(platform.clock, seams.clock)
      const { files, sockets, workers, logger } = platform
      const on = (section: TapeSection): Connector => {
        const http = recordingHttp({ allowList, clock, logger }, tape.life(section))
        return createConnector(registry, source, { config, files, http, sockets, workers, clock, logger, secret, baseUrl })
      }
      const feed = on(sections.sync)
      const checker = on(sections.check)
      const lister = sections.listIds === undefined ? undefined : on(sections.listIds)
      const asker = sections.fetch === undefined ? undefined : on(sections.fetch)
      const listIds = lister?.listIds?.bind(lister)
      const askById = asker?.fetch?.bind(asker)
      return {
        source: feed.source,
        capabilities: feed.capabilities,
        check: (signal) => checker.check(signal),
        streams: () => feed.streams(),
        async *sync(stream, cursor, window, signal) {
          for await (const batch of feed.sync(stream, cursor, window, signal)) {
            const { resumeAt } = batch
            if (resumeAt === undefined || pauses === "kept") {
              yield batch
              continue
            }
            // The moment a read is made at stands still: a pause is reckoned from it, and waited out on the recorder's own timers.
            const wait = Date.parse(resumeAt) - clock.now()
            // A longer pause, or one at no moment, is not waited out: what followed it would be recorded of a source half read.
            if (!(wait <= LONGEST_WAITED_PAUSE_MS)) {
              throw tape.stop(`the connector asks not to be read again before ${resumeAt}: record then`)
            }
            yield batch
            await seams.clock.sleep(wait, signal)
          }
        },
        // No member at all where the connector has none or no section is named for it: a capability is told by its member alone.
        ...(listIds === undefined ? {} : { listIds }),
        ...(askById === undefined ? {} : { fetch: askById })
      }
    }
  }
}

/** Throws unless an address may stand in for a source's own: one on this Mac, by the rule of the setting for it, and at its root. */
function assertStandIn(source: string, endpoint: string): void {
  // The setting's own rule, held here too: whoever calls, a credential goes to the source or to this Mac, and nowhere else.
  if (!SETTINGS["sources.endpoints"].schema.safeParse({ [source]: endpoint }).success) {
    throw new RecordingStoppedError("the address given in place of the source's own is not one on this Mac")
  }
  // Only the origin is written as the source's own, so anything behind it would be written into addresses no connector asks its source at.
  const { href, origin } = new URL(endpoint)
  if (href !== `${origin}/`) {
    throw new RecordingStoppedError("the address given in place of the source's own has a path: a stand-in is asked at its root")
  }
}
