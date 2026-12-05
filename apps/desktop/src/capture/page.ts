import { CAPTURE_PORT_MESSAGE } from "@shared/capture"
import { serveCapture, type CaptureAudio } from "./capture"
import { TAP_PROCESSOR, type TapBlock } from "./tap"
// The worklet is a file of its own, which the bundler builds and whose address it gives here. In a run from the
// source tree the development server serves it; built or packaged, it lies beside this script and is found from it.
import workletAddress from "./worklet?worker&url"

/** Opens the audio clock with the worklet loaded, and with nowhere for its sound to go. */
async function openAudio(): Promise<CaptureAudio<MediaStream>> {
  // A context that plays to a device stalls when the default output changes, as it does on a Bluetooth switch.
  const silent: AudioContextOptions & { sinkId: { type: "none" } } = { sinkId: { type: "none" } }
  const context = new AudioContext(silent)
  try {
    await context.audioWorklet.addModule(workletAddress)
  } catch (err) {
    await context.close()
    throw err
  }
  return {
    sampleRate: context.sampleRate,
    tap(onBlock) {
      // No output, and nothing here names the context's destination. One channel: a stereo source is mixed down.
      const node = new AudioWorkletNode(context, TAP_PROCESSOR, { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" })
      node.port.onmessage = (event: MessageEvent<TapBlock>) => onBlock(event.data)
      let source: MediaStreamAudioSourceNode | null = null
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

function setTimer(fn: () => void, ms: number): () => void {
  const timer = window.setTimeout(fn, ms)
  return () => window.clearTimeout(timer)
}

function onMessage(event: MessageEvent<unknown>): void {
  // Only the preload posts into this window from the window itself, and the port it sends leads to the shell.
  const [port] = event.ports
  if (event.source !== window || event.data !== CAPTURE_PORT_MESSAGE || !port) return
  window.removeEventListener("message", onMessage)
  const command = serveCapture(port, { devices: navigator.mediaDevices, openAudio, setTimer })
  port.onmessage = (message: MessageEvent<unknown>) => command(message.data)
}

window.addEventListener("message", onMessage)
