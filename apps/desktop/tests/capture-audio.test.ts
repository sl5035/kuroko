import { afterEach, describe, expect, it, vi } from "vitest"
import { openAudio, type AudioClock, type TapNode } from "../src/capture/audio"
import type { CaptureStream } from "../src/capture/capture"
import { TAP_PROCESSOR, type TapBlock } from "../src/capture/tap"

const WORKLET_ADDRESS = "app://kuroko/assets/worklet.js"

function stream(): CaptureStream {
  return { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] }
}

/**
 * Stand-ins for a window's Web Audio that keep what they are made with and every connection made on them. A node
 * has no way to be connected from, as one made without an output has none.
 */
function webAudio(addModule: () => Promise<void> = () => Promise.resolve()) {
  class FakeNode implements TapNode {
    readonly port: { onmessage: ((event: { data: TapBlock }) => void) | null } = { onmessage: null }

    constructor(
      readonly context: FakeContext,
      readonly name: string,
      readonly options: object
    ) {
      nodes.push(this)
    }

    /** The worklet hands a block on. */
    post(block: TapBlock): void {
      this.port.onmessage?.({ data: block })
    }
  }

  class FakeSource {
    readonly connectedTo: FakeNode[] = []
    disconnected = false

    constructor(readonly stream: CaptureStream) {}

    connect(node: FakeNode): void {
      this.connectedTo.push(node)
    }

    disconnect(): void {
      this.disconnected = true
    }
  }

  class FakeContext implements AudioClock<CaptureStream, FakeNode> {
    readonly sampleRate = 44_100
    readonly loaded: string[] = []
    readonly sources: FakeSource[] = []
    /** How many nodes there were when the worklet was asked for: a node made before it is loaded names no processor. */
    nodesWhenLoaded: number | null = null
    closed = false
    readonly audioWorklet = {
      addModule: (address: string): Promise<void> => {
        this.loaded.push(address)
        this.nodesWhenLoaded = nodes.length
        return addModule()
      }
    }

    constructor(readonly options: object) {
      contexts.push(this)
    }

    createMediaStreamSource(from: CaptureStream): FakeSource {
      const source = new FakeSource(from)
      this.sources.push(source)
      return source
    }

    close(): Promise<void> {
      this.closed = true
      return Promise.resolve()
    }
  }

  const contexts: FakeContext[] = []
  const nodes: FakeNode[] = []
  return { web: { AudioContext: FakeContext, AudioWorkletNode: FakeNode }, contexts, nodes }
}

