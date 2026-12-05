import { execFileSync } from "node:child_process"
import type { Sound } from "./sttServer"

/** The tone the stand-in microphone plays: its pitch, and its loudest sample of 16 bits. */
const TONE_HZ = 440
const TONE_PEAK = 8_000
/** How far a second of the tone may measure from its pitch: a rate told wrongly on the way moves it by 8% or more. */
const PITCH_TOLERANCE = 0.03
/** How many times louder or quieter than the file it may be: a sample scaled wrongly, or one that is no sample, is further off. */
const LOUDNESS_FACTOR = 2.5

/**
 * One second of that tone as a WAV file of 16-bit mono, which Chromium's stand-in microphone plays round and round. It has
 * that microphone's own rate and fills its buffers of 10 ms whole: any other file comes round with a gap of silence.
 */
export function toneWav(): Buffer {
  const rate = 44_100
  const samples = Buffer.alloc(rate * 2)
  for (let index = 0; index < rate; index++)
    samples.writeInt16LE(Math.round(TONE_PEAK * Math.sin((2 * Math.PI * TONE_HZ * index) / rate)), index * 2)
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(36 + samples.length, 4)
  header.write("WAVEfmt ", 8, "ascii")
  header.writeUInt32LE(16, 16)
  // PCM, one channel, the rate, bytes a second, bytes a sample frame, bits a sample.
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36, "ascii")
  header.writeUInt32LE(samples.length, 40)
  return Buffer.concat([header, samples])
}

/**
 * What a provider was sent, in words: the stand-in microphone's tone, or its peak and its pitch where it is not that.
 * The tone keeps its pitch only where every rate on the way was told truly, and its peak where no sample was scaled wrongly.
 */
export function heardAs(sound: Sound): string {
  const pitched = Math.abs(sound.hertz - TONE_HZ) <= TONE_HZ * PITCH_TOLERANCE
  const asLoud = sound.peak >= TONE_PEAK / LOUDNESS_FACTOR && sound.peak <= TONE_PEAK * LOUDNESS_FACTOR
  return pitched && asLoud ? "the tone" : `peak ${sound.peak}, ${Math.round(sound.hertz)} Hz`
}

/**
 * Chromium's stand-in for the microphone, fed from a file, so that no real device is opened. With it goes Chromium's
 * stand-in for asking the user, which grants every request itself, unless the request is to be put to the shell.
 */
export function standInMicrophone(tone: string, asksTheShell: boolean): string[] {
  const microphone = ["--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${tone}`]
  return asksTheShell ? microphone : [...microphone, "--use-fake-ui-for-media-stream"]
}

/**
 * A module Electron loads before the app, to have the audio service run outside its sandbox: inside it the service is
 * refused every file a test can write, and the stand-in microphone plays silence in place of the file's tone.
 */
export const UNSANDBOXED_AUDIO_SERVICE = `const { app } = require("electron")
// Playwright's loader sets this switch over one given as an argument: the feature is added here to those it disabled.
const disabled = app.commandLine.getSwitchValue("disable-features")
app.commandLine.appendSwitch("disable-features", [disabled, "AudioServiceSandbox"].filter(Boolean).join(","))
`

/**
 * Whether macOS starts no audio input just now, which it does not behind a locked screen or under a closed lid.
 * Chromium's audio service sets up the Mac's own input before it opens even its stand-in microphone, and waits
 * for that without end, so a capture then never gets as far as its first frame.
 */
export function audioInputHeldBack(): boolean {
  const registry = (...args: string[]): string => execFileSync("/usr/sbin/ioreg", args, { encoding: "utf8" })
  const locked = registry("-r", "-d", "1", "-n", "Root", "-k", "IOConsoleLocked").includes('"IOConsoleLocked" = Yes')
  const lidClosed = registry("-r", "-d", "4", "-k", "AppleClamshellState").includes('"AppleClamshellState" = Yes')
  return locked || lidClosed
}
