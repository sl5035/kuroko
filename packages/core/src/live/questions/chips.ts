import type { Cancel, Clock } from "../../platform/clock"
import type { Logger } from "../../platform/logger"
import type { ChipOutcome } from "../../store/candidates"

/** An unopened chip shows this long. */
export const CHIP_SHOWN_MS = 45_000
/** No chip appears within this long of the one before. */
export const BETWEEN_CHIPS_MS = 30_000
/** A topic that had a chip has none again for this long; one whose chip was dismissed has none again while the core runs. */
export const TOPIC_COOL_DOWN_MS = 600_000
/** This many chips in a row dismissed or expired pause chips; a replaced chip counts neither way. */
export const UNOPENED_BEFORE_PAUSE = 3
/** How long chips pause then. */
export const PAUSE_MS = 600_000
/** A chip appears only once this long has passed since the user's last word. */
export const QUIET_BEFORE_CHIP_MS = 1_500
/** A chip that has waited this long for the user to stop speaking is dropped. */
export const MOST_CHIP_WAIT_MS = 20_000

/** A prepared answer whose first line was confirmed, offered as a chip. */
export interface ChipOffer {
  candidateId: string
  meetingId: string
  answerId: string
  /** What the other side said, as the classifier was shown it. Held in memory only, and only while the offer stands. */
  heard: string
  /** What the chip is about: the known things the line names, else the object the answer's first line cites. */
  topic: string
  /** When the session took the turn's end, on the monotonic clock. */
  heardAt: number
}

/** The chip a window may show, and whether chips are paused. */
export interface ChipState {
  chip: { answerId: string; meetingId: string; heard: string } | null
  paused: boolean
}

/** One chip at a time, and the guards that hold one back. */
export interface Chips {
  /** Why nothing is prepared for a candidate of this topic: chips are paused, or the topic cools or was dismissed; null if neither. */
  blocked(topic: string | null): "paused" | "topic" | null
  /** Shows the offer as the chip now, once the user has stopped speaking, or not at all, as the guards say. */
  offer(offer: ChipOffer): void
  /** The user said words that are no echo: a chip appears only 1,500 ms after the last. */
  userSpoke(): void
  /** The meeting's session is no longer live: its chip goes, and no offer of it waits. */
  left(meetingId: string): void
  /** The user had the answer of the chip or of a waiting offer shown: true when its chip was showing. */
  opened(answerId: string): boolean
  /** The user took the chip of this answer away; nothing for a chip that is not showing. */
  dismissed(answerId: string): void
  /**
   * The answer of this chip, or of a waiting offer, can no longer be shown, or its first line was found against after all: it goes,
   * settled with the code the caller names and its chip's time, counting toward no pause.
   */
  withdrawn(answerId: string, chip: "erased" | "not_confirmed"): void
  state(): ChipState
}

export interface ChipsDeps {
  clock: Clock
  logger: Logger
  /** Whether the user has chips on, asked as a chip is due and as its state is read. */
  enabled(): boolean
  /** Told the state at each change of the chip or of the pause. */
  tell(state: ChipState): void
  /** Told once what came of an offer, with how long after its turn's end its chip appeared, or null when none did. */
  settled(offer: ChipOffer, chip: ChipOutcome, chipMs: number | null): void
}

const SCOPE = "live"

/** The chip that shows, and how long after its turn's end it appeared. */
interface Shown {
  offer: ChipOffer
  chipMs: number
  cancelExpiry: Cancel
}

