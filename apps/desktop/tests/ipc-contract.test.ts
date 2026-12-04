import { describe, expect, it } from "vitest"
import { EVENT_CHANNELS, INVOKE_CHANNELS, SEND_CHANNELS } from "../src/shared/ipc"
import { interfaceSource } from "./shellSource"

/** The channels the interface names in calls of one form, such as invoke("…"). It always names a channel outright. */
function named(call: RegExp): Set<string> {
  return new Set(interfaceSource().flatMap(({ text }) => [...text.matchAll(call)].map(([, channel]) => channel)))
}

// The preload forwards every channel listed and the shell answers it, so each one is something a window can do.
// One that no window uses is a power no window needs.
describe("the channels the bridge lists", () => {
  it("are all requests the interface makes", () => {
    const made = named(/\binvoke\(\s*"([^"]+)"/g)
    // One request has a function of its own on the bridge, for the sake of its types: api.core.call makes core:call.
    if (interfaceSource().some(({ text }) => /\bapi\.core\.call\(/.test(text))) made.add("core:call")
    expect(INVOKE_CHANNELS.filter((channel) => !made.has(channel))).toEqual([])
  })

  it("are all messages the interface sends", () => {
    const sent = named(/\bapi\.send\(\s*"([^"]+)"/g)
    expect(SEND_CHANNELS.filter((channel) => !sent.has(channel))).toEqual([])
  })

  it("are all events the interface listens for", () => {
    // A component listens with the hook. Code outside one listens with api.on, which the hook itself calls.
    const heard = named(/\b(?:useEvent|api\.on)\(\s*"([^"]+)"/g)
    expect(EVENT_CHANNELS.filter((channel) => !heard.has(channel))).toEqual([])
  })
})
