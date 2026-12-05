import type { SttError, SttListener, SttStream } from "../../../src/live/stt/types"
import type { FakeClock, ScriptedSocket } from "../../../src/testing/index"

/** Made-up audio in which every sample says where it stands, so that a lost, repeated or misplaced stretch shows. */
export function audio(firstSample: number, count: number): Int16Array {
  return Int16Array.from({ length: count }, (_value, index) => (firstSample + index) % 30_000)
}

/** Sends a stream the audio from one moment to another as it is spoken: a frame of 20 ms, then 20 ms on the clock. */
export function speak(stream: SttStream, clock: FakeClock, fromMs: number, toMs: number): void {
  for (let ms = fromMs; ms < toMs; ms += 20) {
    stream.send(audio(ms * 16, 320))
    clock.advance(20)
  }
}

/** The audio messages the code sent, each as its samples: read as the providers read them, 16 bits and little-endian. */
export function audioOf(socket: ScriptedSocket): number[][] {
  return socket.sent
    .filter((frame) => typeof frame !== "string")
    .map((frame) => {
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
      return Array.from({ length: frame.byteLength / 2 }, (_value, index) => view.getInt16(index * 2, true))
    })
}

/** The text messages the code sent, parsed, in order. */
export function textsOf(socket: ScriptedSocket): unknown[] {
  return socket.sent.filter((frame) => typeof frame === "string").map((frame): unknown => JSON.parse(frame))
}

/** What kind of message each one the code sent was, in order: how the audio and the text were interleaved. */
export function kindsOf(socket: ScriptedSocket): string[] {
  return socket.sent.map((frame) => (typeof frame === "string" ? "text" : "audio"))
}

/** A listener that writes down every call it gets, in order; a failure is written as its kind, its code and its message. */
export function listening(): { listener: SttListener; heard: unknown[][] } {
  const heard: unknown[][] = []
  const failure = ({ failure, code, message }: SttError): unknown[] => ["closed", { failure, code, message }]
  return {
    heard,
    listener: {
      partial: (segment) => void heard.push(["partial", segment]),
      final: (segment) => void heard.push(["final", segment]),
      turnEnd: (atMs) => void heard.push(["turnEnd", atMs]),
      dropped: (samples) => void heard.push(["dropped", samples]),
      closed: (error) => void heard.push(error === undefined ? ["closed"] : failure(error))
    }
  }
}

/** Lets what a call put off until it had returned run: enough turns for a chain of awaits a few links long. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

/** Whether a promise has resolved or rejected by now, once what was put off has run. */
export async function hasSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  const mark = (): void => {
    settled = true
  }
  void promise.then(mark, mark)
  await settle()
  return settled
}