/** Builds the chips of a core; the pause, the topics and the time of the last chip are kept while it runs, across meetings. */
export function createChips(deps: ChipsDeps): Chips {
  const { clock, logger } = deps
  let shown: Shown | null = null
  // The offers that wait for the user to stop speaking, each with what cancels its wait.
  const waiting = new Map<ChipOffer, Cancel>()
  // On the monotonic clock: when the last chip appeared, when each topic's did, and the user's last word.
  let lastChipAt = -Infinity
  const topicShownAt = new Map<string, number>()
  const dismissedTopics = new Set<string>()
  let lastWordAt = -Infinity
  // The chips dismissed or expired since the last that was opened, or since the last pause began.
  let unopened = 0
  let paused = false

  function blockedAt(topic: string | null, now: number): "paused" | "topic" | null {
    if (paused) return "paused"
    if (topic === null) return null
    const cooling = now - (topicShownAt.get(topic) ?? -Infinity) < TOPIC_COOL_DOWN_MS
    return cooling || dismissedTopics.has(topic) ? "topic" : null
  }

  /** What holds a chip of this topic back now, the guards looked at in their order; null when none does. */
  function heldBack(topic: string, now: number): ChipOutcome | null {
    if (!deps.enabled()) return "off"
    const blocked = blockedAt(topic, now)
    if (blocked !== null) return blocked
    return now - lastChipAt < BETWEEN_CHIPS_MS ? "gap" : null
  }

  /** Settles an offer a guard holds back, has it wait for the user to stop speaking, or shows it. */
  function consider(offer: ChipOffer, offeredAt: number): void {
    const now = clock.monotonic()
    const held = heldBack(offer.topic, now)
    if (held !== null) {
      deps.settled(offer, held, null)
    } else if (now - lastWordAt >= QUIET_BEFORE_CHIP_MS) {
      show(offer, now)
    } else if (now - offeredAt >= MOST_CHIP_WAIT_MS) {
      deps.settled(offer, "speaking", null)
    } else {
      const due = Math.min(lastWordAt + QUIET_BEFORE_CHIP_MS, offeredAt + MOST_CHIP_WAIT_MS)
      const lookAgain = (): void => {
        waiting.delete(offer)
        consider(offer, offeredAt)
      }
      waiting.set(offer, clock.setTimeout(lookAgain, due - now))
    }
  }

  function show(offer: ChipOffer, now: number): void {
    takeAway("replaced")
    lastChipAt = now
    topicShownAt.set(offer.topic, now)
    shown = { offer, chipMs: Math.round(now - offer.heardAt), cancelExpiry: clock.setTimeout(expire, CHIP_SHOWN_MS) }
    deps.tell(state())
  }

  function expire(): void {
    end(deps.enabled() ? "expired" : "off")
  }

  function end(chip: ChipOutcome): void {
    takeAway(chip)
    deps.tell(state())
  }

  /** Settles the chip that shows, if one does, and counts it toward a pause; whoever takes it away tells the state. */
  function takeAway(chip: ChipOutcome): void {
    if (shown === null) return
    const { offer, chipMs, cancelExpiry } = shown
    cancelExpiry()
    shown = null
    deps.settled(offer, chip, chipMs)
    if (chip === "opened") unopened = 0
    if (chip !== "dismissed" && chip !== "expired") return
    unopened += 1
    if (unopened < UNOPENED_BEFORE_PAUSE) return
    unopened = 0
    paused = true
    logger.info(SCOPE, "suggestions_paused", { pauseMs: PAUSE_MS })
    // Ended by its timer, not by comparing the clock: a system timer can run just before the clock reads its due time, and
    // the end it tells must hold.
    clock.setTimeout(() => {
      paused = false
      deps.tell(state())
    }, PAUSE_MS)
  }

  /** Settles each offer that waits for the user to stop speaking and matches, and cancels its wait. */
  function letGo(matches: (offer: ChipOffer) => boolean, chip: ChipOutcome): void {
    for (const [offer, cancelWait] of [...waiting]) {
      if (!matches(offer)) continue
      cancelWait()
      waiting.delete(offer)
      deps.settled(offer, chip, null)
    }
  }

  function state(): ChipState {
    if (!deps.enabled()) return { chip: null, paused: false }
    if (shown === null) return { chip: null, paused }
    const { answerId, meetingId, heard } = shown.offer
    return { chip: { answerId, meetingId, heard }, paused }
  }

  return {
    blocked: (topic) => blockedAt(topic, clock.monotonic()),
    offer: (offer) => consider(offer, clock.monotonic()),
    userSpoke() {
      lastWordAt = clock.monotonic()
    },
    left(meetingId) {
      if (shown?.offer.meetingId === meetingId) end("ended")
      letGo((offer) => offer.meetingId === meetingId, "ended")
    },
    opened(answerId) {
      if (shown?.offer.answerId !== answerId) {
        letGo((offer) => offer.answerId === answerId, "taken")
        return false
      }
      end("opened")
      return true
    },
    dismissed(answerId) {
      if (shown?.offer.answerId !== answerId) return
      dismissedTopics.add(shown.offer.topic)
      end("dismissed")
    },
    withdrawn(answerId, chip) {
      if (shown?.offer.answerId === answerId) end(chip)
      else letGo((offer) => offer.answerId === answerId, chip)
    },
    state
  }
}
