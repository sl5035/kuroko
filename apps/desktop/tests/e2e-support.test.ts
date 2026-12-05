import { once } from "node:events"
import { describe, expect, it, onTestFinished } from "vitest"
import { WebSocket } from "ws"
import { launches } from "../e2e/support/launches"
import { heardAs, toneWav } from "../e2e/support/microphone"
import { scriptedSttServer, soundOf, type Sound } from "../e2e/support/sttServer"
import { Framer } from "../src/capture/framer"
import { OUTPUT_RATE_HZ, Resampler } from "../src/capture/resampler"
import { stoppedAfterTest } from "./stoppedAfterTest"

// The tests of the whole app cannot hear behind a locked screen, so what they would check of the sound is checked
// here as well, on what the capture's own resampler and framer make of the file the stand-in microphone plays.
const FILE_RATE_HZ = 48_000
const WAV_HEADER_BYTES = 44
/** A block of the audio thread. */
const BLOCK = 128

/** The file's tone as the audio thread hands it on, between -1 and 1: played round and round for `seconds`, at the file's rate. */
function filePlayed(seconds: number): Float32Array {
  const wav = toneWav()
  const read = (index: number): number => wav.readInt16LE(WAV_HEADER_BYTES + 2 * (index % FILE_RATE_HZ)) / 32_768
  return Float32Array.from({ length: seconds * FILE_RATE_HZ }, (_, index) => read(index))
}

/** The samples of the frames the capture makes of sound it is told came at `toldHz`, as its page makes them. */
function captured(sound: ArrayLike<number>, toldHz: number, asBlock = (samples: Float32Array): ArrayLike<number> => samples): Int16Array {
  const resampler = new Resampler(toldHz)
  const framer = new Framer()
  const samples: number[] = []
  for (let at = 0; at + BLOCK <= sound.length; at += BLOCK) {
    const block = Float32Array.from({ length: BLOCK }, (_, index) => sound[at + index])
    for (const frame of framer.push(resampler.push(asBlock(block)), (at * OUTPUT_RATE_HZ) / toldHz)) samples.push(...frame.samples)
  }
  return Int16Array.from(samples)
}

/** The last second of samples at 16 kHz, measured as a provider that reads them at that rate would. */
function lastSecond(samples: Int16Array): Sound {
  return soundOf(samples.subarray(-OUTPUT_RATE_HZ), OUTPUT_RATE_HZ)
}

/** Samples as the bytes a stream is sent: 16 bits each, the low byte first. */
function bytesOf(samples: Int16Array): Buffer {
  const bytes = Buffer.alloc(samples.length * 2)
  samples.forEach((sample, index) => bytes.writeInt16LE(sample, index * 2))
  return bytes
}

describe("what a provider is sent, measured", () => {
  it("is the stand-in microphone's tone when the capture made its frames of the file at the file's rate", () => {
    const sound = lastSecond(captured(filePlayed(3), FILE_RATE_HZ))

    expect(sound.hertz).toBeGreaterThan(439)
    expect(sound.hertz).toBeLessThan(441)
    expect(sound.peak).toBeGreaterThan(7_900)
    expect(sound.peak).toBeLessThan(8_100)
    expect(heardAs(sound)).toBe("the tone")
  })

  it("is not the tone when the capture was told another rate than the sound came at: the pitch moves", () => {
    const slow = lastSecond(captured(filePlayed(3), 44_100))
    const at44100 = Float32Array.from(
      { length: 3 * 44_100 },
      (_, index) => (8_000 / 32_768) * Math.sin((2 * Math.PI * 440 * index) / 44_100)
    )
    const fast = lastSecond(captured(at44100, 48_000))

    expect(Math.round(slow.hertz)).toBe(404)
    expect(Math.round(fast.hertz)).toBe(479)
    expect(heardAs(slow)).toBe(`peak ${slow.peak}, 404 Hz`)
    expect(heardAs(fast)).toBe(`peak ${fast.peak}, 479 Hz`)
  })

  it("is not the tone when it is silence", () => {
    const sound = lastSecond(captured(new Float32Array(3 * FILE_RATE_HZ), FILE_RATE_HZ))

    expect(sound).toEqual({ peak: 0, hertz: 0 })
    expect(heardAs(sound)).toBe("peak 0, 0 Hz")
  })

  it("is not the tone when its samples are scaled wrongly: more than 2.5 times as loud as the file, or less than 2.5 times as quiet", () => {
    const tone = captured(filePlayed(3), FILE_RATE_HZ)
    const scaled = (by: number): string => heardAs(lastSecond(tone.map((sample) => Math.round(sample * by))))

    expect([scaled(2.4), scaled(1 / 2.4)]).toEqual(["the tone", "the tone"])
    expect(scaled(2.6)).toMatch(/^peak 2\d{4}, 440 Hz$/)
    expect(scaled(1 / 2.6)).toMatch(/^peak 3\d{3}, 440 Hz$/)
    // A sample left between -1 and 1, as the audio thread hands it on, is all but silence in 16 bits.
    expect(heardAs(lastSecond(tone.map((sample) => Math.sign(sample))))).toBe("peak 1, 440 Hz")
  })

  it("is not the tone when the frame of the audio clock a block begins with is read as a sample", () => {
    let frame = 0
    const withItsFrame = (samples: Float32Array): number[] => [(frame += BLOCK), ...samples]

    expect(heardAs(lastSecond(captured(filePlayed(3), FILE_RATE_HZ, withItsFrame)))).not.toBe("the tone")
  })

  it("has no pitch for no samples, and counts a change of sign once across samples that are zero", () => {
    expect(soundOf(new Int16Array(0), OUTPUT_RATE_HZ)).toEqual({ peak: 0, hertz: 0 })
    // Two changes of sign in eight samples, read at 8 Hz: one period a second.
    expect(soundOf(Int16Array.of(5, 0, 0, -7, -2, 0, 3, 3), 8)).toEqual({ peak: 7, hertz: 1 })
  })
})

