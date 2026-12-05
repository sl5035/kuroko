import * as z from "zod"

/** Where the meeting session stands. A core has one session; `starting` lasts only for the call that starts it. */
export const SESSION_STATE_SCHEMA = z.enum(["idle", "starting", "live", "paused", "finishing"])

export type SessionState = z.infer<typeof SESSION_STATE_SCHEMA>

/** The channel is the speaker: the microphone is the user, system audio is everyone else. */
export const MEETING_CHANNEL_SCHEMA = z.enum(["microphone", "system"])

export type MeetingChannel = z.infer<typeof MEETING_CHANNEL_SCHEMA>

/** A moment or a length in a meeting, in whole milliseconds from its start. */
export const MEETING_MS_SCHEMA = z.int().nonnegative()

/** The longest the clock of one session runs, in milliseconds: a day. */
export const MAX_SESSION_MS = 86_400_000

/**
 * A moment of a session as a client that heard it times it, in whole milliseconds from the session's start. The core adds
 * where the meeting had got to before, and a time of a day at the most leaves that sum one a number holds exactly.
 */
export const SESSION_MS_SCHEMA = MEETING_MS_SCHEMA.max(MAX_SESSION_MS)
