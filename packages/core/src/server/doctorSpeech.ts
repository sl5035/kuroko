import type { DoctorCheck, DoctorCodes } from "@kuroko/protocol"
import type { SttError, SttProvider, SttStream } from "../live/stt/types"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { readSettings } from "../store/settings"
import type { SessionService } from "./session"
import type { SttChoice } from "./stt"

export interface SpeechKeyDependencies {
  db: Db
  logger: Logger
  clock: Clock
  stt: SttChoice
  sessionService: Pick<SessionService, "standing">
}

/** How a provider answered a stream it was sent nothing on: it took it, it refused it, or it said nothing in time. */
type Answer = "taken" | "silent" | SttError

// The HTTP status of a key the provider knows, and which lacks a right the stream needs.
const FORBIDDEN = 403

/**
 * Tries the key of the speech-to-text provider a meeting would use by opening a stream there and sending it no audio: the
 * check ends as the provider takes the stream or refuses it, or as `signal` aborts. Undefined while no provider has a key.
 */
export async function speechKeyCheck(dependencies: SpeechKeyDependencies, signal: AbortSignal): Promise<DoctorCheck | undefined> {
  const { db, logger, clock, stt, sessionService } = dependencies
  const provider = stt.configured()
  if (provider === null) return undefined
  // An address the user set in place of the provider's own is where the stream goes, and so where the key is tried.
  const customAddress = readSettings(db, logger)["stt.endpoints"][provider] !== undefined
  const check = (status: DoctorCheck["status"], code: DoctorCodes["key"], fields: DoctorCheck["fields"] = {}): DoctorCheck => ({
    id: `key.${provider}`,
    status,
    code,
    fields: { provider, customAddress, ...fields }
  })
  // A meeting's own streams say whether the key works, and a provider can count one more against the streams it allows.
  if (sessionService.standing().state !== "idle") return check("unknown", "meeting_live")
  // The key goes nowhere for a caller that has gone already, or a check whose time is up.
  if (signal.aborted) return check("unknown", "no_reply")
  const { stream, answer } = opened(stt.provider(), signal)
  const answered = await answer
  if (answered === "silent") return check("unknown", "no_reply")
  if (answered !== "taken") return check(...verdictOf(answered), answered.code === undefined ? {} : { status: answered.code })
  // Asked a turn later, never from the listener: the stream tells it from inside its own handling of the open or of a message.
  await clock.turn()
  // It never rejects, and closes the stream within the 5 s it waits for the provider's last words, which the check does not.
  void stream.finish()
  return check("ok", "key_ok")
}

/**
 * Opens a stream with no key terms, and answers with the first thing it tells of itself: that the provider took it, or why
 * it closed. Should `signal` abort before either, the stream is ended at once and the answer is that the provider was silent.
 */
function opened(provider: SttProvider, signal: AbortSignal): { stream: SttStream; answer: Promise<Answer> } {
  let tell: (answer: Answer) => void = () => {}
  const answer = new Promise<Answer>((resolve) => {
    tell = (answered) => {
      signal.removeEventListener("abort", giveUp)
      resolve(answered)
    }
  })
  const stream = provider.open({
    keyterms: [],
    listener: {
      partial() {},
      final() {},
      turnEnd() {},
      dropped() {},
      accepted: () => tell("taken"),
      closed(error) {
        // A stream closes with no error only once its owner ended it, which this check does only after its answer.
        if (error !== undefined) tell(error)
      }
    }
  })
  function giveUp(): void {
    tell("silent")
    stream.abort()
  }
  signal.addEventListener("abort", giveUp, { once: true })
  return { stream, answer }
}

/** What a provider's refusal of the stream says of the key, by the kind of failure and its status or close code. */
function verdictOf({ failure, code }: SttError): [DoctorCheck["status"], DoctorCodes["key"]] {
  switch (failure) {
    case "auth":
      return code === FORBIDDEN ? ["fail", "key_restricted"] : ["fail", "key_rejected"]
    case "rate_limited":
      return ["warn", "rate_limited"]
    case "unavailable":
      return ["unknown", "unavailable"]
    case "bad_request":
      return ["warn", "check_failed"]
  }
}
