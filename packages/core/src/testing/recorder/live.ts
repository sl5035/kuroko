import type { Clock } from "../../platform/clock"
import { type AllowList, createHttp, type Fetch, type Http } from "../../platform/http"
import type { Logger } from "../../platform/logger"

// The one file of the test doubles that the lint lets build the HTTP seam: what a recording needs of it is here, and nothing else is.

/** The network itself, as the real HTTP seam reaches it: refused for a host off the list, and never followed through a redirect. */
export function liveNetwork(seams: { allowList: AllowList; clock: Clock; logger: Logger }): Fetch {
  return createHttp(seams).fetch
}

/** The real HTTP seam around a network of the recorder's own, which keeps what was said: a connector is handed this. */
export function recordingHttp(seams: { allowList: AllowList; clock: Clock; logger: Logger }, network: Fetch): Http {
  return createHttp({ ...seams, fetch: network })
}

/** A clock that tells the time and zone of `moment` and waits on `timers`: a read is made at a moment of a recording, with real limits. */
export function standingClock(moment: Pick<Clock, "now" | "timeZone">, timers: Clock): Clock {
  return {
    now: () => moment.now(),
    monotonic: () => timers.monotonic(),
    setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
    sleep: (ms, signal) => timers.sleep(ms, signal),
    turn: () => timers.turn(),
    timeZone: () => moment.timeZone()
  }
}
