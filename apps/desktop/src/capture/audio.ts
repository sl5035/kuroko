import type { CaptureAudio, CaptureStream } from "./capture"
import { TAP_PROCESSOR, type TapBlock } from "./tap"

// A context that plays to a device stalls when the default output changes, as it does on a Bluetooth switch.
const NO_OUTPUT_DEVICE = { sinkId: { type: "none" } } as const
// No output, so a tap's node can be connected to nothing. One channel: a stereo source is mixed down.
const TAP_NODE = { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" } as const

/** A node of the worklet's, as far as the capture uses one: its port is set what takes each block the worklet hands on. */
export interface TapNode {
  readonly port: { onmessage: unknown }
}

/** A stream's way into the audio graph. */
interface TappedSource<Node> {
  connect(node: Node): unknown
  disconnect(): void
}

/** An audio context, as far as the capture uses one. Its destination is no part of that, so nothing here can name it. */
export interface AudioClock<Stream, Node> {
  readonly sampleRate: number
  readonly audioWorklet: { addModule(address: string): Promise<void> }
  createMediaStreamSource(stream: Stream): TappedSource<Node>
  close(): Promise<void>
}

/** A window's Web Audio, as far as the capture uses it: the two constructors, which a test replaces with stand-ins. */
interface WebAudio<Stream, Node extends TapNode, Context extends AudioClock<Stream, Node>> {
  // TypeScript's description of a context's options has no `sinkId` yet, so here they are an object and no more.
  AudioContext: new (options: object) => Context
  AudioWorkletNode: new (context: Context, name: string, options: typeof TAP_NODE) => Node
}

/** Opens the audio clock with the worklet loaded, and with nowhere for its sound to go. */
export async function openAudio<Stream extends CaptureStream, Node extends TapNode, Context extends AudioClock<Stream, Node>>(
  web: WebAudio<Stream, Node, Context>,
  workletAddress: string
): Promise<CaptureAudio<Stream>> {
  const context = new web.AudioContext(NO_OUTPUT_DEVICE)
  try {
    await context.audioWorklet.addModule(workletAddress)
  } catch (err) {
    await context.close()
    throw err
  }
  return {
    sampleRate: context.sampleRate,
    tap(onBlock) {
      const node = new web.AudioWorkletNode(context, TAP_PROCESSOR, TAP_NODE)
      const { port }: TapNode = node
      port.onmessage = (event: { data: TapBlock }) => onBlock(event.data)
      let source: TappedSource<Node> | null = null
      return {
        connect(stream) {
          source?.disconnect()
          source = context.createMediaStreamSource(stream)
          source.connect(node)
        }
      }
    },
    close: () => context.close()
  }
}
