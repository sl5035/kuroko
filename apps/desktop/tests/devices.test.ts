import { describe, expect, it } from "vitest"
import { microphoneFor, microphonesOf, recheckAfterPermission, shouldReplaceMicrophone, type AudioDevice } from "../src/capture/devices"

// Labels as Chromium reports them on macOS: the connection type in brackets, and a "Default - " entry.
const builtIn: AudioDevice = { kind: "audioinput", deviceId: "mac", groupId: "g-mac", label: "MacBook Pro Microphone (Built-in)" }
const airPods: AudioDevice = { kind: "audioinput", deviceId: "pods", groupId: "g-pods", label: "AirPods (Bluetooth)" }
const usb: AudioDevice = { kind: "audioinput", deviceId: "usb", groupId: "g-usb", label: "Yeti Stereo Microphone (046d:0ab1)" }
const defaultOf = (device: AudioDevice): AudioDevice => ({ ...device, deviceId: "default", label: `Default - ${device.label}` })

describe("the microphone to open", () => {
  it("is the one you picked, Bluetooth included", () => {
    expect(microphoneFor("pods", [defaultOf(builtIn), builtIn, airPods])).toEqual({ deviceId: "pods", groupId: "g-pods" })
  })

  it("is macOS's default input when it isn't Bluetooth", () => {
    expect(microphoneFor("", [defaultOf(usb), builtIn, usb])).toEqual({ deviceId: "", groupId: "g-usb" })
  })

  it("is the built-in mic when macOS's default input is a Bluetooth headset", () => {
    expect(microphoneFor("", [defaultOf(airPods), builtIn, airPods])).toEqual({ deviceId: "mac", groupId: "g-mac" })
    const le = { ...airPods, label: "Beats Fit Pro (Bluetooth LE)" }
    expect(microphoneFor("", [defaultOf(le), builtIn, le])).toEqual({ deviceId: "mac", groupId: "g-mac" })
  })

  it("stays on the Bluetooth default when there is no built-in mic", () => {
    expect(microphoneFor("", [defaultOf(airPods), airPods, usb])).toEqual({ deviceId: "", groupId: "g-pods" })
  })

  it("is the system default when labels are hidden, before mic permission", () => {
    const hidden = [
      { ...defaultOf(airPods), label: "" },
      { ...builtIn, label: "" }
    ]
    expect(microphoneFor("", hidden)).toEqual({ deviceId: "", groupId: "g-pods" })
  })
})

describe("swapping the open mic when devices change", () => {
  const open = (groupId: string, readyState = "live") => ({ readyState, groupId })

  it("leaves the built-in mic alone when AirPods connect and become the default", () => {
    const wanted = microphoneFor("", [defaultOf(airPods), builtIn, airPods])
    expect(shouldReplaceMicrophone(open("g-mac"), wanted)).toBe(false)
  })

  it("moves to a newly plugged-in default mic", () => {
    const wanted = microphoneFor("", [defaultOf(usb), builtIn, usb])
    expect(shouldReplaceMicrophone(open("g-mac"), wanted)).toBe(true)
  })

  it("reopens a mic whose track ended", () => {
    expect(shouldReplaceMicrophone(open("g-mac", "ended"), { deviceId: "", groupId: "g-mac" })).toBe(true)
  })

  it("does nothing when the devices can't be told apart", () => {
    expect(shouldReplaceMicrophone(open("g-mac"), { deviceId: "", groupId: "" })).toBe(false)
  })
})

describe("the first open, before mic permission shows labels", () => {
  const hidden = (devices: AudioDevice[]) => devices.map((d) => ({ ...d, label: "" }))
  const onAirPods = { readyState: "live", groupId: "g-pods" }

  it("moves to the built-in mic once labels show the default was Bluetooth", () => {
    const devices = [defaultOf(airPods), builtIn, airPods]
    expect(recheckAfterPermission("", hidden(devices), devices, onAirPods)).toEqual({ deviceId: "mac", groupId: "g-mac" })
  })

  it("leaves the mic alone when labels were already visible, or you picked it", () => {
    const devices = [defaultOf(airPods), builtIn, airPods]
    expect(recheckAfterPermission("", devices, devices, onAirPods)).toBeNull()
    expect(recheckAfterPermission("pods", hidden(devices), devices, onAirPods)).toBeNull()
  })

  it("leaves a default that wasn't Bluetooth alone", () => {
    const devices = [defaultOf(builtIn), builtIn, airPods]
    expect(recheckAfterPermission("", hidden(devices), devices, { readyState: "live", groupId: "g-mac" })).toBeNull()
  })
})

describe("the microphones the settings window is shown", () => {
  it("are the inputs, each by its name and by how it connects, with the one the default entry names marked, in the browser's order", () => {
    expect(microphonesOf([defaultOf(builtIn), builtIn, airPods, usb])).toEqual([
      { id: "mac", name: "MacBook Pro Microphone", transport: "built-in", isDefault: true },
      { id: "pods", name: "AirPods", transport: "bluetooth", isDefault: false },
      { id: "usb", name: "Yeti Stereo Microphone (046d:0ab1)", transport: "other", isDefault: false }
    ])
  })

  it("are none while the labels are hidden, before mic permission", () => {
    const hidden = [defaultOf(airPods), builtIn, airPods].map((device) => ({ ...device, label: "" }))
    expect(microphonesOf(hidden)).toEqual([])
  })

  it("name a Bluetooth LE headset without how it connects", () => {
    const le = { ...airPods, label: "Beats Fit Pro (Bluetooth LE)" }
    expect(microphonesOf([defaultOf(le), builtIn, le])).toEqual([
      { id: "mac", name: "MacBook Pro Microphone", transport: "built-in", isDefault: false },
      { id: "pods", name: "Beats Fit Pro", transport: "bluetooth", isDefault: true }
    ])
  })

  it("leave out what is no input, and an input with no id, and list an input listed twice once", () => {
    const speakers: AudioDevice = { kind: "audiooutput", deviceId: "speakers", groupId: "g-mac", label: "MacBook Pro Speakers (Built-in)" }
    const noId = { ...airPods, deviceId: "" }
    expect(microphonesOf([speakers, builtIn, noId, usb, { ...usb, label: "Yeti again" }]).map(({ id, name }) => [id, name])).toEqual([
      ["mac", "MacBook Pro Microphone"],
      ["usb", "Yeti Stereo Microphone (046d:0ab1)"]
    ])
  })

  it("name one by its whole label when nothing is left without how it connects, and take only a final ending for it", () => {
    const bare = { ...airPods, label: "(Bluetooth)" }
    const spaced = { ...usb, label: "  Desk Mic   (Built-in)" }
    const inside = { ...usb, deviceId: "usb-2", label: "Mic (Built-in) Dock" }
    expect(microphonesOf([bare, spaced, inside]).map(({ name, transport }) => [name, transport])).toEqual([
      ["(Bluetooth)", "bluetooth"],
      ["Desk Mic", "built-in"],
      ["Mic (Built-in) Dock", "other"]
    ])
  })

  it("mark none the default when the default entry names no device, or one that is not listed", () => {
    const unnamed = { ...defaultOf(builtIn), groupId: "" }
    expect(microphonesOf([unnamed, builtIn, { ...usb, groupId: "" }]).map(({ isDefault }) => isDefault)).toEqual([false, false])
    expect(microphonesOf([defaultOf(airPods), builtIn, usb]).map(({ isDefault }) => isDefault)).toEqual([false, false])
  })
})
