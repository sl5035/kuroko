import * as z from "zod"
import { MEETING_CHANNEL_SCHEMA, MEETING_MS_SCHEMA, SESSION_STATE_SCHEMA } from "./session"
import { SETTING_KEY_SCHEMA } from "./settings"
import {
  ABSTAIN_REASON_SCHEMA,
  ANSWER_CITATION_SCHEMA,
  ANSWER_ERROR_SCHEMA,
  ANSWER_ID_SCHEMA,
  ANSWER_LINE_REASON_SCHEMA,
  ANSWER_LINE_SCHEMA,
  ANSWER_OUTCOME_SCHEMA,
  ANSWER_TIMINGS_SCHEMA,
  LEG_STATUSES_SCHEMA,
  SUGGESTION_STATE_SCHEMA,
  TRAIL_STEP_SCHEMA
} from "./shapes"

export interface EventDefinition {
  params: z.ZodType
  /** Whether the shell may forward the event to an interface window. */
  window: boolean
}

/** Every event the core emits; a connection receives only the ones it subscribed to. */
export const EVENTS = {
  "core.status": {
    // A core that can be reached has started, so stopping is the one status left for it to announce.
    params: z.strictObject({ status: z.enum(["stopping"]) }),
    window: true
  },
  "settings.changed": {
    // The settings whose value is now another than it was. A client that wants the values asks for them.
    params: z.strictObject({ keys: z.array(SETTING_KEY_SCHEMA).min(1) }),
    window: true
  },
  "session.state": {
    params: z.strictObject({
      state: SESSION_STATE_SCHEMA,
      // The meeting the session is in, or was in when it went idle.
      meetingId: z.string(),
      // What brought the change about: the call that asked for it, a core that stops, a key that changed, or what went wrong.
      reason: z.enum(["start", "pause", "resume", "finish", "discard", "stop", "stt_failed", "stt_auth", "stt_key_changed", "failed"])
    }),
    window: true
  },
  "session.transcript": {
    params: z.strictObject({
      meetingId: z.string(),
      // The line's number in its meeting; null while its words are still in progress. The numbers follow the order the
      // lines were said in: a microphone line, which waits for the echo filter, can be told of after a higher number.
      seq: z.int().positive().nullable(),
      channel: MEETING_CHANNEL_SCHEMA,
      text: z.string(),
      // A final line is stored before it is told of, and its text does not change again.
      final: z.boolean(),
      startMs: MEETING_MS_SCHEMA,
      endMs: MEETING_MS_SCHEMA,
      // Whether the microphone only picked up the other side's voice from the speakers.
      echo: z.boolean()
    }),
    window: true
  },
  "session.notice": {
    params: z.strictObject({
      code: z.enum(["stt_reconnecting", "stt_recovered", "stt_failed", "stt_auth", "stt_key_changed", "audio_gap"]),
      channel: MEETING_CHANNEL_SCHEMA
    }),
    window: true
  },
  "meetings.changed": {
    // The meeting that began, ended, changed its status or was erased. A client that wants to know which asks for it.
    params: z.strictObject({ meetingId: z.string() }),
    window: true
  },
  "sources.changed": {
    // The accounts whose listing is now another than it was, one that was connected or removed among them. A client that
    // wants to know what changed asks for the list.
    params: z.strictObject({ accountIds: z.array(z.string()).min(1) }),
    window: true
  },
  // What an answer is doing: searching, waiting for the model, following up with a deeper search of its own and waiting again,
  // then waiting for its lines' checks. `following_up` and `checking` are told and never stored: answer.get says `running`.
  "answer.state": {
    params: z
      .strictObject({
        answerId: ANSWER_ID_SCHEMA,
        state: z.enum(["retrieving", "generating", "following_up", "checking"]),
        // The question the answer is for, as it was typed or as it was taken from a meeting: with the state retrieving,
        // which is the first thing told of an answer, and with no other.
        question: z.string().optional()
      })
      .refine(({ state, question }) => (state === "retrieving") === (question !== undefined)),
    window: true
  },
  // A step of an answer's deeper search, once it has run: told only after `following_up`, while the answer runs. It is
  // content, as a line is.
  "answer.step": {
    params: z.strictObject({ answerId: ANSWER_ID_SCHEMA, step: TRAIL_STEP_SCHEMA }),
    window: true
  },
  // One line of an answer, sent the moment it has passed its checks in code, or, where it was held for the check of what it
  // claims, once that check has confirmed it. Nothing else of a model's reply is ever sent.
  "answer.line": {
    params: z.strictObject({ answerId: ANSWER_ID_SCHEMA, line: ANSWER_LINE_SCHEMA }),
    window: true
  },
  // What the check of one line came to, by the line's number, sent once for every line that was sent as `checking`, before
  // the answer's end. A line that was settled is told of again only as `withdrawn`, when it goes with another line.
  "answer.check": {
    params: z.strictObject({
      answerId: ANSWER_ID_SCHEMA,
      n: z.int().positive(),
      state: z.enum(["confirmed", "not_confirmed", "withdrawn"]),
      reason: ANSWER_LINE_REASON_SCHEMA
    }),
    window: true
  },
  // Every excerpt the answer cites so far, sent before the first line that cites one not told of yet.
  "answer.citations": {
    params: z.strictObject({ answerId: ANSWER_ID_SCHEMA, citations: z.array(ANSWER_CITATION_SCHEMA).min(1) }),
    window: true
  },
  // The end of an answer, sent once for every answer that was asked for, however it ends.
  "answer.done": {
    params: z
      .strictObject({
        answerId: ANSWER_ID_SCHEMA,
        outcome: ANSWER_OUTCOME_SCHEMA,
        // Why nothing is recorded: with the outcome not_recorded, and with no other.
        reason: ABSTAIN_REASON_SCHEMA.optional(),
        // What failed: with the outcome failed, and with no other.
        error: ANSWER_ERROR_SCHEMA.optional(),
        timings: ANSWER_TIMINGS_SCHEMA,
        // How each leg of the answer's search ended; null when the answer ended before its search had.
        legs: LEG_STATUSES_SCHEMA.nullable()
      })
      .refine(
        ({ outcome, reason, error }) =>
          (outcome === "not_recorded") === (reason !== undefined) && (outcome === "failed") === (error !== undefined)
      ),
    window: true
  },
  // The stored answers that are no longer what a client read: lines or a deeper search's steps went with a source its model was sent, an
  // answer that told a line ended keeping none, or the meeting went. An id may be of one not yet shown. A client asks for each it wants.
  "answers.changed": {
    params: z.strictObject({ answerIds: z.array(ANSWER_ID_SCHEMA).min(1) }),
    window: true
  },
  // The chip that shows and whether chips are paused, told at each change of either.
  "suggestion.state": { params: SUGGESTION_STATE_SCHEMA, window: true },
  // What calendar.events answers is now another than it was: a cue came or went, the match changed, or a meeting became one the
  // meeting in session could be matched to or stopped being one. A client that wants it asks.
  "calendar.changed": { params: z.strictObject({}), window: true },
  // The subjects of which a value, or the time it held, is no longer what a client read: it changed, or what it rested on was
  // deleted. What an owner is called and how a beginning is known can change with no event. Ids alone, and to no window.
  "facts.changed": {
    params: z.strictObject({ subjectIds: z.array(z.string().min(1)).min(1) }),
    window: false
  }
} as const satisfies Record<string, EventDefinition>

export type EventName = keyof typeof EVENTS

/** What a listener for the event receives. */
export type EventParams<E extends EventName> = z.output<(typeof EVENTS)[E]["params"]>

export function isEventName(name: string): name is EventName {
  return Object.hasOwn(EVENTS, name)
}

export const EVENT_NAMES: readonly EventName[] = Object.keys(EVENTS).filter(isEventName)

export const EVENT_NAME_SCHEMA = z.enum(EVENT_NAMES)

/** The events the shell may forward to an interface window. */
export const WINDOW_EVENTS: readonly EventName[] = EVENT_NAMES.filter((name) => EVENTS[name].window)
