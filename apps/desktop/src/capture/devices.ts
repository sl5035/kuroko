import type { Microphone, MicrophoneTransport } from "@shared/types"

/** The parts of a MediaDeviceInfo the mic choice needs. */
export interface AudioDevice {
  kind: string
  deviceId: string
  groupId: string
  label: string
}

/** A mic to open: deviceId "" means the system default. groupId names the physical device, to spot a change. */
export interface MicrophoneChoice {
  deviceId: string
  groupId: string
}

// Chromium on macOS ends each label with how the device connects, e.g. "AirPods (Bluetooth)".
const BLUETOOTH = /\(Bluetooth( LE)?\)$/
const BUILT_IN = /\(Built-in\)$/

/**
 * The mic to open: the one picked, else macOS's default input, except a Bluetooth headset's. Opening a
 * headset mic drops everything the user hears, the call included, to phone quality, so the built-in mic is used.
 */
export function microphoneFor(chosen: string, devices: AudioDevice[]): MicrophoneChoice {
  const inputs = devices.filter((d) => d.kind === "audioinput")
  if (chosen) return { deviceId: chosen, groupId: inputs.find((d) => d.deviceId === chosen)?.groupId ?? "" }
  const fallback = inputs.find((d) => d.deviceId === "default")
  const builtIn = inputs.find((d) => d.deviceId !== "default" && BUILT_IN.test(d.label))
  if (fallback && BLUETOOTH.test(fallback.label) && builtIn) return { deviceId: builtIn.deviceId, groupId: builtIn.groupId }
  return { deviceId: "", groupId: fallback?.groupId ?? "" }
}

/** Whether the open mic should give way: its track ended, or microphoneFor now picks another physical device. */
export function shouldReplaceMicrophone(track: { readyState: string; groupId?: string }, wanted: MicrophoneChoice): boolean {
  return track.readyState !== "live" || (wanted.groupId !== "" && track.groupId !== wanted.groupId)
}

/** Chromium hides device labels until mic permission is granted. */
export function labelsHidden(devices: AudioDevice[]): boolean {
  return devices.some((d) => d.kind === "audioinput" && !d.label)
}

/**
 * After a first open made while labels were hidden, the mic to switch to now that they show (a Bluetooth
 * default is only visible then), or null when the open mic is right.
 */
export function recheckAfterPermission(
  chosen: string,
  before: AudioDevice[],
  after: AudioDevice[],
  track: { readyState: string; groupId?: string }
): MicrophoneChoice | null {
  if (chosen || !labelsHidden(before)) return null
  const wanted = microphoneFor(chosen, after)
  return shouldReplaceMicrophone(track, wanted) ? wanted : null
}

/**
 * The microphones as the settings window is shown them, each once and in the browser's order: the `default` entry marks the
 * one it stands for. One with no id or no name is left out, as every one is while the labels are hidden.
 */
export function microphonesOf(devices: AudioDevice[]): Microphone[] {
  const inputs = devices.filter((d) => d.kind === "audioinput")
  // A group of "" names no device, so it marks none.
  const defaultGroup = inputs.find((d) => d.deviceId === "default")?.groupId ?? ""
  const listed = new Map<string, Microphone>()
  for (const { deviceId: id, groupId, label } of inputs) {
    if (id === "default" || !id || !label || listed.has(id)) continue
    listed.set(id, { id, name: nameOf(label), transport: transportOf(label), isDefault: defaultGroup !== "" && groupId === defaultGroup })
  }
  return [...listed.values()]
}

/** A label without the end that says how the device connects, or the whole label when nothing else is left of it. */
function nameOf(label: string): string {
  const ending = BLUETOOTH.exec(label) ?? BUILT_IN.exec(label)
  return (ending ? label.slice(0, ending.index) : label).trim() || label
}

function transportOf(label: string): MicrophoneTransport {
  if (BLUETOOTH.test(label)) return "bluetooth"
  return BUILT_IN.test(label) ? "built-in" : "other"
}