describe("the audio clock a capture opens", () => {
  it("plays to no device: its context is made without a sink, and each tap's node without an output", async () => {
    const { web, contexts, nodes } = webAudio()
    const audio = await openAudio(web, WORKLET_ADDRESS)
    audio.tap(() => {})
    audio.tap(() => {})

    expect(contexts.map(({ options }) => options)).toEqual([{ sinkId: { type: "none" } }])
    expect(nodes.map(({ options }) => options)).toEqual([
      { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" },
      { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" }
    ])
  })

  it("loads the worklet from the address it is given before it makes a node of it, and runs at its context's rate", async () => {
    const { web, contexts, nodes } = webAudio()
    const audio = await openAudio(web, WORKLET_ADDRESS)
    audio.tap(() => {})

    expect(contexts[0].loaded).toEqual([WORKLET_ADDRESS])
    expect(contexts[0].nodesWhenLoaded).toBe(0)
    expect(nodes.map(({ context, name }) => [context, name])).toEqual([[contexts[0], TAP_PROCESSOR]])
    expect(audio.sampleRate).toBe(44_100)
  })

  it("connects a stream to its tap's node and to nothing else", async () => {
    const { web, contexts, nodes } = webAudio()
    const audio = await openAudio(web, WORKLET_ADDRESS)
    const microphone = stream()
    const system = stream()
    audio.tap(() => {}).connect(microphone)
    audio.tap(() => {}).connect(system)

    expect(contexts[0].sources.map((source) => [source.stream, source.connectedTo])).toEqual([
      [microphone, [nodes[0]]],
      [system, [nodes[1]]]
    ])
  })

  it("puts a stream in the place of the one its tap had, which is disconnected first", async () => {
    const { web, contexts, nodes } = webAudio()
    const audio = await openAudio(web, WORKLET_ADDRESS)
    const tap = audio.tap(() => {})
    const before = stream()
    const after = stream()
    tap.connect(before)
    tap.connect(after)

    const [first, second] = contexts[0].sources
    expect(first).toMatchObject({ stream: before, disconnected: true })
    expect(second).toMatchObject({ stream: after, disconnected: false, connectedTo: [nodes[0]] })
    expect(nodes).toHaveLength(1)
  })

  it("hands each block the worklet posts to the tap it was posted for", async () => {
    const { web, nodes } = webAudio()
    const audio = await openAudio(web, WORKLET_ADDRESS)
    const heard: Array<[string, TapBlock]> = []
    audio.tap((block) => heard.push(["microphone", block]))
    audio.tap((block) => heard.push(["system", block]))
    const blocks = [Float64Array.of(0, 0.5), Float64Array.of(128, -0.5)]
    nodes[1].post(blocks[0])
    nodes[0].post(blocks[1])

    expect(heard).toEqual([
      ["system", blocks[0]],
      ["microphone", blocks[1]]
    ])
  })

  it("closes the context it made when the worklet does not load, and fails as the load did", async () => {
    const refusal = new Error("the stand-in worklet does not load")
    const { web, contexts, nodes } = webAudio(() => Promise.reject(refusal))

    await expect(openAudio(web, WORKLET_ADDRESS)).rejects.toBe(refusal)
    expect(contexts.map(({ closed }) => closed)).toEqual([true])
    expect(nodes).toEqual([])
  })

  it("is closed by closing its context", async () => {
    const { web, contexts } = webAudio()
    const audio = await openAudio(web, WORKLET_ADDRESS)
    expect(contexts[0].closed).toBe(false)

    await audio.close()
    expect(contexts[0].closed).toBe(true)
  })
})

/** A processor as the audio thread runs one: asked for each block in turn, and saying whether it is to be asked again. */
interface Processor {
  process(inputs: Float32Array[][]): boolean
}

/**
 * Loads the worklet as the audio thread does, with stand-ins for the globals that thread gives it, and makes the
 * processor it registers. `at` sets the frame the audio clock is at.
 */
async function audioThread() {
  const posted: Array<{ block: Float64Array; transfer: ArrayBuffer[] }> = []
  const registered: Array<{ name: string; processor: new () => Processor }> = []
  class AudioWorkletProcessor {
    readonly port = {
      postMessage: (block: Float64Array, transfer: ArrayBuffer[]): void => void posted.push({ block, transfer: [...transfer] })
    }
  }
  vi.stubGlobal("AudioWorkletProcessor", AudioWorkletProcessor)
  vi.stubGlobal("registerProcessor", (name: string, processor: new () => Processor) => void registered.push({ name, processor }))
  vi.resetModules()
  await import("../src/capture/worklet")
  const at = (frame: number): void => void vi.stubGlobal("currentFrame", frame)
  return { posted, registered, at, tap: registered.map(({ processor }) => new processor())[0] }
}

describe("the worklet on the audio thread", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("registers one processor, under the name a tap's node asks for it by", async () => {
    const { registered } = await audioThread()
    expect(registered.map(({ name }) => name)).toEqual([TAP_PROCESSOR])
  })

  it("hands on each block as the frame of the audio clock it starts at and then its samples, with the buffer they are in", async () => {
    const { tap, posted, at } = await audioThread()
    const first = Float32Array.of(0.25, -0.5, 1)
    const second = Float32Array.of(-1, 0, 0.125)
    at(0)
    expect(tap.process([[first]])).toBe(true)
    // A frame that numbers of 32 bits cannot hold: the clock of a capture that has run for a day at 48 kHz.
    at(4_147_200_001)
    expect(tap.process([[second]])).toBe(true)

    expect(posted.map(({ block }) => [...block])).toEqual([
      [0, 0.25, -0.5, 1],
      [4_147_200_001, -1, 0, 0.125]
    ])
    expect(posted.map(({ block, transfer }) => transfer.length === 1 && transfer[0] === block.buffer)).toEqual([true, true])
    // Each block leaves in a buffer of its own: the one before it is the page's by then.
    expect(posted[0].block.buffer).not.toBe(posted[1].block.buffer)
  })

  it("hands on the first channel alone of an input, which its node has mixed down to one", async () => {
    const { tap, posted, at } = await audioThread()
    at(256)
    tap.process([[Float32Array.of(0.5), Float32Array.of(-0.5)], [Float32Array.of(1)]])

    expect(posted.map(({ block }) => [...block])).toEqual([[256, 0.5]])
  })

  it("hands on nothing while no source is connected, and stays to be asked again", async () => {
    const { tap, posted, at } = await audioThread()
    at(128)

    expect(tap.process([[]])).toBe(true)
    expect(tap.process([])).toBe(true)
    expect(posted).toEqual([])
  })
})