describe("the scripted provider", () => {
  /** Opens a stream as a core does, and gives what sends it audio and waits for the provider's answer to each second of it. */
  async function streamTo(url: string, headers: Record<string, string>) {
    const socket = new WebSocket(url, { headers })
    onTestFinished(() => socket.terminate())
    let answered = 0
    let told = (): void => {}
    socket.on("message", () => {
      answered += 1
      told()
    })
    await once(socket, "open")
    return {
      /** Sends the samples in messages of 100 ms. The provider answers each full second, so its answers say how far it has read. */
      async send(samples: Int16Array, seconds: number): Promise<void> {
        const bytes = bytesOf(samples)
        for (let from = 0; from < bytes.length; from += 3_200) socket.send(bytes.subarray(from, from + 3_200))
        while (answered < seconds) await new Promise<void>((resolve) => (told = resolve))
      }
    }
  }

  it("keeps what each stream was opened with, and measures the last second it was sent at the rate its request gave", async () => {
    const { stt } = await stoppedAfterTest(scriptedSttServer(), ({ close }) => close())
    const tone = captured(filePlayed(3), FILE_RATE_HZ).subarray(-OUTPUT_RATE_HZ)

    const asACore = await streamTo(`${stt.url}/?encoding=linear16&sample_rate=16000&model=nova-3`, { Authorization: "Token made-up-key" })
    // A second of silence, then a second of the tone: only the last second is measured.
    await asACore.send(Int16Array.of(...new Int16Array(OUTPUT_RATE_HZ), ...tone), 2)
    const bare = await streamTo(stt.url, {})
    await bare.send(tone, 1)

    const [first, second] = stt.streams()
    expect(first).toMatchObject({
      authorization: "Token made-up-key",
      parameters: { encoding: "linear16", sample_rate: "16000", model: "nova-3" }
    })
    expect(heardAs(first.lastSecond)).toBe("the tone")
    // A stream that does not say at which rate its samples are to be read has sent no tone a provider could hear.
    expect(second).toMatchObject({ authorization: null, parameters: {} })
    expect(heardAs(second.lastSecond)).not.toBe("the tone")
    expect(stt.heard()).toEqual({ streams: 2, audioBytes: 3 * 2 * OUTPUT_RATE_HZ })
  })

  it("measures a stream that was told half the rate an octave down", async () => {
    const { stt } = await stoppedAfterTest(scriptedSttServer(), ({ close }) => close())
    const stream = await streamTo(`${stt.url}/?encoding=linear16&sample_rate=8000`, { Authorization: "Token made-up-key" })
    await stream.send(captured(filePlayed(3), FILE_RATE_HZ).subarray(-OUTPUT_RATE_HZ), 1)

    expect(Math.round(stt.streams()[0].lastSecond.hertz)).toBe(220)
  })
})

// A test of the whole app has its app quit by the fixture that launched it, when the test is over.
describe("the apps a test of the whole app launches", () => {
  /** What quits an app, a name here, and the names it was asked to quit. */
  function quitting() {
    const quit: string[] = []
    return { quit, launched: launches(async (app: string) => void quit.push(app)) }
  }

  // A test whose time runs out while its app launches ends as this one does: with the launch still going on.
  it("are each quit when the test is over, in the order they were launched, also one that is still starting then", async () => {
    const { quit, launched } = quitting()
    let starts = (_app: string): void => {}

    expect(await launched.note(Promise.resolve("first"))).toBe("first")
    void launched.note(new Promise<string>((resolve) => (starts = resolve)))
    const over = launched.quitAll()
    await new Promise((resolve) => setImmediate(resolve))
    expect(quit).toEqual(["first"])
    starts("second")
    await over

    expect(quit).toEqual(["first", "second"])
  })

  it("leave none to quit of a launch that failed, which whoever awaits the launch hears of", async () => {
    const { quit, launched } = quitting()

    await expect(launched.note(Promise.reject<string>(new Error("the app could not be started")))).rejects.toThrow("could not be started")
    await launched.quitAll()

    expect(quit).toEqual([])
  })
})
