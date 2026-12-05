import { execFileSync } from "node:child_process"

/** One second of a 440 Hz tone as a WAV file: 16-bit mono at 48 kHz, which Chromium's stand-in microphone plays round and round. */
export function toneWav(): Buffer {
  const rate = 48_000
  const samples = Buffer.alloc(rate * 2)
  for (let index = 0; index < rate; index++)
    samples.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * index) / rate)), index * 2)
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
 * Chromium's stand-in for the microphone, fed from a file, so that no real device is opened. With it goes Chromium's
 * stand-in for asking the user, which grants every request itself, unless the request is to be put to the shell.
 */
export function standInMicrophone(tone: string, asksTheShell: boolean): string[] {
  const microphone = ["--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${tone}`]
  return asksTheShell ? microphone : [...microphone, "--use-fake-ui-for-media-stream"]
}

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
