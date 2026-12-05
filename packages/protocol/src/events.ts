import * as z from "zod"
import { SETTING_KEY_SCHEMA } from "./settings"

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
